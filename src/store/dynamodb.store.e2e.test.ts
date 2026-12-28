import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

import {
	ConditionalCheckFailedException,
	CreateTableCommand,
	DeleteTableCommand,
	DescribeTableCommand,
	DescribeTimeToLiveCommand,
	DynamoDBClient,
	GetItemCommand,
	ListTablesCommand,
	PutItemCommand,
	UpdateTimeToLiveCommand,
	waitUntilTableExists,
} from '@aws-sdk/client-dynamodb'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
	IDEMPOTENCY_TABLE_KEY,
	IDEMPOTENCY_TTL_ATTRIBUTE,
} from '@/idempotency.constants.js'
import type {
	IdempotencyClaim,
	IdempotencyClaimInput,
	IdempotencyStore,
} from '@/idempotency.types.js'

import { createIdempotencyStore } from '@/store/create-idempotency-store.js'

const endpoint =
	process.env.IDEMPOTENCY_LIVE_ENDPOINT ?? 'http://localhost:8001'
const TABLE_PREFIX = 'zzidem-'
const LOCAL_HOSTS = new Set([
	'127.0.0.1',
	'localhost',
])

function localClient(url: string): DynamoDBClient {
	const isLocal = LOCAL_HOSTS.has(new URL(url).hostname)

	if (!isLocal) {
		throw new Error(
			`IDEMPOTENCY_LIVE_ENDPOINT must be a local emulator, got ${url}`,
		)
	}

	return new DynamoDBClient({
		credentials: {
			accessKeyId: 'test',
			secretAccessKey: 'test',
		},
		endpoint: url,
		region: 'us-east-1',
	})
}

async function tableNames(client: DynamoDBClient): Promise<string[]> {
	const names: string[] = []
	let start: string | undefined

	do {
		const page = await client.send(
			new ListTablesCommand({
				ExclusiveStartTableName: start,
			}),
		)
		names.push(...(page.TableNames ?? []))
		start = page.LastEvaluatedTableName
	} while (start)

	return names
}

async function deleteStaleTables(
	client: DynamoDBClient,
	runStartedAt: number,
): Promise<string[]> {
	const deleted: string[] = []
	const candidates = (await tableNames(client)).filter((name) =>
		name.startsWith(TABLE_PREFIX),
	)

	for (const name of candidates) {
		const { Table } = await client.send(
			new DescribeTableCommand({
				TableName: name,
			}),
		)
		const createdAt = Table?.CreationDateTime?.getTime() ?? 0
		const isStale = createdAt < runStartedAt

		if (isStale) {
			await client.send(
				new DeleteTableCommand({
					TableName: name,
				}),
			)
			deleted.push(name)
		}
	}

	return deleted
}

function inputOf(
	key: string,
	overrides: Partial<IdempotencyClaimInput> = {},
): IdempotencyClaimInput {
	return {
		fingerprint: 'fp-1',
		key,
		leaseMilliseconds: 30_000,
		timeToLiveSeconds: 3_600,
		waitTimeoutMilliseconds: 0,
		...overrides,
	}
}

function claimed(claim: IdempotencyClaim) {
	if (claim.status !== 'claimed') {
		throw new Error(`expected claimed, got ${claim.status}`)
	}

	return claim
}

