import * as sdk from '@aws-sdk/client-dynamodb'
import { describe, expect, it, vi } from 'vitest'

import type {
	IdempotencyClaim,
	IdempotencyClaimInput,
} from '@/idempotency.types.js'

import {
	DynamoDbIdempotencyStore,
	idempotencyPartitionKey,
} from '@/store/dynamodb.store.js'

const NOW = 1_700_000_000_123
const NOW_SECONDS = 1_700_000_000
const TABLE = 'local-acme-idempotency-table'

type SentCommand = {
	input: Record<string, unknown>
}

function createClock(start = NOW) {
	const clock = {
		now: () => clock.time,
		sleep: vi.fn(async (milliseconds: number) => {
			clock.time += milliseconds
		}),
		time: start,
	}

	return clock
}

function createStore(clock = createClock()) {
	const send = vi.fn(async (_command: unknown): Promise<unknown> => ({}))
	const store = new DynamoDbIdempotencyStore({
		client: {
			send,
		},
		commands: sdk,
		tableName: TABLE,
		...clock,
	})

	return {
		clock,
		send,
		sent: (index: number) => send.mock.calls[index]?.[0] as SentCommand,
		store,
	}
}

function inputOf(
	overrides: Partial<IdempotencyClaimInput> = {},
): IdempotencyClaimInput {
	return {
		fingerprint: 'fp-1',
		key: 'idempotency:pay-1',
		leaseMilliseconds: 30_000,
		timeToLiveSeconds: 3_600,
		waitTimeoutMilliseconds: 0,
		...overrides,
	}
}

function conditionFailed(item?: Record<string, sdk.AttributeValue>) {
	return new sdk.ConditionalCheckFailedException({
		$metadata: {},
		message: 'The conditional request failed',
		...(item && {
			Item: item,
		}),
	})
}

function inFlightItem(leaseUntil = NOW + 10_000) {
	return {
		expires_at: {
			N: String(NOW_SECONDS + 3_600),
		},
		fingerprint: {
			S: 'fp-1',
		},
		lease_until: {
			N: String(leaseUntil),
		},
		pk: {
			S: 'idempotency:pay-1',
		},
		status: {
			S: 'in_flight',
		},
		token: {
			S: 'other-token',
		},
	}
}

function doneItem(extra: Record<string, sdk.AttributeValue> = {}) {
	return {
		expires_at: {
			N: String(NOW_SECONDS + 3_600),
		},
		fingerprint: {
			S: 'fp-1',
		},
		pk: {
			S: 'idempotency:pay-1',
		},
		status: {
			S: 'done',
		},
		...extra,
	}
}

function claimed(claim: IdempotencyClaim) {
	if (claim.status !== 'claimed') {
		throw new Error(`expected claimed, got ${claim.status}`)
	}

	return claim
}

