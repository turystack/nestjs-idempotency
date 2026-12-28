import { ConflictError } from '@turystack/exceptions'

/**
 * A key already used with a different payload: a bug, not a retry. HTTP 409,
 * code `idempotency.key_reused`, serialized by `AppErrorTransform` as
 * `{ status_code: 409, code: 'idempotency.key_reused', message }`.
 *
 * `key` is the resolved key in full (`payment:<header>`, an event id, a
 * user) — a plain field, so `AppErrorTransform` writes it to the log line as
 * `key`; nothing of the key reaches the API body. A client already knows the
 * header it sent.
 */
export class IdempotencyKeyReusedError extends ConflictError {
	static readonly code = 'idempotency.key_reused'

	override readonly name = 'IdempotencyKeyReusedError'

	/** The resolved key, in full — for the log line, not the API body. */
	readonly key: string

	constructor(key: string) {
		super(
			'The idempotency key was already used with a different payload.',
			undefined,
			IdempotencyKeyReusedError.code,
		)
		this.key = key
	}
}

/**
 * Another caller holds a live claim on the key and did not finish within the
 * wait: the operation was not run, so a retry later is safe. HTTP 409, code
 * `idempotency.in_flight`. Like {@link IdempotencyKeyReusedError}, the
 * resolved key is kept in full as `key`.
 */
export class IdempotencyInFlightError extends ConflictError {
	static readonly code = 'idempotency.in_flight'

	override readonly name = 'IdempotencyInFlightError'

	/** The resolved key, in full — for the log line, not the API body. */
	readonly key: string

	constructor(key: string) {
		super(
			'An operation with this idempotency key is still in progress.',
			undefined,
			IdempotencyInFlightError.code,
		)
		this.key = key
	}
}

/**
 * The key completed, but its result was too large to store, so a replay has
 * nothing to answer with. HTTP 409, code `idempotency.result_unavailable`.
 * Raised instead of answering `undefined` as if it were the result; the
 * operation is not run again. The resolved key is kept in full as `key`.
 */
export class IdempotencyResultUnavailableError extends ConflictError {
	static readonly code = 'idempotency.result_unavailable'

	override readonly name = 'IdempotencyResultUnavailableError'

	/** The resolved key, in full — for the log line, not the API body. */
	readonly key: string

	constructor(key: string) {
		super(
			'The idempotency key already completed, but its result was too large to keep.',
			undefined,
			IdempotencyResultUnavailableError.code,
		)
		this.key = key
	}
}