describe('DynamoDbIdempotencyStore · real server', () => {
	const runStartedAt = Date.now()
	const tableName = `${TABLE_PREFIX}${runStartedAt}-${randomUUID().slice(0, 8)}`
	let client: DynamoDBClient
	let store: IdempotencyStore

	beforeAll(async () => {
		client = localClient(endpoint)
		const stale = await deleteStaleTables(client, runStartedAt)
		console.info(`[live] stale ${TABLE_PREFIX} tables deleted: ${stale}`)

		await client.send(
			new CreateTableCommand({
				AttributeDefinitions: [
					{
						AttributeName: IDEMPOTENCY_TABLE_KEY,
						AttributeType: 'S',
					},
				],
				BillingMode: 'PAY_PER_REQUEST',
				KeySchema: [
					{
						AttributeName: IDEMPOTENCY_TABLE_KEY,
						KeyType: 'HASH',
					},
				],
				TableName: tableName,
			}),
		)
		await waitUntilTableExists(
			{
				client,
				maxWaitTime: 30,
			},
			{
				TableName: tableName,
			},
		)
		await client.send(
			new UpdateTimeToLiveCommand({
				TableName: tableName,
				TimeToLiveSpecification: {
					AttributeName: IDEMPOTENCY_TTL_ATTRIBUTE,
					Enabled: true,
				},
			}),
		)
		console.info(`[live] table created: ${tableName}`)

		store = await createIdempotencyStore({
			adapter: 'dynamodb',
			dynamodb: {
				client,
				tableName,
			},
		})
	}, 60_000)

	afterAll(async () => {
		if (!client) {
			return
		}

		await client.send(
			new DeleteTableCommand({
				TableName: tableName,
			}),
		)
		console.info(`[live] table deleted: ${tableName}`)
		client.destroy()
	}, 60_000)

	it('reports the TTL attribute the table was given', async () => {
		const { TimeToLiveDescription } = await client.send(
			new DescribeTimeToLiveCommand({
				TableName: tableName,
			}),
		)
		console.info(
			`[live] DescribeTimeToLive: ${JSON.stringify(TimeToLiveDescription)}`,
		)

		expect(TimeToLiveDescription?.AttributeName).toBe(IDEMPOTENCY_TTL_ATTRIBUTE)
		expect([
			'ENABLED',
			'ENABLING',
		]).toContain(TimeToLiveDescription?.TimeToLiveStatus)
	})

	it('claims, completes and answers the done record', async () => {
		const claim = claimed(await store.claim(inputOf('live:done')))
		await claim.complete({
			fingerprint: 'fp-1',
			result: {
				amount: 100,
				id: 'charge-1',
			},
		})

		await expect(store.claim(inputOf('live:done'))).resolves.toEqual({
			record: {
				fingerprint: 'fp-1',
				result: {
					amount: 100,
					id: 'charge-1',
				},
			},
			status: 'done',
		})

		const { Item } = await client.send(
			new GetItemCommand({
				ConsistentRead: true,
				Key: {
					pk: {
						S: 'live:done',
					},
				},
				TableName: tableName,
			}),
		)
		expect(Item).not.toHaveProperty('token')
		expect(Item).not.toHaveProperty('lease_until')
		expect(Item?.status?.S).toBe('done')
	})

	it('gives the key to exactly one of many concurrent claims', async () => {
		const claims = await Promise.all(
			Array.from(
				{
					length: 12,
				},
				() => store.claim(inputOf('live:concurrent')),
			),
		)
		const statuses = claims.map((claim) => claim.status)

		expect(statuses.filter((status) => status === 'claimed')).toHaveLength(1)
		expect(statuses.filter((status) => status === 'in_flight')).toHaveLength(11)
	})

	it('retakes a claim whose lease ran out; the old holder cannot release it', async () => {
		const crashed = claimed(
			await store.claim(
				inputOf('live:lease', {
					leaseMilliseconds: 300,
				}),
			),
		)
		await sleep(450)

		const retaken = claimed(await store.claim(inputOf('live:lease')))
		await crashed.release()

		await expect(store.claim(inputOf('live:lease'))).resolves.toEqual({
			status: 'in_flight',
		})
		await retaken.release()
	})

	it('lets a released key be claimed again', async () => {
		const first = claimed(await store.claim(inputOf('live:release')))
		await first.release()

		expect((await store.claim(inputOf('live:release'))).status).toBe('claimed')
	})

	it('waits for the holder and answers its record', async () => {
		const holder = claimed(await store.claim(inputOf('live:wait')))
		const waiting = store.claim(
			inputOf('live:wait', {
				waitTimeoutMilliseconds: 3_000,
			}),
		)
		await sleep(300)
		await holder.complete({
			fingerprint: 'fp-1',
			result: 'charged',
		})

		await expect(waiting).resolves.toMatchObject({
			record: {
				result: 'charged',
			},
			status: 'done',
		})
	})

	it('treats an item past expires_at as absent before TTL deletes it', async () => {
		await client.send(
			new PutItemCommand({
				Item: {
					expires_at: {
						N: String(Math.floor(Date.now() / 1_000) - 10),
					},
					fingerprint: {
						S: 'old',
					},
					pk: {
						S: 'live:expired',
					},
					status: {
						S: 'done',
					},
				},
				TableName: tableName,
			}),
		)

		expect((await store.claim(inputOf('live:expired'))).status).toBe('claimed')
	})

	it('reports whether ALL_OLD comes back on a failed condition', async () => {
		let error: unknown

		try {
			await client.send(
				new PutItemCommand({
					ConditionExpression: 'attribute_not_exists(pk)',
					Item: {
						pk: {
							S: 'live:done',
						},
					},
					ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
					TableName: tableName,
				}),
			)
		} catch (caught) {
			error = caught
		}

		expect(error).toBeInstanceOf(ConditionalCheckFailedException)
		const item = (error as ConditionalCheckFailedException).Item
		console.info(
			`[live] ReturnValuesOnConditionCheckFailure ALL_OLD item: ${JSON.stringify(item ?? null)}`,
		)
	})
})
