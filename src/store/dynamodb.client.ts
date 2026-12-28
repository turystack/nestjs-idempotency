import type { IdempotencyDynamoDbOptions } from '@/idempotency.types.js'
import { idempotencyTableName } from '@/table.js'

import type { DynamoDbIdempotencyCommands } from '@/store/dynamodb.store.js'

export type IdempotencyDynamoDbClient = NonNullable<
	IdempotencyDynamoDbOptions['client']
>

/**
 * The client and the table of the `'dynamodb'` adapter. The SDK is imported
 * only here, so the package root never requires it; `close` ends a client
 * created here and leaves alone the one the options brought.
 */
export async function connectDynamoDb(
	options: IdempotencyDynamoDbOptions | undefined,
): Promise<{
	client: IdempotencyDynamoDbClient
	close: () => void
	commands: DynamoDbIdempotencyCommands
	tableName: string
}> {
	const tableName =
		options?.tableName ||
		(options?.tablePrefix && idempotencyTableName(options.tablePrefix))

	if (!options || !tableName) {
		throw new Error(
			`[IdempotencyModule] the "dynamodb" adapter, the default since 2.0, needs a table of its own: pass dynamodb: { tablePrefix } with what the names of the environment start with ("dev-acme-" for "${idempotencyTableName('dev-acme-')}"), or use Redis with adapter: "redis" and redis: { url }, or adapter: "memory" in tests — see "Migrating from 1.x" in the README of @turystack/nestjs-idempotency`,
		)
	}

	const commands = await import('@aws-sdk/client-dynamodb').catch(
		(error: unknown) => {
			throw new Error(
				'[IdempotencyModule] the "dynamodb" adapter needs @aws-sdk/client-dynamodb: pnpm add @aws-sdk/client-dynamodb',
				{
					cause: error,
				},
			)
		},
	)
	const { endpoint, region } = options
	const own = options.client
		? undefined
		: new commands.DynamoDBClient({
				...(endpoint && {
					endpoint,
				}),
				...(region && {
					region,
				}),
			})

	return {
		client: (options.client ?? own) as IdempotencyDynamoDbClient,
		close: () => own?.destroy(),
		commands,
		tableName,
	}
}