describe('DynamoDbIdempotencyStore.claim', () => {
	it('writes the in-flight item under the absent / expired / lease-over condition', async () => {
		const { sent, store } = createStore()

		const claim = await store.claim(inputOf())

		expect(claim.status).toBe('claimed')
		const command = sent(0)
		expect(command).toBeInstanceOf(sdk.PutItemCommand)
		expect(command.input).toEqual({
			ConditionExpression:
				'attribute_not_exists(pk) OR expires_at < :nowSeconds OR (#status = :inFlight AND lease_until < :nowMs)',
			ExpressionAttributeNames: {
				'#status': 'status',
			},
			ExpressionAttributeValues: {
				':inFlight': {
					S: 'in_flight',
				},
				':nowMs': {
					N: String(NOW),
				},
				':nowSeconds': {
					N: String(NOW_SECONDS),
				},
			},
			Item: {
				expires_at: {
					N: String(NOW_SECONDS + 3_600),
				},
				fingerprint: {
					S: 'fp-1',
				},
				lease_until: {
					N: String(NOW + 30_000),
				},
				pk: {
					S: 'idempotency:pay-1',
				},
				status: {
					S: 'in_flight',
				},
				token: {
					S: expect.stringMatching(/^[0-9a-f-]{36}$/),
				},
			},
			ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
			TableName: TABLE,
		})
	})

	it('never lets the time to live end before the lease', async () => {
		const { sent, store } = createStore()

		await store.claim(
			inputOf({
				leaseMilliseconds: 30_000,
				timeToLiveSeconds: 1,
			}),
		)

		const item = sent(0).input.Item as Record<string, sdk.AttributeValue>
		expect(item.expires_at).toEqual({
			N: String(Math.ceil((NOW + 30_000) / 1_000) + 1),
		})
	})

	it('answers the completed record from ALL_OLD without reading again', async () => {
		const { send, store } = createStore()
		send.mockRejectedValueOnce(
			conditionFailed(
				doneItem({
					result: {
						S: '{"id":"charge-1"}',
					},
				}),
			),
		)

		await expect(store.claim(inputOf())).resolves.toEqual({
			record: {
				fingerprint: 'fp-1',
				result: {
					id: 'charge-1',
				},
			},
			status: 'done',
		})
		expect(send).toHaveBeenCalledTimes(1)
	})

	it('reads the item with a consistent GetItem when the error carries no Item', async () => {
		const { send, sent, store } = createStore()
		send.mockRejectedValueOnce(conditionFailed()).mockResolvedValueOnce({
			Item: doneItem(),
		})

		await expect(store.claim(inputOf())).resolves.toEqual({
			record: {
				fingerprint: 'fp-1',
			},
			status: 'done',
		})
		expect(sent(1)).toBeInstanceOf(sdk.GetItemCommand)
		expect(sent(1).input).toEqual({
			ConsistentRead: true,
			Key: {
				pk: {
					S: 'idempotency:pay-1',
				},
			},
			TableName: TABLE,
		})
	})

	it('takes the claim it already wrote when the answer of the write was lost', async () => {
		for (const isItemOmitted of [
			false,
			true,
		]) {
			const { send, store } = createStore()
			send.mockImplementation(async (command) => {
				const { input } = command as SentCommand

				if (command instanceof sdk.PutItemCommand) {
					written ??= input.Item as Record<string, sdk.AttributeValue>
					throw conditionFailed(isItemOmitted ? undefined : written)
				}

				return {
					Item: written,
				}
			})
			let written: Record<string, sdk.AttributeValue> | undefined

			expect((await store.claim(inputOf())).status).toBe('claimed')
		}
	})

	it('marks a record whose result was omitted', async () => {
		const { send, store } = createStore()
		send.mockRejectedValueOnce(
			conditionFailed(
				doneItem({
					result_omitted: {
						BOOL: true,
					},
				}),
			),
		)

		await expect(store.claim(inputOf())).resolves.toEqual({
			record: {
				fingerprint: 'fp-1',
				resultOmitted: true,
			},
			status: 'done',
		})
	})

	it('puts again when the blocking item vanished before the read', async () => {
		const { send, sent, store } = createStore()
		send
			.mockRejectedValueOnce(conditionFailed())
			.mockResolvedValueOnce({})
			.mockResolvedValueOnce({})

		expect((await store.claim(inputOf())).status).toBe('claimed')
		expect(sent(2)).toBeInstanceOf(sdk.PutItemCommand)
	})

	it('treats an item past expires_at as absent, since TTL deletes late', async () => {
		const { send, store } = createStore()
		send.mockRejectedValueOnce(
			conditionFailed(
				doneItem({
					expires_at: {
						N: String(NOW_SECONDS - 1),
					},
				}),
			),
		)

		expect((await store.claim(inputOf())).status).toBe('claimed')
		expect(send).toHaveBeenCalledTimes(2)
	})

	it('retakes an in-flight item whose lease ran out', async () => {
		const { send, store } = createStore()
		send.mockRejectedValueOnce(conditionFailed(inFlightItem(NOW - 1)))

		expect((await store.claim(inputOf())).status).toBe('claimed')
		expect(send).toHaveBeenCalledTimes(2)
	})

	it('answers in_flight at once for a live claim with a zero wait', async () => {
		const { clock, send, store } = createStore()
		send.mockRejectedValueOnce(conditionFailed(inFlightItem()))

		await expect(store.claim(inputOf())).resolves.toEqual({
			status: 'in_flight',
		})
		expect(clock.sleep).not.toHaveBeenCalled()
	})

	it('polls a live claim with consistent reads at most every 250 ms until the wait is over', async () => {
		const { clock, send, sent, store } = createStore()
		send
			.mockRejectedValueOnce(conditionFailed(inFlightItem(NOW + 60_000)))
			.mockResolvedValue({
				Item: inFlightItem(NOW + 60_000),
			})

		await expect(
			store.claim(
				inputOf({
					waitTimeoutMilliseconds: 600,
				}),
			),
		).resolves.toEqual({
			status: 'in_flight',
		})
		expect(clock.sleep.mock.calls).toEqual([
			[
				250,
			],
			[
				250,
			],
			[
				100,
			],
		])
		expect(send).toHaveBeenCalledTimes(4)
		for (const index of [
			1,
			2,
			3,
		]) {
			expect(sent(index)).toBeInstanceOf(sdk.GetItemCommand)
			expect(sent(index).input).toMatchObject({
				ConsistentRead: true,
			})
		}
	})

	it('writes again once a poll finds the claim gone', async () => {
		const { send, sent, store } = createStore()
		send
			.mockRejectedValueOnce(conditionFailed(inFlightItem()))
			.mockResolvedValueOnce({})
			.mockResolvedValueOnce({})

		await expect(
			store.claim(
				inputOf({
					waitTimeoutMilliseconds: 5_000,
				}),
			),
		).resolves.toMatchObject({
			status: 'claimed',
		})
		expect(sent(1)).toBeInstanceOf(sdk.GetItemCommand)
		expect(sent(2)).toBeInstanceOf(sdk.PutItemCommand)
	})

	it('writes again once a poll finds the lease over', async () => {
		const { clock, send, sent, store } = createStore()
		send
			.mockRejectedValueOnce(conditionFailed(inFlightItem(NOW + 100)))
			.mockResolvedValueOnce({
				Item: inFlightItem(NOW + 100),
			})
			.mockResolvedValueOnce({})

		await expect(
			store.claim(
				inputOf({
					waitTimeoutMilliseconds: 5_000,
				}),
			),
		).resolves.toMatchObject({
			status: 'claimed',
		})
		expect(clock.sleep).toHaveBeenCalledWith(250)
		expect(sent(2)).toBeInstanceOf(sdk.PutItemCommand)
	})

	it('keeps a lease ending exactly now and an item expiring this second as live', async () => {
		const { send, store } = createStore()
		send.mockRejectedValueOnce(
			conditionFailed({
				...inFlightItem(NOW),
				expires_at: {
					N: String(NOW_SECONDS),
				},
			}),
		)

		await expect(store.claim(inputOf())).resolves.toEqual({
			status: 'in_flight',
		})
		expect(send).toHaveBeenCalledTimes(1)
	})

	it('answers the record when the holder completes during the wait', async () => {
		const { send, store } = createStore()
		send
			.mockRejectedValueOnce(conditionFailed(inFlightItem()))
			.mockResolvedValueOnce({
				Item: doneItem(),
			})

		await expect(
			store.claim(
				inputOf({
					waitTimeoutMilliseconds: 5_000,
				}),
			),
		).resolves.toMatchObject({
			status: 'done',
		})
	})

	it('fails closed when the condition keeps failing on an absent item', async () => {
		const { send, store } = createStore()
		send.mockImplementation(async (command) => {
			if (command instanceof sdk.PutItemCommand) {
				throw conditionFailed()
			}

			return {}
		})

		await expect(store.claim(inputOf())).rejects.toThrow(
			'the claim condition kept failing',
		)
		expect(send).toHaveBeenCalledTimes(12)
	})

	it('propagates any other error of the put', async () => {
		const { send, store } = createStore()
		send.mockRejectedValueOnce(new Error('ProvisionedThroughputExceeded'))

		await expect(store.claim(inputOf())).rejects.toThrow(
			'ProvisionedThroughputExceeded',
		)
	})

	it('propagates an error of the fallback read', async () => {
		const { send, store } = createStore()
		send
			.mockRejectedValueOnce(conditionFailed())
			.mockRejectedValueOnce(new Error('ResourceNotFoundException'))

		await expect(store.claim(inputOf())).rejects.toThrow(
			'ResourceNotFoundException',
		)
	})

	it('names the SDK package when it cannot be imported, and tries again on the next claim', async () => {
		vi.resetModules()
		vi.doMock('@aws-sdk/client-dynamodb', () => {
			throw new Error('Cannot find package')
		})
		const { DynamoDbIdempotencyStore: Store } = await import(
			'@/store/dynamodb.store.js'
		)
		const send = vi.fn(async (_command: unknown) => ({}))
		const store = new Store({
			client: {
				send,
			},
			tableName: TABLE,
		})

		await expect(store.claim(inputOf())).rejects.toThrow(
			'requires @aws-sdk/client-dynamodb to be installed',
		)
		vi.doUnmock('@aws-sdk/client-dynamodb')
		vi.resetModules()
		await expect(store.claim(inputOf())).resolves.toMatchObject({
			status: 'claimed',
		})
	})

	it('imports the SDK command classes when none are given', async () => {
		const send = vi.fn(async (_command: unknown) => ({}))
		const store = new DynamoDbIdempotencyStore({
			client: {
				send,
			},
			tableName: TABLE,
		})

		await store.claim(inputOf())
		await store.claim(inputOf())

		expect(send.mock.calls[0]?.[0]).toBeInstanceOf(sdk.PutItemCommand)
		expect(send).toHaveBeenCalledTimes(2)
	})
})

