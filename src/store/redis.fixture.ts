import { vi } from 'vitest'

import type { IdempotencyRedisClient } from '@/store/redis.store.js'

/**
 * A Redis in memory for the unit tests: the two scripts of the store and
 * `SET`, with no expiry. The end-to-end suite is what proves the scripts.
 */
export function fakeRedis() {
	const entries = new Map<string, string>()
	const client = {
		eval: vi.fn(
			async (
				script: string,
				_numberOfKeys: number,
				key: string,
				claim: string,
			): Promise<unknown> => {
				const found = entries.get(key) ?? null
				const isRelease = script.includes('DEL')

				if (isRelease) {
					return found === claim && entries.delete(key) ? 1 : 0
				}

				if (found === null) {
					entries.set(key, claim)
				}

				return found
			},
		),
		set: vi.fn(async (key: string, value: string) => {
			entries.set(key, value)

			return 'OK'
		}),
	} satisfies IdempotencyRedisClient

	return {
		client,
		entries,
	}
}
