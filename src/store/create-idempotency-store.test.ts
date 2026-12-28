import * as sdk from '@aws-sdk/client-dynamodb'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createIdempotencyStore } from '@/store/create-idempotency-store.js'
import { DynamoDbIdempotencyStore } from '@/store/dynamodb.store.js'
import { MemoryIdempotencyStore } from '@/store/memory.store.js'

const input = {
	fingerprint: 'fp-1',
	key: 'idempotency:pay-1',
	leaseMilliseconds: 30_000,
	timeToLiveSeconds: 3_600,
	waitTimeoutMilliseconds: 0,
}

describe('createIdempotencyStore', () => {
	afterEach(() => {
		vi.doUnmock('@aws-sdk/client-dynamodb')
		vi.resetModules()
	})

	it('builds the memory store', async () => {
		await expect(
			createIdempotencyStore({
				adapter: 'memory',
			}),
		).resolves.toBeInstanceOf(MemoryIdempotencyStore)
	})

	it('builds the DynamoDB store over the given client with the SDK commands', async () => {
		const send = vi.fn(async (_command: unknown) => ({}))

		const store = await createIdempotencyStore({
			adapter: 'dynamodb',
			dynamodb: {
				client: {
					send,
				},
				tableName: 'local-acme-idempotency-table',
			},
		})
		await store.claim(input)

		// Straight to the claim: outside Nest nothing looks for the table first.
		expect(send).toHaveBeenCalledTimes(1)
		expect(store).toBeInstanceOf(DynamoDbIdempotencyStore)
		expect(send.mock.calls[0]?.[0]).toBeInstanceOf(sdk.PutItemCommand)
		expect(send.mock.calls[0]?.[0]).toMatchObject({
			input: {
				TableName: 'local-acme-idempotency-table',
			},
		})
	})

	it('creates a DynamoDBClient from region and endpoint when no client is given', async () => {
		const store = await createIdempotencyStore({
			adapter: 'dynamodb',
			dynamodb: {
				endpoint: 'http://127.0.0.1:38921',
				region: 'us-east-1',
				tableName: 'local-acme-idempotency-table',
			},
		})
		const client = (
			store as unknown as {
				client: sdk.DynamoDBClient
			}
		).client

		expect(client).toBeInstanceOf(sdk.DynamoDBClient)
		await expect(client.config.region()).resolves.toBe('us-east-1')
		const endpoint = await client.config.endpoint?.()
		expect(endpoint?.hostname).toBe('127.0.0.1')
		expect(endpoint?.port).toBe(38_921)
		client.destroy()
	})

	it('takes the prefix of the environment in place of the name', async () => {
		const send = vi.fn(async (_command: unknown) => ({}))
		const store = await createIdempotencyStore({
			adapter: 'dynamodb',
			dynamodb: {
				client: {
					send,
				},
				tablePrefix: 'dev-acme-',
			},
		})
		await store.claim(input)

		expect(send.mock.calls[0]?.[0]).toMatchObject({
			input: {
				TableName: 'dev-acme-idempotent-requests',
			},
		})
	})

	it('requires a table name', async () => {
		await expect(
			createIdempotencyStore({
				adapter: 'dynamodb',
				dynamodb: {
					tableName: '',
				},
			}),
		).rejects.toThrow('needs a table of its own')
	})

	it('names the SDK package when it is not installed', async () => {
		vi.doMock('@aws-sdk/client-dynamodb', () => {
			throw new Error('Cannot find package')
		})
		const { createIdempotencyStore: create } = await import(
			'@/store/create-idempotency-store.js'
		)

		await expect(
			create({
				adapter: 'dynamodb',
				dynamodb: {
					tableName: 'table',
				},
			}),
		).rejects.toThrow('pnpm add @aws-sdk/client-dynamodb')
	})
})
