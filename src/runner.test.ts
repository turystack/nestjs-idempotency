import { readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { createIdempotencyStore, IdempotencyService } from '@/runner.js'

/** Every module a file reaches, static and lazy imports alike, as a bundler does. */
function reachedBy(file: string, reached = new Set<string>()): Set<string> {
	const source = readFileSync(file, 'utf8').replaceAll(
		/\/\*[\s\S]*?\*\/|import type [\s\S]*?from '[^']+'/gu,
		'',
	)

	for (const [, specifier] of source.matchAll(
		/(?:from |import\()'([^']+)'/gu,
	)) {
		if (reached.has(specifier)) {
			continue
		}

		reached.add(specifier)

		if (specifier.startsWith('@/')) {
			reachedBy(
				path.resolve(
					import.meta.dirname,
					specifier.slice(2).replace(/\.js$/u, '.ts'),
				),
				reached,
			)
		}
	}

	return reached
}

describe('the runner entry', () => {
	it('runs an operation once per key, with no Nest module', async () => {
		const service = new IdempotencyService(
			await createIdempotencyStore({
				adapter: 'memory',
			}),
			{
				prefix: 'workers',
				timeToLiveSeconds: 60,
			},
		)
		let runs = 0
		const deliver = () =>
			service.run(
				'invoice-1',
				async () => {
					runs += 1
				},
				{
					mode: 'skip',
				},
			)

		await deliver()
		await deliver()

		expect(runs).toBe(1)
	})

	it('never reaches the module or the Redis client', () => {
		const runner = reachedBy(path.resolve(import.meta.dirname, 'runner.ts'))
		const root = reachedBy(path.resolve(import.meta.dirname, 'index.ts'))

		expect(runner).toContain('@aws-sdk/client-dynamodb')
		expect(
			[
				...runner,
			].filter((specifier) => /ioredis|\.module/u.test(specifier)),
		).toEqual([])
		// the walk does see it from the root
		expect(root).toContain('ioredis')
	})
})
