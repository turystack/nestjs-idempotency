import { Test } from '@nestjs/testing'
import { expect, it } from 'vitest'

import { describeIdempotencyBehavior } from '@/idempotency.behavior.fixture.js'
import { IdempotencyModule } from '@/idempotency.module.js'
import { dynamoDbStorage } from '@/storage.fixture.js'

describeIdempotencyBehavior(dynamoDbStorage())

it('does not start without its table, and says how to create it', async () => {
	const { client } = dynamoDbStorage()

	await expect(
		Test.createTestingModule({
			imports: [
				IdempotencyModule.register({
					dynamodb: {
						client,
						tablePrefix: 'nowhere-',
					},
				}),
			],
		}).compile(),
	).rejects.toThrow(
		/"nowhere-idempotent-requests" does not exist[\s\S]*create-table --table-name nowhere-idempotent-requests/,
	)
	client.destroy()
})
