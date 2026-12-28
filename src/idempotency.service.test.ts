import { Test } from '@nestjs/testing'
import { ConflictError } from '@turystack/exceptions'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
	IDEMPOTENCY_MODULE_OPTIONS,
	IDEMPOTENCY_STORE,
} from '@/idempotency.constants.js'
import { IdempotencyService } from '@/idempotency.service.js'

import { fakeRedis } from '@/store/redis.fixture.js'
import { RedisIdempotencyStore } from '@/store/redis.store.js'

async function createService(redis: ReturnType<typeof fakeRedis>) {
	const moduleRef = await Test.createTestingModule({
		providers: [
			IdempotencyService,
			{
				provide: IDEMPOTENCY_STORE,
				useValue: new RedisIdempotencyStore(redis.client),
			},
			{
				provide: IDEMPOTENCY_MODULE_OPTIONS,
				useValue: {
					timeToLiveSeconds: 3_600,
				},
			},
		],
	}).compile()

	return {
		service: moduleRef.get<IdempotencyService>(IdempotencyService),
	}
}

describe('IdempotencyService', () => {
	let redis: ReturnType<typeof fakeRedis>

	beforeEach(() => {
		redis = fakeRedis()
	})

	it('runs the operation on the first call', async () => {
		const { service } = await createService(redis)
		const operation = vi.fn(async () => 'charged')

		await expect(service.run('pay-1', operation)).resolves.toBe('charged')
		expect(operation).toHaveBeenCalledTimes(1)
	})

	it('replays the stored result without running again', async () => {
		const { service } = await createService(redis)
		const operation = vi.fn(async () => 'charged')

		await service.run('pay-1', operation)
		await expect(service.run('pay-1', operation)).resolves.toBe('charged')

		expect(operation).toHaveBeenCalledTimes(1)
	})

	it('skips without storing a result when the caller is not waiting for one', async () => {
		const { service } = await createService(redis)
		const operation = vi.fn(async () => 'processed')

		await service.run('evt-1', operation, {
			mode: 'skip',
		})

		await expect(
			service.run('evt-1', operation, {
				mode: 'skip',
			}),
		).resolves.toBeUndefined()
		expect(operation).toHaveBeenCalledTimes(1)

		expect(redis.entries.get('idempotency:evt-1')).not.toContain('processed')
	})

	it('rejects the same key used with a different payload', async () => {
		const { service } = await createService(redis)

		await service.run('pay-1', async () => 'charged', {
			payload: {
				amount: 100,
			},
		})

		const error = await service
			.run('pay-1', async () => 'charged', {
				payload: {
					amount: 999,
				},
			})
			.catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(ConflictError)
		expect(error).toMatchObject({
			code: 'idempotency.key_reused',
			key: 'pay-1',
			message: 'The idempotency key was already used with a different payload.',
			metadata: undefined,
			statusCode: 409,
		})
		expect(error).not.toHaveProperty('keyDigest')
	})

	it('accepts the same key with the same payload', async () => {
		const { service } = await createService(redis)

		await service.run('pay-1', async () => 'charged', {
			payload: {
				amount: 100,
			},
		})

		await expect(
			service.run('pay-1', async () => 'charged', {
				payload: {
					amount: 100,
				},
			}),
		).resolves.toBe('charged')
	})

	it('holds the in-flight guard for a bounded time, not the whole key window', async () => {
		const { service } = await createService(redis)

		await service.run('pay-1', async () => 'charged', {
			timeToLiveSeconds: 604_800,
		})

		// A guard held for the 7-day key window would block every retry until it
		// expired; it only has to outlast one execution.
		expect(redis.client.eval).toHaveBeenCalledWith(
			expect.any(String),
			1,
			'idempotency:pay-1',
			expect.any(String),
			'30000',
		)
	})

	it('releases the guard even when the operation throws', async () => {
		const { service } = await createService(redis)

		await expect(
			service.run('pay-1', async () => {
				throw new Error('gateway down')
			}),
		).rejects.toThrow('gateway down')

		expect(redis.entries.size).toBe(0)
	})

	it('does not remember a failed operation', async () => {
		const { service } = await createService(redis)
		const operation = vi
			.fn(async () => 'charged')
			.mockRejectedValueOnce(new Error('gateway down'))

		await expect(service.run('pay-1', operation)).rejects.toThrow(
			'gateway down',
		)
		await expect(service.run('pay-1', operation)).resolves.toBe('charged')

		expect(operation).toHaveBeenCalledTimes(2)
	})
})
