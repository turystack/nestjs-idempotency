import { createHash } from 'node:crypto'

import { Inject, Injectable, Optional } from '@nestjs/common'

import {
	DEFAULT_LOCK_TIME_TO_LIVE_MILLISECONDS,
	DEFAULT_TIME_TO_LIVE_SECONDS,
	DEFAULT_WAIT_TIMEOUT,
	IDEMPOTENCY_MODULE_OPTIONS,
	IDEMPOTENCY_STORE,
} from '@/idempotency.constants.js'
import {
	IdempotencyInFlightError,
	IdempotencyKeyReusedError,
	IdempotencyResultUnavailableError,
} from '@/idempotency.errors.js'
import type {
	IdempotencyMode,
	IdempotencyModuleOptions,
	IdempotencyOptions,
	IdempotencyRecord,
	IdempotencyStore,
} from '@/idempotency.types.js'

/**
 * Runs an operation at most once per key.
 *
 * Each run claims the key in the {@link IdempotencyStore}. A completed key
 * answers its record (`undefined` in `'skip'` mode). A key another caller
 * still holds fails with `IdempotencyInFlightError` once the wait is over. A
 * claimed key runs the operation: released when it throws, so a retry may run
 * it again; completed when it succeeds. A completed record whose result was
 * too large to store fails a replay with `IdempotencyResultUnavailableError`
 * — checked here, so every adapter answers the same.
 *
 * @example
 * ```ts
 * await this.idempotency.run(
 *   `payment:${idempotencyKey}`,
 *   () => this.createPaymentUseCase.execute(input),
 *   { timeToLiveSeconds: 86_400 },
 * )
 * ```
 */
@Injectable()
export class IdempotencyService {
	private readonly prefix: string | undefined
	private readonly defaultTimeToLiveSeconds: number

	constructor(
		@Inject(IDEMPOTENCY_STORE)
		private readonly store: IdempotencyStore,
		@Optional()
		@Inject(IDEMPOTENCY_MODULE_OPTIONS)
		options?: IdempotencyModuleOptions,
	) {
		this.prefix = options?.prefix
		this.defaultTimeToLiveSeconds =
			options?.timeToLiveSeconds ?? DEFAULT_TIME_TO_LIVE_SECONDS
	}

	/**
	 * A key is a promise that the same request produces the same effect. Reusing
	 * one with different arguments breaks that promise, so it is reported rather
	 * than silently serving the wrong stored result.
	 */
	private fingerprint(payload: unknown): string {
		return createHash('sha256')
			.update(JSON.stringify(payload ?? null))
			.digest('hex')
			.slice(0, 32)
	}

	private recordKey(key: string): string {
		return this.prefix ? `${this.prefix}:${key}` : key
	}

	private assertSamePayload(
		key: string,
		record: IdempotencyRecord,
		fingerprint: string,
	): void {
		if (record.fingerprint === fingerprint) {
			return
		}

		throw new IdempotencyKeyReusedError(key)
	}

	private replay<T>(
		key: string,
		record: IdempotencyRecord,
		fingerprint: string,
		mode: IdempotencyMode,
	): T | undefined {
		this.assertSamePayload(key, record, fingerprint)

		if (mode === 'skip') {
			return undefined
		}

		if (record.resultOmitted) {
			throw new IdempotencyResultUnavailableError(key)
		}

		return record.result as T | undefined
	}

	async run<T>(
		key: string,
		operation: () => Promise<T>,
		options: IdempotencyOptions & {
			payload?: unknown
		} = {},
	): Promise<T | undefined> {
		const mode = options.mode ?? 'replay'
		const fingerprint = this.fingerprint(options.payload)

		const claim = await this.store.claim({
			fingerprint,
			key: this.recordKey(key),
			leaseMilliseconds:
				options.lockTimeToLiveMilliseconds ??
				DEFAULT_LOCK_TIME_TO_LIVE_MILLISECONDS,
			timeToLiveSeconds:
				options.timeToLiveSeconds ?? this.defaultTimeToLiveSeconds,
			waitTimeoutMilliseconds: options.waitTimeout ?? DEFAULT_WAIT_TIMEOUT,
		})

		if (claim.status === 'done') {
			return this.replay<T>(key, claim.record, fingerprint, mode)
		}

		if (claim.status === 'in_flight') {
			throw new IdempotencyInFlightError(key)
		}

		let result: T

		try {
			result = await operation()
		} catch (error) {
			await claim.release()
			throw error
		}

		await claim.complete({
			fingerprint,
			...(mode === 'replay' && {
				result,
			}),
		})

		return result
	}
}
