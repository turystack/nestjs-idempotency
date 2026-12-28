import { ConflictError } from '@turystack/exceptions'
import { describe, expect, it, vi } from 'vitest'

import {
	IdempotencyInFlightError,
	IdempotencyKeyReusedError,
	IdempotencyResultUnavailableError,
} from '@/idempotency.errors.js'
import { IdempotencyService } from '@/idempotency.service.js'
import type { IdempotencyStore } from '@/idempotency.types.js'

import { MemoryIdempotencyStore } from '@/store/memory.store.js'

function createService(store: IdempotencyStore = new MemoryIdempotencyStore()) {
	return {
		service: new IdempotencyService(store, {
			prefix: 'idempotency',
			timeToLiveSeconds: 3_600,
		}),
		store,
	}
}

describe('IdempotencyService over the memory store', () => {
	it('runs once and replays the stored result', async () => {
		const { service } = createService()
		const operation = vi.fn(async () => ({
			id: 'charge-1',
		}))

		await expect(service.run('pay-1', operation)).resolves.toEqual({
			id: 'charge-1',
		})
		await expect(service.run('pay-1', operation)).resolves.toEqual({
			id: 'charge-1',
		})
		expect(operation).toHaveBeenCalledTimes(1)
	})

	it('answers undefined to a repeat in skip mode, even when a result was stored', async () => {
		const { service } = createService()
		const operation = vi.fn(async () => 'processed')

		await service.run('evt-1', operation)

		await expect(
			service.run('evt-1', operation, {
				mode: 'skip',
			}),
		).resolves.toBeUndefined()
		expect(operation).toHaveBeenCalledTimes(1)
	})

	it('stores no result in skip mode', async () => {
		const { service } = createService()

		await service.run('evt-1', async () => 'processed', {
			mode: 'skip',
		})

		await expect(service.run('evt-1', async () => 'again')).resolves.toBe(
			undefined,
		)
	})

	it('rejects the same key with a different payload', async () => {
		const { service } = createService()
		await service.run('pay-1', async () => 'charged', {
			payload: {
				amount: 100,
			},
		})

		await expect(
			service.run('pay-1', async () => 'charged', {
				payload: {
					amount: 999,
				},
			}),
		).rejects.toBeInstanceOf(IdempotencyKeyReusedError)
	})

	it('releases the claim when the operation throws, so a retry runs it', async () => {
		const { service } = createService()
		const operation = vi
			.fn(async () => 'charged')
			.mockRejectedValueOnce(new Error('gateway down'))

		await expect(service.run('pay-1', operation)).rejects.toThrow(
			'gateway down',
		)
		await expect(service.run('pay-1', operation)).resolves.toBe('charged')
		expect(operation).toHaveBeenCalledTimes(2)
	})

	it('fails with IdempotencyInFlightError while another caller holds the key', async () => {
		const { service, store } = createService()
		await store.claim({
			fingerprint: 'other',
			key: 'idempotency:payment:user-42:pay-1',
			leaseMilliseconds: 30_000,
			timeToLiveSeconds: 3_600,
			waitTimeoutMilliseconds: 0,
		})
		const operation = vi.fn(async () => 'charged')

		const error = await service
			.run('payment:user-42:pay-1', operation, {
				waitTimeout: 0,
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(IdempotencyInFlightError)
		expect(error).toBeInstanceOf(ConflictError)
		expect(error).toMatchObject({
			code: 'idempotency.in_flight',
			key: 'payment:user-42:pay-1',
			statusCode: 409,
		})
		expect(error).not.toHaveProperty('keyDigest')
		expect(JSON.stringify(error)).toContain('payment:user-42:pay-1')
		expect(operation).not.toHaveBeenCalled()
	})

	it('passes the prefixed key, lease, time to live and wait to the store', async () => {
		const store = new MemoryIdempotencyStore()
		const claim = vi.spyOn(store, 'claim')
		const { service } = createService(store)

		await service.run('pay-1', async () => 'charged', {
			lockTimeToLiveMilliseconds: 10_000,
			timeToLiveSeconds: 604_800,
			waitTimeout: 0,
		})
		await service.run('pay-2', async () => 'charged')

		expect(claim.mock.calls[0]?.[0]).toEqual({
			fingerprint: expect.stringMatching(/^[0-9a-f]{32}$/),
			key: 'idempotency:pay-1',
			leaseMilliseconds: 10_000,
			timeToLiveSeconds: 604_800,
			waitTimeoutMilliseconds: 0,
		})
		expect(claim.mock.calls[1]?.[0]).toMatchObject({
			leaseMilliseconds: 30_000,
			timeToLiveSeconds: 3_600,
			waitTimeoutMilliseconds: 5_000,
		})
	})

	it('fails a replay whose result was too large to keep, without running again', async () => {
		const operation = vi.fn(async () => 'x')
		const omitted = createService({
			claim: async (input) => ({
				record: {
					fingerprint: input.fingerprint,
					resultOmitted: true,
				},
				status: 'done',
			}),
		})

		const error = await omitted.service
			.run('payment:user-42:pay-1', operation)
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(IdempotencyResultUnavailableError)
		expect(error).toMatchObject({
			code: 'idempotency.result_unavailable',
			key: 'payment:user-42:pay-1',
			statusCode: 409,
		})
		expect(error).not.toHaveProperty('keyDigest')
		await expect(
			omitted.service.run('payment:user-42:pay-1', operation, {
				mode: 'skip',
			}),
		).resolves.toBeUndefined()
		expect(operation).not.toHaveBeenCalled()
	})

	it('propagates a failed completion, and the key stays in flight until its lease ends', async () => {
		const store = new MemoryIdempotencyStore()
		const { service } = createService({
			claim: async (input) => {
				const claim = await store.claim(input)

				return claim.status === 'claimed'
					? {
							...claim,
							complete: async () => {
								throw new Error('table unreachable')
							},
						}
					: claim
			},
		})
		const operation = vi.fn(async () => 'charged')

		await expect(service.run('pay-1', operation)).rejects.toThrow(
			'table unreachable',
		)
		await expect(
			service.run('pay-1', operation, {
				waitTimeout: 0,
			}),
		).rejects.toBeInstanceOf(IdempotencyInFlightError)
		expect(operation).toHaveBeenCalledTimes(1)
	})

	it('answers undefined to a replay of a key first run in skip mode', async () => {
		const { service } = createService()

		await service.run('evt-1', async () => 'processed', {
			mode: 'skip',
		})

		await expect(
			service.run('evt-1', async () => 'again', {
				mode: 'replay',
			}),
		).resolves.toBeUndefined()
	})

	it('uses the defaults without module options', async () => {
		const store = new MemoryIdempotencyStore()
		const claim = vi.spyOn(store, 'claim')

		await new IdempotencyService(store).run('pay-1', async () => 'charged')

		expect(claim.mock.calls[0]?.[0]).toMatchObject({
			// The table is the library's own: the key is stored as it is given.
			key: 'pay-1',
			timeToLiveSeconds: 86_400,
		})
	})
})
