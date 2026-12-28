import { Test } from '@nestjs/testing'
import { ConfigModule, defineConfigSchema } from '@turystack/nestjs-config'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { IDEMPOTENCY_MODULE_OPTIONS } from '@/idempotency.constants.js'
import { IdempotencyModule } from '@/idempotency.module.js'
import type { IdempotencyModuleOptions } from '@/idempotency.types.js'

const schema = defineConfigSchema({
	IDEMPOTENCY_TIME_TO_LIVE_SECONDS: z.coerce.number(),
})

afterEach(() => {
	vi.unstubAllEnvs()
})

function optionsOf(moduleRef: {
	get: <T>(token: symbol) => T
}): IdempotencyModuleOptions {
	return moduleRef.get<IdempotencyModuleOptions>(IDEMPOTENCY_MODULE_OPTIONS)
}

describe('IdempotencyModule.register', () => {
	it('applies the defaults to what is omitted', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				IdempotencyModule.register({
					adapter: 'memory',
				}),
			],
		}).compile()

		expect(optionsOf(moduleRef)).toEqual({
			adapter: 'memory',
			timeToLiveSeconds: 86_400,
		})
	})

	it('accepts a plain options object', async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [
				IdempotencyModule.register({
					adapter: 'memory',
					timeToLiveSeconds: 604_800,
				}),
			],
		}).compile()

		expect(optionsOf(moduleRef).timeToLiveSeconds).toBe(604_800)
	})

	it('accepts a (config) => options factory, like every other module', async () => {
		vi.stubEnv('IDEMPOTENCY_TIME_TO_LIVE_SECONDS', '604800')

		const moduleRef = await Test.createTestingModule({
			imports: [
				ConfigModule.register({
					schema,
				}),
				IdempotencyModule.register((config) => ({
					adapter: 'memory',
					timeToLiveSeconds: config.get(
						'IDEMPOTENCY_TIME_TO_LIVE_SECONDS',
					) as number,
				})),
			],
		}).compile()

		expect(optionsOf(moduleRef).timeToLiveSeconds).toBe(604_800)
	})

	it('says what is missing when the factory form has no ConfigModule', async () => {
		await expect(
			Test.createTestingModule({
				imports: [
					IdempotencyModule.register(() => ({
						timeToLiveSeconds: 1,
					})),
				],
			}).compile(),
		).rejects.toThrow('requires ConfigModule')
	})

	it('is global, so consumers do not import it everywhere', () => {
		expect(IdempotencyModule.register().global).toBe(true)
	})
})
