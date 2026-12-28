import { describe, expect, it, vi } from 'vitest'

import type {
	IdempotencyClaim,
	IdempotencyClaimInput,
} from '@/idempotency.types.js'

import { MemoryIdempotencyStore } from '@/store/memory.store.js'

function createClock(start = 1_700_000_000_000) {
	const clock = {
		now: () => clock.time,
		sleep: vi.fn(async (milliseconds: number) => {
			clock.time += milliseconds
		}),
		time: start,
	}

	return clock
}

function inputOf(
	overrides: Partial<IdempotencyClaimInput> = {},
): IdempotencyClaimInput {
	return {
		fingerprint: 'fp-1',
		key: 'idempotency:pay-1',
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

describe('MemoryIdempotencyStore', () => {
	it('claims an absent key and answers the completed record afterwards', async () => {
		const clock = createClock()
		const store = new MemoryIdempotencyStore(clock)

		const first = claimed(await store.claim(inputOf()))
		await first.complete({
			fingerprint: 'fp-1',
			result: {
				id: 'charge-1',
			},
		})

		await expect(store.claim(inputOf())).resolves.toEqual({
			record: {
				fingerprint: 'fp-1',
				result: {
					id: 'charge-1',
				},
			},
			status: 'done',
		})
	})

	it('answers in_flight at once with a zero wait', async () => {
		const clock = createClock()
		const store = new MemoryIdempotencyStore(clock)
		claimed(await store.claim(inputOf()))

		await expect(store.claim(inputOf())).resolves.toEqual({
			status: 'in_flight',
		})
		expect(clock.sleep).not.toHaveBeenCalled()
	})

	it('polls a live claim at most every 250 ms until the wait is over', async () => {
		const clock = createClock()
		const store = new MemoryIdempotencyStore(clock)
		claimed(await store.claim(inputOf()))

		await expect(
			store.claim(
				inputOf({
					waitTimeoutMilliseconds: 600,
				}),
			),
		).resolves.toEqual({
			status: 'in_flight',
		})
		expect(clock.sleep.mock.calls).toEqual([
			[
				250,
			],
			[
				250,
			],
			[
				100,
			],
		])
	})

	it('answers the record when the holder completes during the wait', async () => {
		const clock = createClock()
		const store = new MemoryIdempotencyStore(clock)
		const holder = claimed(await store.claim(inputOf()))
		clock.sleep.mockImplementationOnce(async (milliseconds) => {
			clock.time += milliseconds
			await holder.complete({
				fingerprint: 'fp-1',
				result: 'charged',
			})
		})

		await expect(
			store.claim(
				inputOf({
					waitTimeoutMilliseconds: 5_000,
				}),
			),
		).resolves.toMatchObject({
			record: {
				result: 'charged',
			},
			status: 'done',
		})
	})

	it('lets a released key be claimed again', async () => {
		const store = new MemoryIdempotencyStore(createClock())
		const first = claimed(await store.claim(inputOf()))

		await first.release()

		expect((await store.claim(inputOf())).status).toBe('claimed')
	})

	it('retakes a claim whose lease ran out, and the old holder cannot release the new one', async () => {
		const clock = createClock()
		const store = new MemoryIdempotencyStore(clock)
		const crashed = claimed(await store.claim(inputOf()))

		clock.time += 30_001
		const retaken = claimed(await store.claim(inputOf()))
		await crashed.release()

		await expect(store.claim(inputOf())).resolves.toEqual({
			status: 'in_flight',
		})
		await retaken.complete({
			fingerprint: 'fp-1',
		})
		expect((await store.claim(inputOf())).status).toBe('done')
	})

	it('keeps a live lease even when the time to live is shorter', async () => {
		const clock = createClock()
		const store = new MemoryIdempotencyStore(clock)
		claimed(
			await store.claim(
				inputOf({
					leaseMilliseconds: 10_000,
					timeToLiveSeconds: 1,
				}),
			),
		)

		clock.time += 5_000

		await expect(store.claim(inputOf())).resolves.toEqual({
			status: 'in_flight',
		})
	})

	it('treats a record past its time to live as absent', async () => {
		const clock = createClock()
		const store = new MemoryIdempotencyStore(clock)
		const first = claimed(
			await store.claim(
				inputOf({
					timeToLiveSeconds: 60,
				}),
			),
		)
		await first.complete({
			fingerprint: 'fp-1',
		})

		clock.time += 60_001

		expect((await store.claim(inputOf())).status).toBe('claimed')
	})

	it('keeps a lease ending exactly now as live', async () => {
		const clock = createClock()
		const store = new MemoryIdempotencyStore(clock)
		claimed(await store.claim(inputOf()))

		clock.time += 30_000

		await expect(store.claim(inputOf())).resolves.toEqual({
			status: 'in_flight',
		})
	})

	it('answers a copy of the result, as DynamoDB would', async () => {
		const store = new MemoryIdempotencyStore(createClock())
		const result = {
			at: new Date(0),
			items: [
				1,
			],
		}
		await claimed(await store.claim(inputOf())).complete({
			fingerprint: 'fp-1',
			result,
		})
		result.items.push(2)

		await expect(store.claim(inputOf())).resolves.toEqual({
			record: {
				fingerprint: 'fp-1',
				result: {
					at: '1970-01-01T00:00:00.000Z',
					items: [
						1,
					],
				},
			},
			status: 'done',
		})
	})

	it('omits a result over 350 000 bytes, as DynamoDB would', async () => {
		const store = new MemoryIdempotencyStore(createClock())
		await claimed(await store.claim(inputOf())).complete({
			fingerprint: 'fp-1',
			result: 'x'.repeat(350_000),
		})

		await expect(store.claim(inputOf())).resolves.toEqual({
			record: {
				fingerprint: 'fp-1',
				resultOmitted: true,
			},
			status: 'done',
		})
	})

	it('runs on the real clock by default', async () => {
		const store = new MemoryIdempotencyStore()
		claimed(await store.claim(inputOf()))

		await expect(
			store.claim(
				inputOf({
					waitTimeoutMilliseconds: 5,
				}),
			),
		).resolves.toEqual({
			status: 'in_flight',
		})
	})
})
