import {
	IDEMPOTENCY_TABLE_KEY,
	IDEMPOTENCY_TTL_ATTRIBUTE,
} from '@/idempotency.constants.js'

/**
 * The DynamoDB table of the idempotency keys, for whoever creates it: the
 * infrastructure of the project and the local environment. It is this
 * library's alone: `@turystack/nestjs-events` creates another one, for the
 * messages its consumers already ran.
 *
 * `partitionKey` is the only key, a String. `ttlAttribute` is a Number, epoch
 * seconds. This entry (`@turystack/nestjs-idempotency/table`) loads neither
 * Nest nor the AWS SDK.
 */
export const IDEMPOTENCY_TABLE = {
	billingMode: 'PAY_PER_REQUEST',
	name: 'idempotent-requests',
	partitionKey: IDEMPOTENCY_TABLE_KEY,
	ttlAttribute: IDEMPOTENCY_TTL_ATTRIBUTE,
} as const

/**
 * The table of an environment: `idempotencyTableName('dev-acme-')` is
 * `dev-acme-idempotent-requests`.
 */
export const idempotencyTableName = (tablePrefix: string): string =>
	`${tablePrefix}${IDEMPOTENCY_TABLE.name}`
