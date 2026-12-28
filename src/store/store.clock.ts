import type { IdempotencyStoreClock } from '@/idempotency.types.js'

/** Longest pause between two looks at another caller's live claim, in ms. */
export const IDEMPOTENCY_POLL_INTERVAL_MILLISECONDS = 250

/** The clock of a store, with the real time and timer filled in. */
export function resolveStoreClock(
	clock: IdempotencyStoreClock = {},
): Required<IdempotencyStoreClock> {
	return {
		now: clock.now ?? Date.now,
		sleep:
			clock.sleep ??
			((milliseconds) =>
				new Promise((resolve) => setTimeout(resolve, milliseconds))),
	}
}

/**
 * How long to pause before looking again at a live claim, or `undefined` when
 * the wait is over.
 */
export function nextPollDelay(
	startedAt: number,
	now: number,
	waitTimeoutMilliseconds: number,
): number | undefined {
	const remaining = waitTimeoutMilliseconds - (now - startedAt)

	if (remaining <= 0) {
		return undefined
	}

	return Math.min(IDEMPOTENCY_POLL_INTERVAL_MILLISECONDS, remaining)
}