describe('DynamoDbIdempotencyStore claim handle', () => {
	it('completes with an unconditional put of the done item, dropping token and lease', async () => {
		const { clock, sent, store } = createStore()
		const claim = claimed(await store.claim(inputOf()))
		clock.time += 2_000

		await claim.complete({
			fingerprint: 'fp-1',
			result: {
				id: 'charge-1',
			},
		})

		expect(sent(1)).toBeInstanceOf(sdk.PutItemCommand)
		expect(sent(1).input).toEqual({
			Item: {
				expires_at: {
					N: String(NOW_SECONDS + 2 + 3_600),
				},
				fingerprint: {
					S: 'fp-1',
				},
				pk: {
					S: 'idempotency:pay-1',
				},
				result: {
					S: '{"id":"charge-1"}',
				},
				status: {
					S: 'done',
				},
			},
			TableName: TABLE,
		})
	})

	it('stores no result attribute when there is no result', async () => {
		const { sent, store } = createStore()
		const claim = claimed(await store.claim(inputOf()))

		await claim.complete({
			fingerprint: 'fp-1',
		})

		expect(sent(1).input.Item).not.toHaveProperty('result')
		expect(sent(1).input.Item).not.toHaveProperty('result_omitted')
	})

	it('omits a result over 350 000 bytes and marks it', async () => {
		const { sent, store } = createStore()
		const claim = claimed(await store.claim(inputOf()))

		await claim.complete({
			fingerprint: 'fp-1',
			result: 'x'.repeat(350_000),
		})

		expect(sent(1).input.Item).not.toHaveProperty('result')
		expect(sent(1).input.Item).toMatchObject({
			result_omitted: {
				BOOL: true,
			},
		})
	})

	it('omits a result of 350 001 bytes', async () => {
		const { sent, store } = createStore()
		const claim = claimed(await store.claim(inputOf()))

		await claim.complete({
			fingerprint: 'fp-1',
			result: 'x'.repeat(349_999),
		})

		expect(sent(1).input.Item).not.toHaveProperty('result')
	})

	it('omits a result JSON cannot serialize instead of failing the completion', async () => {
		const { sent, store } = createStore()
		const claim = claimed(await store.claim(inputOf()))

		await claim.complete({
			fingerprint: 'fp-1',
			result: {
				amount: 10n,
			},
		})

		expect(sent(1).input.Item).toMatchObject({
			result_omitted: {
				BOOL: true,
			},
		})
	})

	it('keeps a result of exactly 350 000 bytes', async () => {
		const { sent, store } = createStore()
		const claim = claimed(await store.claim(inputOf()))

		await claim.complete({
			fingerprint: 'fp-1',
			result: 'x'.repeat(349_998),
		})

		expect(sent(1).input.Item).toHaveProperty('result')
	})

	it('keeps the omitted mark of a record that already lost its result', async () => {
		const { sent, store } = createStore()
		const claim = claimed(await store.claim(inputOf()))

		await claim.complete({
			fingerprint: 'fp-1',
			resultOmitted: true,
		})

		expect(sent(1).input.Item).toMatchObject({
			result_omitted: {
				BOOL: true,
			},
		})
	})

	it('releases with a delete conditioned on its own token', async () => {
		const { sent, store } = createStore()
		const claim = claimed(await store.claim(inputOf()))
		const token = (
			sent(0).input.Item as Record<
				string,
				{
					S: string
				}
			>
		).token?.S

		await claim.release()

		expect(sent(1)).toBeInstanceOf(sdk.DeleteItemCommand)
		expect(sent(1).input).toEqual({
			ConditionExpression: '#token = :token',
			ExpressionAttributeNames: {
				'#token': 'token',
			},
			ExpressionAttributeValues: {
				':token': {
					S: token,
				},
			},
			Key: {
				pk: {
					S: 'idempotency:pay-1',
				},
			},
			TableName: TABLE,
		})
	})

	it('ignores a release whose claim was already retaken', async () => {
		const { send, store } = createStore()
		const claim = claimed(await store.claim(inputOf()))
		send.mockRejectedValueOnce(conditionFailed())

		await expect(claim.release()).resolves.toBeUndefined()
	})

	it('propagates any other error of the release', async () => {
		const { send, store } = createStore()
		const claim = claimed(await store.claim(inputOf()))
		send.mockRejectedValueOnce(new Error('InternalServerError'))

		await expect(claim.release()).rejects.toThrow('InternalServerError')
	})
})

