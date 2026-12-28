import { Logger } from '@nestjs/common'
import { Test, type TestingModule } from '@nestjs/testing'
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest'

import {
	IdempotencyInFlightError,
	IdempotencyKeyReusedError,
} from '@/idempotency.errors.js'
import { IdempotencyModule } from '@/idempotency.module.js'
import { IdempotencyService } from '@/idempotency.service.js'
import { type TestStorage, wait } from '@/storage.fixture.js'

/**
 * Idempotency as an app runs it: two instances, each with its own services,
 * one storage. The unit suite fakes the storage, so it cannot see what
 * happens when a lease really ends. The same cases run on every adapter.
 */
export function describeIdempotencyBehavior(storage: TestStorage): void {
	describe(`idempotency · ${storage.name}, two instances`, () => {
		// The keys of a run outlive it: each run has its own.
		const prefix = `run-${Date.now()}`
		let one: TestingModule
		let other: TestingModule

		const instance = async (): Promise<TestingModule> => {
			const moduleRef = await Test.createTestingModule({
				imports: [
					IdempotencyModule.register({
						...storage.options,
						prefix,
					}),
				],
			}).compile()
			await moduleRef.init()

			return moduleRef
		}

		beforeAll(async () => {
			await storage.start()
			;[one, other] = await Promise.all([
				instance(),
				instance(),
			])
		}, 30_000)

		afterAll(async () => {
			await Promise.all([
				one?.close(),
				other?.close(),
			])
			await storage.stop()
		})

		beforeEach(() => {
			vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
		})

		afterEach(() => {
			vi.restoreAllMocks()
		})

		it('charges once for a double click that reached both instances', async () => {
			let charges = 0
			const charge = async () => {
				charges += 1
				await wait(100)

				return {
					invoice_id: `inv_${charges}`,
				}
			}

			const answers = await Promise.all(
				Array.from(
					{
						length: 50,
					},
					(_, index) =>
						(index % 2 ? one : other)
							.get(IdempotencyService)
							.run('checkout:1', charge),
				),
			)

			expect(charges).toBe(1)
			expect(answers).toEqual(
				Array.from(
					{
						length: 50,
					},
					() => ({
						invoice_id: 'inv_1',
					}),
				),
			)
		})

		it('runs once more, and only once, when the first run outlives its lease and fails', async () => {
			let running = 0
			let runs = 0
			let overlapped = 0
			const retry = async () => {
				runs += 1
				running += 1
				overlapped = Math.max(overlapped, running)
				await wait(900)
				running -= 1

				return 'charged'
			}

			const slow = one.get(IdempotencyService).run(
				'checkout:2',
				async () => {
					await wait(1_300)
					throw new Error('provider timed out')
				},
				{
					lockTimeToLiveMilliseconds: 1_000,
				},
			)
			const slowFailure = expect(slow).rejects.toThrow('provider timed out')

			// The lease ended: the second caller retakes the key.
			await wait(1_100)
			const second = other.get(IdempotencyService).run('checkout:2', retry)

			// The first one fails and releases, with the second still running.
			await slowFailure
			const third = one.get(IdempotencyService).run('checkout:2', retry)

			await expect(second).resolves.toBe('charged')
			await expect(third).resolves.toBe('charged')
			expect(runs).toBe(1)
			expect(overlapped).toBe(1)
		})

		it('lets a retry run at once after a failure', async () => {
			const service = one.get(IdempotencyService)

			await expect(
				service.run('webhook:1', async () => {
					throw new Error('database is away')
				}),
			).rejects.toThrow('database is away')
			await expect(
				other.get(IdempotencyService).run('webhook:1', async () => 'handled', {
					waitTimeout: 0,
				}),
			).resolves.toBe('handled')
		})

		it('answers in_flight at once under waitTimeout: 0', async () => {
			const running = one
				.get(IdempotencyService)
				.run('checkout:3', () => wait(300).then(() => 'done'))
			await wait(50)

			await expect(
				other.get(IdempotencyService).run('checkout:3', async () => 'twice', {
					waitTimeout: 0,
				}),
			).rejects.toThrow(IdempotencyInFlightError)
			await expect(running).resolves.toBe('done')
		})

		it('refuses the key with another payload, and replays the first result', async () => {
			const paidAt = new Date('2026-12-21T10:00:00Z')
			await one.get(IdempotencyService).run('checkout:4', async () => paidAt, {
				payload: {
					amount: 100,
				},
			})

			await expect(
				other
					.get(IdempotencyService)
					.run('checkout:4', async () => new Date(), {
						payload: {
							amount: 200,
						},
					}),
			).rejects.toThrow(IdempotencyKeyReusedError)
			await expect(
				other
					.get(IdempotencyService)
					.run('checkout:4', async () => new Date(), {
						payload: {
							amount: 100,
						},
					}),
			).resolves.toEqual(paidAt.toISOString())
		})
	})
}
