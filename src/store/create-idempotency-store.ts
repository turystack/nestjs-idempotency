import type {
	IdempotencyDynamoDbOptions,
	IdempotencyStore,
} from '@/idempotency.types.js'

import { connectDynamoDb } from '@/store/dynamodb.client.js'
import { DynamoDbIdempotencyStore } from '@/store/dynamodb.store.js'
import { MemoryIdempotencyStore } from '@/store/memory.store.js'

/** What {@link createIdempotencyStore} builds. */
export type CreateIdempotencyStoreOptions =
	| {
			adapter: 'memory'
	  }
	| {
			adapter: 'dynamodb'
			dynamodb: IdempotencyDynamoDbOptions
	  }

/**
 * Builds a store outside Nest (a worker, a script, a test). The `'dynamodb'`
 * adapter imports `@aws-sdk/client-dynamodb` only here, so the package root
 * never requires the SDK; without `dynamodb.client` it creates a
 * `DynamoDBClient` from `region` and `endpoint`. Unlike the module, it does
 * not look for the table first: a function that starts for every message would
 * pay for it on each start.
 *
 * @example
 * ```ts
 * const store = await createIdempotencyStore({
 *   adapter: 'dynamodb',
 *   dynamodb: { tablePrefix: 'dev-acme-' },
 * })
 * ```
 */
export async function createIdempotencyStore(
	options: CreateIdempotencyStoreOptions,
): Promise<IdempotencyStore> {
	if (options.adapter === 'memory') {
		return new MemoryIdempotencyStore()
	}

	const { client, commands, tableName } = await connectDynamoDb(
		options.dynamodb,
	)

	return new DynamoDbIdempotencyStore({
		client,
		commands,
		tableName,
	})
}
