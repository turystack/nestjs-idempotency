import { createHash, randomUUID } from 'node:crypto'

import {
	IDEMPOTENCY_TABLE_KEY,
	IDEMPOTENCY_TTL_ATTRIBUTE,
} from '@/idempotency.constants.js'
import type {
	IdempotencyClaim,
	IdempotencyClaimInput,
	IdempotencyRecord,
	IdempotencyStore,
	IdempotencyStoreClock,
} from '@/idempotency.types.js'

import { nextPollDelay, resolveStoreClock } from '@/store/store.clock.js'
import {
	deserializeRecordResult,
	serializeRecordResult,
} from '@/store/store.result.js'

const MAX_PARTITION_KEY_BYTES = 1_024
const MAX_KEY_HEAD_BYTES = 512
const MAX_CONSECUTIVE_RETAKES = 5

type AttributeValue = {
	BOOL?: boolean
	N?: string
	S?: string
}

type Item = Record<string, AttributeValue>

type CommandClass = new (input: never) => unknown

function commandOf(
	Command: CommandClass,
	input: Record<string, unknown>,
): unknown {
	return new Command(input as never)
}

/**
 * The command classes of `@aws-sdk/client-dynamodb` the store sends. Pass the
 * SDK module itself (`await import('@aws-sdk/client-dynamodb')`).
 */
export type DynamoDbIdempotencyCommands = {
	DeleteItemCommand: CommandClass
	GetItemCommand: CommandClass
	PutItemCommand: CommandClass
}

/** What {@link DynamoDbIdempotencyStore} is built from. */
export type DynamoDbIdempotencyStoreOptions = IdempotencyStoreClock & {
	/** A `DynamoDBClient`, or anything with its `send`. */
	client: {
		send(command: unknown): Promise<unknown>
	}
	/** The table: partition key `pk` (S), TTL on `expires_at`. */
	tableName: string
	/**
	 * The SDK's command classes. Imported from `@aws-sdk/client-dynamodb` on
	 * the first claim when absent.
	 */
	commands?: DynamoDbIdempotencyCommands
}

/**
 * The partition key stored for `key`. A key over DynamoDB's 1024-byte limit
 * becomes `<what comes before the first ':'>:sha256:<64 hex>` (`sha256:<64
 * hex>` without a `:` or with a head over 512 bytes): the same key always
 * yields the same digest, so a long key still deduplicates.
 */
export function idempotencyPartitionKey(key: string): string {
	const isWithinLimit = Buffer.byteLength(key) <= MAX_PARTITION_KEY_BYTES

	if (isWithinLimit) {
		return key
	}

	const digest = createHash('sha256').update(key).digest('hex')
	const separator = key.indexOf(':')
	const head = separator > 0 ? key.slice(0, separator) : ''
	const isHeadKept =
		head !== '' && Buffer.byteLength(head) <= MAX_KEY_HEAD_BYTES

	return isHeadKept ? `${head}:sha256:${digest}` : `sha256:${digest}`
}

function isConditionalCheckFailed(error: unknown): error is Error & {
	Item?: Item
} {
	return (
		error instanceof Error && error.name === 'ConditionalCheckFailedException'
	)
}

function numberOf(item: Item, attribute: string): number {
	return Number(item[attribute]?.N ?? Number.NaN)
}

function recordOf(item: Item): IdempotencyRecord {
	return deserializeRecordResult(item.fingerprint?.S ?? '', {
		isOmitted: item.result_omitted?.BOOL === true,
		json: item.result?.S,
	})
}

function resultAttributes(record: IdempotencyRecord): Item {
	const { isOmitted, json } = serializeRecordResult(record)

	if (isOmitted) {
		return {
			result_omitted: {
				BOOL: true,
			},
		}
	}

	return json === undefined
		? {}
		: {
				result: {
					S: json,
				},
			}
}

