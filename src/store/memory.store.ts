import { randomUUID } from 'node:crypto'

import type {
	IdempotencyClaim,
	IdempotencyClaimInput,
	IdempotencyRecord,
	IdempotencyStore,
	IdempotencyStoreClock,
} from '@/idempotency.types.js'

import { nextPollDelay, resolveStoreClock } from '@/store/store.clock.js'
import {
	deserializeRecordResult,
	serializeRecordResult,
} from '@/store/store.result.js'

type MemoryEntry = {
	status: 'in_flight' | 'done'
	token?: string
	leaseUntil: number
	expiresAt: number
	fingerprint: string
	result: {
		isOmitted: boolean
		json?: string
	}
}

/**
 * {@link IdempotencyStore} in a `Map` of this process: the claim, lease and
 * time-to-live rules of the DynamoDB store, without the network. For unit
 * tests and single-process tools — two processes never see each other's
 * keys. Results are kept as JSON with the DynamoDB size rule, so a replay
 * answers the same copy, and the same omission, DynamoDB would.
 */
export class MemoryIdempotencyStore implements IdempotencyStore {
	private readonly entries = new Map<string, MemoryEntry>()
	private readonly clock: Required<IdempotencyStoreClock>

	constructor(clock: IdempotencyStoreClock = {}) {
		this.clock = resolveStoreClock(clock)
	}

	async claim(input: IdempotencyClaimInput): Promise<IdempotencyClaim> {
		const startedAt = this.clock.now()

		for (;;) {
			const now = this.clock.now()
			const entry = this.entries.get(input.key)
			const isAbsent = !entry || this.isRetakeable(entry, now)

			if (isAbsent) {
				return this.take(input, now)
			}

			if (entry.status === 'done') {
				return {
					record: deserializeRecordResult(entry.fingerprint, entry.result),
					status: 'done',
				}
			}

			const delay = nextPollDelay(startedAt, now, input.waitTimeoutMilliseconds)

			if (delay === undefined) {
				return {
					status: 'in_flight',
				}
			}

			await this.clock.sleep(delay)
		}
	}

	private isRetakeable(entry: MemoryEntry, now: number): boolean {
		const isExpired = entry.expiresAt < now
		const isLeaseOver = entry.status === 'in_flight' && entry.leaseUntil < now

		return isExpired || isLeaseOver
	}

	private take(input: IdempotencyClaimInput, now: number): IdempotencyClaim {
		const token = randomUUID()
		const leaseUntil = now + input.leaseMilliseconds

		this.entries.set(input.key, {
			expiresAt: Math.max(
				now + input.timeToLiveSeconds * 1_000,
				leaseUntil + 1_000,
			),
			fingerprint: input.fingerprint,
			leaseUntil,
			result: {
				isOmitted: false,
			},
			status: 'in_flight',
			token,
		})

		return {
			complete: async (record) => {
				this.entries.set(input.key, {
					expiresAt: this.clock.now() + input.timeToLiveSeconds * 1_000,
					fingerprint: record.fingerprint,
					leaseUntil: 0,
					result: serializeRecordResult(record),
					status: 'done',
				})
			},
			release: async () => {
				const isOwn = this.entries.get(input.key)?.token === token

				if (isOwn) {
					this.entries.delete(input.key)
				}
			},
			status: 'claimed',
		}
	}
}
