import { describe, expect, it, vi } from 'vitest'

import type {
	IdempotencyClaim,
	IdempotencyClaimInput,
} from '@/idempotency.types.js'

import { fakeRedis } from '@/store/redis.fixture.js'
import { RedisIdempotencyStore } from '@/store/redis.store.js'

const KEY = 'idempotency:pay-1'

function createStore() {
	const redis = fakeRedis()
	const clock = {
		now: () => clock.time,
		sleep: vi.fn(async (milliseconds: number) => {
			clock.time += milliseconds
		}),
		time: 0,
	}

	return {
		clock,
		...redis,
		store: new RedisIdempotencyStore(redis.client, clock),
	}
}

const inputOf = (
	overrides: Partial<IdempotencyClaimInput> = {},
): IdempotencyClaimInput => ({
	fingerprint: 'fp-1',
	key: 'pay-1',
	leaseMilliseconds: 30_000,
	timeToLiveSeconds: 3_600,
	waitTimeoutMilliseconds: 0,
	...overrides,
})

function claimed(claim: IdempotencyClaim) {
	if (claim.status !== 'claimed') {
		throw new Error(`expected claimed, got ${claim.status}`)
	}

	return claim
}

describe('RedisIdempotencyStore', () => {
	it('takes a free key for the lease, under the prefix, in one script', async () => {
		const { client, store } = createStore()

		claimed(await store.claim(inputOf()))

		expect(client.eval).toHaveBeenCalledTimes(1)
		expect(client.eval).toHaveBeenCalledWith(
			expect.stringContaining("'PX'"),
			1,
			KEY,
			expect.stringContaining('in_flight'),
			'30000',
		)
	})

	it('keeps the record for the time to live, and answers it to the next', async () => {
		const { client, store } = createStore()

		await claimed(await store.claim(inputOf())).complete({
			fingerprint: 'fp-1',
			result: {
				paid_at: new Date('2026-12-21T10:00:00Z'),
			},
		})

		expect(client.set).toHaveBeenCalledWith(
			KEY,
			expect.any(String),
			'PX',
			3_600_000,
		)
		// JSON, as in every adapter: a date comes back as the string sent over HTTP.
		expect(await store.claim(inputOf())).toEqual({
			record: {
				fingerprint: 'fp-1',
				result: {
					paid_at: '2026-12-21T10:00:00.000Z',
				},
			},
			status: 'done',
		})
	})

	it('answers in_flight at once with no wait', async () => {
		const { clock, store } = createStore()
		await store.claim(inputOf())

		expect(await store.claim(inputOf())).toEqual({
			status: 'in_flight',
		})
		expect(clock.sleep).not.toHaveBeenCalled()
	})

	it('waits for the holder and answers its record, without taking the key', async () => {
		const { clock, store } = createStore()
		const holder = claimed(await store.claim(inputOf()))
		clock.sleep.mockImplementationOnce(async (milliseconds) => {
			clock.time += milliseconds
			await holder.complete({
				fingerprint: 'fp-1',
				result: 'charged',
			})
		})

		expect(
			await store.claim(
				inputOf({
					waitTimeoutMilliseconds: 5_000,
				}),
			),
		).toMatchObject({
			record: {
				result: 'charged',
			},
			status: 'done',
		})
		expect(clock.sleep).toHaveBeenCalledTimes(1)
	})

	it('gives up when the wait is over', async () => {
		const { clock, store } = createStore()
		await store.claim(inputOf())

		expect(
			await store.claim(
				inputOf({
					waitTimeoutMilliseconds: 600,
				}),
			),
		).toEqual({
			status: 'in_flight',
		})
		expect(clock.time).toBe(600)
	})

	it('answers a record 1.x left under the same key, until it expires', async () => {
		const { entries, store } = createStore()
		entries.set(
			KEY,
			JSON.stringify({
				json: {
					fingerprint: 'fp-1',
					result: 'charged',
				},
			}),
		)

		expect(await store.claim(inputOf())).toEqual({
			record: {
				fingerprint: 'fp-1',
				result: 'charged',
			},
			status: 'done',
		})
	})

	it('releases its own claim, and never the one that took the key after', async () => {
		const { entries, store } = createStore()
		const first = claimed(await store.claim(inputOf()))
		await first.release()
		expect(entries.size).toBe(0)

		const second = claimed(await store.claim(inputOf()))
		await first.release()
		expect(entries.size).toBe(1)
		await second.release()
		expect(entries.size).toBe(0)
	})

	it('knows its own claim when the client sent the script twice', async () => {
		const { client, store } = createStore()
		const run = client.eval.getMockImplementation() as typeof client.eval
		client.eval.mockImplementationOnce(async (...sent) => {
			await run(...sent)

			return run(...sent)
		})

		expect((await store.claim(inputOf())).status).toBe('claimed')
	})
})