/**
 * {@link IdempotencyStore} on one DynamoDB table (low-level
 * `@aws-sdk/client-dynamodb`).
 *
 * Table: partition key `pk` (S) only, on-demand, TTL on `expires_at` (Number,
 * epoch seconds). Item: `pk`, `status` (`in_flight` | `done`), `token` (the
 * claim's random UUID), `lease_until` (N, epoch ms), `expires_at` (N, epoch
 * s), `fingerprint` (S), `result` (S, JSON — a replay answers the JSON
 * round-trip, so a `Date` comes back as a string) when stored,
 * `result_omitted` (BOOL) when the JSON exceeded 350 000 bytes or could not
 * be serialized.
 *
 * A claim is one conditional `PutItem`: it wins when the key is absent,
 * expired (`expires_at` already past — TTL deletes up to 48 h late, so an
 * expired item counts as absent) or held by a lease that ran out. An
 * in-flight item expires no sooner than one second after its lease, so TTL
 * never deletes a live claim. A caller waiting on a live claim polls it with
 * a consistent `GetItem` (at most every 250 ms) and writes again only once it
 * reads absent, expired or past its lease. `complete` overwrites unconditionally: the
 * effect already happened, and an operation that outlives its lease is the
 * caller's bug (raise `lockTimeToLiveMilliseconds`). `release` deletes only
 * the caller's own claim. Any other SDK error propagates: the store fails
 * closed.
 */
export class DynamoDbIdempotencyStore implements IdempotencyStore {
	private readonly client: DynamoDbIdempotencyStoreOptions['client']
	private readonly tableName: string
	private readonly clock: Required<IdempotencyStoreClock>
	private commands?: Promise<DynamoDbIdempotencyCommands>

	constructor(options: DynamoDbIdempotencyStoreOptions) {
		this.client = options.client
		this.tableName = options.tableName
		this.clock = resolveStoreClock(options)
		this.commands = options.commands && Promise.resolve(options.commands)
	}

	async claim(input: IdempotencyClaimInput): Promise<IdempotencyClaim> {
		const commands = await this.loadCommands()
		const pk = idempotencyPartitionKey(input.key)
		const startedAt = this.clock.now()
		let retakes = 0

		for (;;) {
			const token = randomUUID()
			const blocking = await this.put(
				commands,
				pk,
				input,
				token,
				this.clock.now(),
			)

			if (blocking === null) {
				return this.claimed(commands, pk, input, token)
			}

			const isAbsent =
				blocking === undefined || this.isRetakeable(blocking, this.clock.now())

			if (isAbsent) {
				retakes++

				if (retakes > MAX_CONSECUTIVE_RETAKES) {
					throw new Error(
						`[DynamoDbIdempotencyStore] the claim condition kept failing on an absent or expired item of table ${this.tableName}`,
					)
				}

				continue
			}

			retakes = 0
			const settled = await this.waitFor(
				commands,
				pk,
				blocking,
				input,
				startedAt,
			)

			if (settled) {
				return settled
			}
		}
	}

	/**
	 * Follows a live item with consistent reads until it is done or the wait is
	 * over. `undefined` when it vanished, expired or lost its lease: the caller
	 * writes again.
	 */
	private async waitFor(
		commands: DynamoDbIdempotencyCommands,
		pk: string,
		item: Item,
		input: IdempotencyClaimInput,
		startedAt: number,
	): Promise<IdempotencyClaim | undefined> {
		let current = item

		for (;;) {
			if (current.status?.S === 'done') {
				return {
					record: recordOf(current),
					status: 'done',
				}
			}

			const delay = nextPollDelay(
				startedAt,
				this.clock.now(),
				input.waitTimeoutMilliseconds,
			)

			if (delay === undefined) {
				return {
					status: 'in_flight',
				}
			}

			await this.clock.sleep(delay)
			const read = await this.read(commands, pk)
			const isAbsent =
				read === undefined || this.isRetakeable(read, this.clock.now())

			if (isAbsent) {
				return undefined
			}

			current = read
		}
	}

	private loadCommands(): Promise<DynamoDbIdempotencyCommands> {
		const commands =
			this.commands ??
			import('@aws-sdk/client-dynamodb').catch((error: unknown) => {
				this.commands = undefined
				throw new Error(
					'[DynamoDbIdempotencyStore] requires @aws-sdk/client-dynamodb to be installed',
					{
						cause: error,
					},
				)
			})
		this.commands = commands

		return commands
	}

