import {
	type DynamicModule,
	Inject,
	Injectable,
	type OnModuleDestroy,
} from '@nestjs/common'
import { ConfigService } from '@turystack/nestjs-config'

import {
	DEFAULT_TIME_TO_LIVE_SECONDS,
	IDEMPOTENCY_MODULE_OPTIONS,
	IDEMPOTENCY_STORAGE,
	IDEMPOTENCY_STORE,
} from '@/idempotency.constants.js'
import { IdempotencyService } from '@/idempotency.service.js'
import type { IdempotencyModuleOptions } from '@/idempotency.types.js'

import {
	type IdempotencyStorage,
	openIdempotencyStorage,
} from '@/store/idempotency.storage.js'

/**
 * Closes the connection the module opened when the application closes: open, it
 * keeps a seed or a job from ever exiting.
 */
@Injectable()
export class IdempotencyConnectionCloser implements OnModuleDestroy {
	constructor(
		@Inject(IDEMPOTENCY_STORAGE)
		private readonly storage: IdempotencyStorage,
	) {}

	async onModuleDestroy(): Promise<void> {
		await this.storage.close()
	}
}

/**
 * Registers idempotency for the whole app, and provides the
 * {@link IdempotencyStore} of the chosen adapter under `IDEMPOTENCY_STORE`.
 *
 * - `'dynamodb'` (default) keeps the keys in a table of their own, the one
 *   `IDEMPOTENCY_TABLE` describes, and needs `@aws-sdk/client-dynamodb`. The
 *   application does not start when the table is missing.
 * - `'redis'` keeps them on the Redis of `redis.url`, and needs `ioredis`.
 * - `'memory'` keeps them in this process, for tests.
 *
 * Options accept a plain object or a `(config) => options` factory that
 * receives the `ConfigService` from `@turystack/nestjs-config` at boot
 * (requires `ConfigModule` to be registered).
 *
 * @example
 * ```ts
 * @Module({
 *   imports: [
 *     IdempotencyModule.register((config) => ({
 *       dynamodb: { tablePrefix: config.get('DYNAMODB_TABLE_PREFIX') },
 *       timeToLiveSeconds: 604_800,
 *     })),
 *   ],
 * })
 * export class AppModule {}
 * ```
 */
export class IdempotencyModule {
	static register(
		options:
			| IdempotencyModuleOptions
			| ((config: ConfigService) => IdempotencyModuleOptions) = {},
	): DynamicModule {
		return {
			exports: [
				IdempotencyService,
				IDEMPOTENCY_MODULE_OPTIONS,
				IDEMPOTENCY_STORE,
			],
			global: true,
			module: IdempotencyModule,
			providers: [
				IdempotencyService,
				IdempotencyConnectionCloser,
				{
					inject: [
						{
							optional: true,
							token: ConfigService,
						},
					],
					provide: IDEMPOTENCY_MODULE_OPTIONS,
					useFactory: (config?: ConfigService): IdempotencyModuleOptions => {
						const resolved = IdempotencyModule._resolveOptions(options, config)

						return {
							...resolved,
							timeToLiveSeconds:
								resolved.timeToLiveSeconds ?? DEFAULT_TIME_TO_LIVE_SECONDS,
						}
					},
				},
				{
					inject: [
						IDEMPOTENCY_MODULE_OPTIONS,
					],
					provide: IDEMPOTENCY_STORAGE,
					useFactory: openIdempotencyStorage,
				},
				{
					inject: [
						IDEMPOTENCY_STORAGE,
					],
					provide: IDEMPOTENCY_STORE,
					useFactory: ({ store }: IdempotencyStorage) => store,
				},
			],
		}
	}

	private static _resolveOptions(
		optionsOrFactory:
			| IdempotencyModuleOptions
			| ((config: ConfigService) => IdempotencyModuleOptions),
		config?: ConfigService,
	): IdempotencyModuleOptions {
		if (typeof optionsOrFactory !== 'function') {
			return optionsOrFactory
		}

		if (!config) {
			throw new Error(
				'[IdempotencyModule] register((config) => ...) requires ConfigModule (@turystack/nestjs-config) to be registered',
			)
		}

		return optionsOrFactory(config)
	}
}
