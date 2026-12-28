import { DEFAULT_ADAPTER } from '@/idempotency.constants.js'
import type {
	IdempotencyModuleOptions,
	IdempotencyStore,
} from '@/idempotency.types.js'
import { IDEMPOTENCY_TABLE } from '@/table.js'

import {
	connectDynamoDb,
	type IdempotencyDynamoDbClient,
} from '@/store/dynamodb.client.js'
import { DynamoDbIdempotencyStore } from '@/store/dynamodb.store.js'
import { MemoryIdempotencyStore } from '@/store/memory.store.js'
import { RedisIdempotencyStore } from '@/store/redis.store.js'

/** A store and the connection the library opened for it. */
export type IdempotencyStorage = {
	store: IdempotencyStore
	/** Closes what was opened here; a client the options brought is left alone. */
	close(): Promise<void>
}

const MIGRATING =
	'see "Migrating from 1.x" in the README of @turystack/nestjs-idempotency'

/**
 * Opens the storage the options ask for, or says why the application cannot
 * start. The adapter is read from what arrives at runtime, because a config
 * factory can hand over a value the types never saw.
 */
export async function openIdempotencyStorage(
	options: IdempotencyModuleOptions,
): Promise<IdempotencyStorage> {
	const adapter: string | undefined = options.adapter

	if (adapter === undefined && options.redis && !options.dynamodb) {
		throw new Error(
			`[IdempotencyModule] got redis options and no adapter, and the default is "${DEFAULT_ADAPTER}": add adapter: "redis" to use Redis, or replace redis with dynamodb: { tablePrefix } — ${MIGRATING}`,
		)
	}

	switch (adapter ?? DEFAULT_ADAPTER) {
		case 'dynamodb':
			return openDynamoDb(options.dynamodb)
		case 'memory':
			return {
				close: async () => undefined,
				store: new MemoryIdempotencyStore(),
			}
		case 'redis':
			return openRedis(options.redis)
		case 'cache':
			throw new Error(
				`[IdempotencyModule] the "cache" adapter is gone in 2.0: the keys no longer live in CacheModule and LockModule. Use adapter: "redis" with redis: { url } to stay on Redis, or the default with dynamodb: { tablePrefix } — ${MIGRATING}`,
			)
		default:
			throw new Error(
				`[IdempotencyModule] unknown adapter "${adapter}"; use "dynamodb", "redis" or "memory"`,
			)
	}
}

async function openDynamoDb(
	options: IdempotencyModuleOptions['dynamodb'],
): Promise<IdempotencyStorage> {
	const { client, close, commands, tableName } = await connectDynamoDb(options)

	try {
		await assertTable(
			client,
			commands.GetItemCommand,
			tableName,
			options?.endpoint,
		)
	} catch (error) {
		close()

		throw error
	}

	return {
		close: async () => close(),
		store: new DynamoDbIdempotencyStore({
			client,
			commands,
			tableName,
		}),
	}
}

/**
 * Reads one key of the table, so an application whose table is missing or has
 * another key does not start. A read needs no permission the store does not
 * already have.
 */
async function assertTable(
	client: IdempotencyDynamoDbClient,
	GetItemCommand: new (input: never) => unknown,
	tableName: string,
	endpoint: string | undefined,
): Promise<void> {
	const { billingMode, partitionKey, ttlAttribute } = IDEMPOTENCY_TABLE

	try {
		await client.send(
			new GetItemCommand({
				Key: {
					[partitionKey]: {
						S: 'boot-check',
					},
				},
				TableName: tableName,
			} as never),
		)
	} catch (error) {
		const problem = {
			ResourceNotFoundException: 'does not exist, or is still being created',
			ValidationException: `does not fit (${(error as Error).message})`,
		}[(error as Error).name]

		if (!problem) {
			throw error
		}

		const command = (name: string, input: string) =>
			`  aws dynamodb ${name} --table-name ${tableName} ${input}${endpoint ? ` --endpoint-url ${endpoint}` : ''}`

		throw new Error(
			[
				`[IdempotencyModule] the DynamoDB table "${tableName}" ${problem}. The idempotency keys have a table of their own: declare it in the infrastructure of the project from IDEMPOTENCY_TABLE of @turystack/nestjs-idempotency/table, or create it with`,
				command(
					'create-table',
					`--billing-mode ${billingMode} --attribute-definitions AttributeName=${partitionKey},AttributeType=S --key-schema AttributeName=${partitionKey},KeyType=HASH`,
				),
				command(
					'update-time-to-live',
					`--time-to-live-specification Enabled=true,AttributeName=${ttlAttribute}`,
				),
			].join('\n'),
			{
				cause: error,
			},
		)
	}
}

async function openRedis(
	options: IdempotencyModuleOptions['redis'],
): Promise<IdempotencyStorage> {
	if (!options?.url) {
		throw new Error(
			'[IdempotencyModule] the "redis" adapter needs redis.url, e.g. redis://localhost:6379',
		)
	}

	// Chained on `import()` itself: a bundler then leaves the package of the
	// adapter not in use as a warning, never a failed build.
	const { Redis } = await import('ioredis').catch((error: unknown) => {
		throw new Error(
			'[IdempotencyModule] the "redis" adapter needs ioredis: pnpm add ioredis',
			{
				cause: error,
			},
		)
	})
	const client = new Redis(options.url)

	return {
		close: async () => {
			// `quit` waits for the answers still on their way; a connection that is
			// not up would keep it waiting instead.
			if (client.status === 'ready') {
				await client.quit()
			} else {
				client.disconnect()
			}
		},
		store: new RedisIdempotencyStore(client),
	}
}
