/**
 * Idempotency without its Nest module: the service and the `dynamodb` and
 * `memory` stores. What a Lambda imports to run a delivery once — the package
 * root also carries `IdempotencyModule`, and with it, in a bundle, the Redis
 * client.
 */
export { IdempotencyService } from '@/idempotency.service.js'

export { createIdempotencyStore } from '@/store/create-idempotency-store.js'
