/** DI token for the resolved {@link IdempotencyModuleOptions}. */
export const IDEMPOTENCY_MODULE_OPTIONS = Symbol('IDEMPOTENCY_MODULE_OPTIONS')

/** How long a key is remembered, in seconds. */
export const DEFAULT_TIME_TO_LIVE_SECONDS = 86_400

/** How long a concurrent caller waits for the in-flight execution, in ms. */
export const DEFAULT_WAIT_TIMEOUT = 5_000

/**
 * How long the in-flight guard survives a crashed process, in ms.
 *
 * Unrelated to {@link DEFAULT_TIME_TO_LIVE_SECONDS}: a guard held for the whole idempotency
 * window would block every retry until it expired.
 */
export const DEFAULT_LOCK_TIME_TO_LIVE_MILLISECONDS = 30_000

/** DI token for the {@link IdempotencyStore} the module resolved from its adapter. */
export const IDEMPOTENCY_STORE = Symbol('IDEMPOTENCY_STORE')

/** DI token for the open {@link IdempotencyStorage}: the store and its connection. */
export const IDEMPOTENCY_STORAGE = Symbol('IDEMPOTENCY_STORAGE')

/** Prefix of every idempotency key on Redis, which has no tables. */
export const IDEMPOTENCY_REDIS_PREFIX = 'idempotency:'

/** Storage used when {@link IdempotencyModuleOptions.adapter} is omitted. */
export const DEFAULT_ADAPTER = 'dynamodb'

/** Partition key (type `S`, the only key) of the DynamoDB idempotency table. */
export const IDEMPOTENCY_TABLE_KEY = 'pk'

/**
 * Time-to-live attribute of the DynamoDB idempotency table: a Number, epoch
 * **seconds**. Enable TTL on the table with this attribute name.
 */
export const IDEMPOTENCY_TTL_ATTRIBUTE = 'expires_at'

/**
 * Largest serialized result, in bytes, the DynamoDB store keeps. A bigger one
 * is not stored (`result_omitted`), so the item stays under DynamoDB's 400 KB
 * item limit.
 */
export const IDEMPOTENCY_MAX_RESULT_BYTES = 350_000
