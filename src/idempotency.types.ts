/**
 * What a repeat of the same key returns.
 *
 * - `'replay'` — the first result is stored and returned again. An HTTP caller
 *   is waiting for a body, so it has to get the same one.
 * - `'skip'` — nothing is stored and the repeat resolves to `undefined`. A queue
 *   handler has no caller waiting; recording that the work happened is enough.
 */
export type IdempotencyMode = 'replay' | 'skip'

/** Resolves the idempotency key from the decorated method's arguments. */
export type IdempotencyKeyResolver<T extends unknown[] = unknown[]> =
	| string
	| ((methodArguments: T) => string | Promise<string>)

/** Options shared by {@link Idempotent} and {@link IdempotencyService.run}. */
export type IdempotencyOptions = {
	/**
	 * Behaviour on a repeat. Defaults to `'replay'`.
	 */
	mode?: IdempotencyMode
	/**
	 * How long the key is remembered, in **seconds**. Defaults to `86_400`
	 * (24h). Payments and webhooks usually want days, not minutes.
	 */
	timeToLiveSeconds?: number
	/**
	 * How long a concurrent caller waits for the in-flight execution, in
	 * milliseconds. Defaults to `5_000`. Exceeding it fails with
	 * `IdempotencyInFlightError` rather than running the operation a second
	 * time; `0` does not wait at all.
	 */
	waitTimeout?: number
	/**
	 * The lease of an in-flight claim, in milliseconds: how long it blocks
	 * every other caller of the key before a crashed attempt can be retaken.
	 * Defaults to `30_000`. It has to outlast one execution — an operation
	 * slower than its lease can be run a second time by a caller that retakes
	 * it.
	 *
	 * Deliberately unrelated to {@link IdempotencyOptions.timeToLiveSeconds}: the key is
	 * remembered for a day, but a guard held that long would block every retry
	 * until it expired. It only has to outlast one execution.
	 */
	lockTimeToLiveMilliseconds?: number
}

/**
 * Where records and in-flight claims live.
 *
 * - `'dynamodb'` — a DynamoDB table of its own, claims by conditional write.
 *   The default.
 * - `'redis'` — a Redis or Valkey server, claims by script.
 * - `'memory'` — this process only. For tests.
 */
export type IdempotencyAdapter = 'dynamodb' | 'memory' | 'redis'

/** The DynamoDB table behind the `'dynamodb'` adapter: `IDEMPOTENCY_TABLE`. */
export type IdempotencyDynamoDbOptions = (
	| {
			/**
			 * What the names of the environment start with, `<stage>-<project>-`:
			 * the table is `<prefix>idempotent-requests`.
			 */
			tablePrefix: string
			tableName?: never
	  }
	| {
			/** The whole name, for a table named another way. */
			tableName: string
			tablePrefix?: never
	  }
) & {
	/**
	 * A `DynamoDBClient` of `@aws-sdk/client-dynamodb`, closed by whoever
	 * created it. Created from `region` and `endpoint` when absent, and then
	 * the module closes it with the application.
	 */
	client?: {
		send(command: unknown): Promise<unknown>
	}
	/** Region of the created client. */
	region?: string
	/** Endpoint of the created client — a local emulator only. */
	endpoint?: string
}

/** The Redis server behind the `'redis'` adapter. */
export type IdempotencyRedisOptions = {
	/** Connection URL (e.g. `redis://localhost:6379`). */
	url: string
}

/** Options for {@link IdempotencyModule.register}. */
export type IdempotencyModuleOptions = {
	/** What every key starts with, for two apps on one storage. None by default. */
	prefix?: string
	/** Default time to live in seconds, overridable per operation. Defaults to `86_400`. */
	timeToLiveSeconds?: number
	/** Storage of records and claims. Defaults to `'dynamodb'`. */
	adapter?: IdempotencyAdapter
	/** Required when {@link IdempotencyModuleOptions.adapter} is `'dynamodb'` or omitted. */
	dynamodb?: IdempotencyDynamoDbOptions
	/** Required when {@link IdempotencyModuleOptions.adapter} is `'redis'`. */
	redis?: IdempotencyRedisOptions
}

/** What is stored for a completed operation. */
export type IdempotencyRecord = {
	/**
	 * Fingerprint of the arguments the key was first used with. A second call
	 * carrying the same key but different arguments is a bug, not a retry.
	 */
	fingerprint: string
	/** Result of the first execution, when the mode stores it. */
	result?: unknown
	/**
	 * The result existed but was too large to store. A replay of such a
	 * record fails with `IdempotencyResultUnavailableError` instead of
	 * answering `undefined` as if it were the result.
	 */
	resultOmitted?: boolean
}

/** What {@link IdempotencyStore.claim} needs to take a key. */
export type IdempotencyClaimInput = {
	/** The stored key, prefix included. */
	key: string
	/** Fingerprint of the payload the claim is taken with. */
	fingerprint: string
	/** How long the claim blocks other callers before it can be retaken. */
	leaseMilliseconds: number
	/** How long the completed record is remembered. */
	timeToLiveSeconds: number
	/** How long to wait for another caller's live claim; `0` does not wait. */
	waitTimeoutMilliseconds: number
}

/**
 * The outcome of a claim.
 *
 * - `done` — the key already completed; `record` is what it stored.
 * - `in_flight` — another caller holds a live claim and did not finish within
 *   the wait.
 * - `claimed` — this caller holds the key until it calls exactly one of
 *   `complete` (the effect happened) or `release` (it did not, retry allowed).
 */
export type IdempotencyClaim =
	| {
			status: 'done'
			record: IdempotencyRecord
	  }
	| {
			status: 'in_flight'
	  }
	| {
			status: 'claimed'
			complete(record: IdempotencyRecord): Promise<void>
			release(): Promise<void>
	  }

/** Storage port behind {@link IdempotencyService}: one atomic claim per key. */
export interface IdempotencyStore {
	claim(input: IdempotencyClaimInput): Promise<IdempotencyClaim>
}

/** Time source of a store, replaceable in tests. */
export type IdempotencyStoreClock = {
	/** Current time, epoch milliseconds. Defaults to `Date.now`. */
	now?: () => number
	/** Waits `milliseconds`. Defaults to a timer. */
	sleep?: (milliseconds: number) => Promise<void>
}
