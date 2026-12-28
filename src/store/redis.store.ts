import { randomUUID } from 'node:crypto'

import { IDEMPOTENCY_REDIS_PREFIX } from '@/idempotency.constants.js'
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

/** Answers what is under the key, or takes it for the lease and answers nothing. */
const CLAIM = `
	local found = redis.call('GET', KEYS[1])
	if found then
		return found
	end
	redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
	return false
`

/** Deletes the key only while it holds this very claim, in one step. */
const RELEASE = `
	if redis.call('GET', KEYS[1]) == ARGV[1] then
		return redis.call('DEL', KEYS[1])
	end
	return 0
`

/** The part of an `ioredis` client the store uses. */
export type IdempotencyRedisClient = {
	eval(
		script: string,
		numberOfKeys: number,
		...keysAndArguments: string[]
	): Promise<unknown>
	set(
		key: string,
		value: string,
		unit: 'PX',
		milliseconds: number,
	): Promise<unknown>
}

/** What the store writes, and what the `cache` adapter of 1.x left behind. */
type Entry =
	| {
			status: 'in_flight'
			token: string
	  }
	| {
			status: 'done'
			fingerprint: string
			result: {
				isOmitted: boolean
				json?: string
			}
	  }
	| {
			status?: undefined
			json: IdempotencyRecord
	  }

/**
 * {@link IdempotencyStore} on one Redis or Valkey server, by the rules of the
 * DynamoDB store: one entry per key, under `idempotency:`, first the claim and
 * then the record. The claim lives as long as its lease and the server itself
 * expires it, so a crashed attempt can be retaken. Results are kept as JSON
 * with the same size rule. `complete` overwrites: the effect already happened.
 */
export class RedisIdempotencyStore implements IdempotencyStore {
	private readonly clock: Required<IdempotencyStoreClock>

	constructor(
		private readonly client: IdempotencyRedisClient,
		clock: IdempotencyStoreClock = {},
	) {
		this.clock = resolveStoreClock(clock)
	}

	async claim(input: IdempotencyClaimInput): Promise<IdempotencyClaim> {
		const key = `${IDEMPOTENCY_REDIS_PREFIX}${input.key}`
		const claim = JSON.stringify({
			status: 'in_flight',
			token: randomUUID(),
		} satisfies Entry)
		const lease = String(Math.max(1, Math.ceil(input.leaseMilliseconds)))
		const startedAt = this.clock.now()

		for (;;) {
			const found = await this.client.eval(CLAIM, 1, key, claim, lease)

			// The client sends a command again when its answer got lost: finding
			// this very claim is having taken it.
			if (typeof found !== 'string' || found === claim) {
				return this.claimed(key, claim, input)
			}

			const entry = JSON.parse(found) as Entry

			// A record of 1.x lives under this very key until it expires: the
			// request it answered is still a repeat, never a first one.
			if (entry.status === undefined) {
				return {
					record: entry.json,
					status: 'done',
				}
			}

			if (entry.status === 'done') {
				return {
					record: deserializeRecordResult(entry.fingerprint, entry.result),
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
		}
	}

	private claimed(
		key: string,
		claim: string,
		input: IdempotencyClaimInput,
	): IdempotencyClaim {
		return {
			complete: async (record) => {
				await this.client.set(
					key,
					JSON.stringify({
						fingerprint: record.fingerprint,
						result: serializeRecordResult(record),
						status: 'done',
					} satisfies Entry),
					'PX',
					Math.max(1, Math.ceil(input.timeToLiveSeconds * 1_000)),
				)
			},
			release: async () => {
				await this.client.eval(RELEASE, 1, key, claim)
			},
			status: 'claimed',
		}
	}
}