	private isRetakeable(item: Item, now: number): boolean {
		const isExpired =
			numberOf(item, IDEMPOTENCY_TTL_ATTRIBUTE) < Math.floor(now / 1_000)
		const isLeaseOver =
			item.status?.S === 'in_flight' && numberOf(item, 'lease_until') < now

		return isExpired || isLeaseOver
	}

	/**
	 * Writes the in-flight item. `null` when it is there; otherwise the item
	 * that blocked it, or `undefined` when that item is already gone.
	 */
	private async put(
		commands: DynamoDbIdempotencyCommands,
		pk: string,
		input: IdempotencyClaimInput,
		token: string,
		now: number,
	): Promise<Item | null | undefined> {
		const leaseUntil = now + input.leaseMilliseconds
		const expiresAt = Math.max(
			Math.floor(now / 1_000) + input.timeToLiveSeconds,
			Math.ceil(leaseUntil / 1_000) + 1,
		)

		try {
			await this.client.send(
				commandOf(commands.PutItemCommand, {
					ConditionExpression: `attribute_not_exists(${IDEMPOTENCY_TABLE_KEY}) OR ${IDEMPOTENCY_TTL_ATTRIBUTE} < :nowSeconds OR (#status = :inFlight AND lease_until < :nowMs)`,
					ExpressionAttributeNames: {
						'#status': 'status',
					},
					ExpressionAttributeValues: {
						':inFlight': {
							S: 'in_flight',
						},
						':nowMs': {
							N: String(now),
						},
						':nowSeconds': {
							N: String(Math.floor(now / 1_000)),
						},
					},
					Item: {
						[IDEMPOTENCY_TABLE_KEY]: {
							S: pk,
						},
						[IDEMPOTENCY_TTL_ATTRIBUTE]: {
							N: String(expiresAt),
						},
						fingerprint: {
							S: input.fingerprint,
						},
						lease_until: {
							N: String(leaseUntil),
						},
						status: {
							S: 'in_flight',
						},
						token: {
							S: token,
						},
					},
					ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
					TableName: this.tableName,
				}),
			)

			return null
		} catch (error) {
			if (!isConditionalCheckFailed(error)) {
				throw error
			}

			const blocking = error.Item ?? (await this.read(commands, pk))

			// The client sends a write again when its answer got lost: the item
			// that refuses the second one is this very claim.
			return blocking?.token?.S === token ? null : blocking
		}
	}

	private async read(
		commands: DynamoDbIdempotencyCommands,
		pk: string,
	): Promise<Item | undefined> {
		const response = (await this.client.send(
			commandOf(commands.GetItemCommand, {
				ConsistentRead: true,
				Key: {
					[IDEMPOTENCY_TABLE_KEY]: {
						S: pk,
					},
				},
				TableName: this.tableName,
			}),
		)) as {
			Item?: Item
		}

		return response.Item
	}

	private claimed(
		commands: DynamoDbIdempotencyCommands,
		pk: string,
		input: IdempotencyClaimInput,
		token: string,
	): IdempotencyClaim {
		return {
			complete: async (record) => {
				const expiresAt =
					Math.floor(this.clock.now() / 1_000) + input.timeToLiveSeconds

				await this.client.send(
					commandOf(commands.PutItemCommand, {
						Item: {
							[IDEMPOTENCY_TABLE_KEY]: {
								S: pk,
							},
							[IDEMPOTENCY_TTL_ATTRIBUTE]: {
								N: String(expiresAt),
							},
							fingerprint: {
								S: record.fingerprint,
							},
							status: {
								S: 'done',
							},
							...resultAttributes(record),
						},
						TableName: this.tableName,
					}),
				)
			},
			release: async () => {
				try {
					await this.client.send(
						commandOf(commands.DeleteItemCommand, {
							ConditionExpression: '#token = :token',
							ExpressionAttributeNames: {
								'#token': 'token',
							},
							ExpressionAttributeValues: {
								':token': {
									S: token,
								},
							},
							Key: {
								[IDEMPOTENCY_TABLE_KEY]: {
									S: pk,
								},
							},
							TableName: this.tableName,
						}),
					)
				} catch (error) {
					if (!isConditionalCheckFailed(error)) {
						throw error
					}
				}
			},
			status: 'claimed',
		}
	}
}