describe('idempotencyPartitionKey', () => {
	it('keeps a key within 1024 bytes', () => {
		const key = `idempotency:${'a'.repeat(1_012)}`

		expect(idempotencyPartitionKey(key)).toBe(key)
	})

	it('digests a longer key, keeping what comes before the first colon', () => {
		const key = `idempotency:${'a'.repeat(1_013)}`

		expect(idempotencyPartitionKey(key)).toMatch(
			/^idempotency:sha256:[0-9a-f]{64}$/,
		)
		expect(idempotencyPartitionKey(key)).toBe(idempotencyPartitionKey(key))
		expect(idempotencyPartitionKey(`${key}b`)).not.toBe(
			idempotencyPartitionKey(key),
		)
	})

	it('counts bytes, not characters', () => {
		const key = `idempotency:${'é'.repeat(600)}`

		expect(idempotencyPartitionKey(key)).toMatch(/^idempotency:sha256:/)
	})

	it('is the digest alone without a colon or with a head over 512 bytes', () => {
		expect(idempotencyPartitionKey('a'.repeat(1_025))).toMatch(
			/^sha256:[0-9a-f]{64}$/,
		)
		expect(
			idempotencyPartitionKey(`${'a'.repeat(513)}:${'b'.repeat(600)}`),
		).toMatch(/^sha256:[0-9a-f]{64}$/)
	})

	it('is the stored pk of a long key', async () => {
		const { sent, store } = createStore()
		const key = `idempotency:${'a'.repeat(2_000)}`

		await store.claim(
			inputOf({
				key,
			}),
		)

		expect(sent(0).input.Item).toMatchObject({
			pk: {
				S: idempotencyPartitionKey(key),
			},
		})
	})
})
