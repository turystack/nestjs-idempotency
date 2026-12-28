import { randomUUID } from 'node:crypto'

import {
	CreateTableCommand,
	DeleteTableCommand,
	DynamoDBClient,
	UpdateTimeToLiveCommand,
} from '@aws-sdk/client-dynamodb'

import type { IdempotencyModuleOptions } from '@/idempotency.types.js'
import { IDEMPOTENCY_TABLE, idempotencyTableName } from '@/table.js'

/** A real storage for the end-to-end suite: the same cases run on each one. */
export type TestStorage = {
	name: string
	options: IdempotencyModuleOptions
	start(): Promise<void>
	stop(): Promise<void>
}

export const wait = (milliseconds: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, milliseconds))

const REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://localhost:6382'
const DYNAMODB_ENDPOINT =
	process.env.TEST_DYNAMODB_ENDPOINT ?? 'http://localhost:8001'

export const redisStorage: TestStorage = {
	name: 'redis',
	options: {
		adapter: 'redis',
		redis: {
			url: REDIS_URL,
		},
	},
	start: async () => undefined,
	stop: async () => undefined,
}

/**
 * The table of the library, created from its own definition on a DynamoDB
XX */
export function dynamoDbStorage(): TestStorage & {
	client: DynamoDBClient
	tableName: string
} {
	const isLocal = [
		'127.0.0.1',
		'localhost',
	].includes(new URL(DYNAMODB_ENDPOINT).hostname)

	if (!isLocal) {
		throw new Error(
			`TEST_DYNAMODB_ENDPOINT must be local, got ${DYNAMODB_ENDPOINT}`,
		)
	}

	const tablePrefix = `e2e-${randomUUID().slice(0, 8)}-`
	const tableName = idempotencyTableName(tablePrefix)
	const client = new DynamoDBClient({
		credentials: {
			accessKeyId: 'test',
			secretAccessKey: 'test',
		},
		endpoint: DYNAMODB_ENDPOINT,
		region: 'us-east-1',
	})

	return {
		client,
		name: 'dynamodb',
		options: {
			dynamodb: {
				client,
				tablePrefix,
			},
		},
		start: async () => {
			await client.send(
				new CreateTableCommand({
					AttributeDefinitions: [
						{
							AttributeName: IDEMPOTENCY_TABLE.partitionKey,
							AttributeType: 'S',
						},
					],
					BillingMode: IDEMPOTENCY_TABLE.billingMode,
					KeySchema: [
						{
							AttributeName: IDEMPOTENCY_TABLE.partitionKey,
							KeyType: 'HASH',
						},
					],
					TableName: tableName,
				}),
			)
			await client.send(
				new UpdateTimeToLiveCommand({
					TableName: tableName,
					TimeToLiveSpecification: {
						AttributeName: IDEMPOTENCY_TABLE.ttlAttribute,
						Enabled: true,
					},
				}),
			)
		},
		stop: async () => {
			await client.send(
				new DeleteTableCommand({
					TableName: tableName,
				}),
			)
			client.destroy()
		},
		tableName,
	}
}
