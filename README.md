<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/nestjs-idempotency</h1>
  <p>Runs a repeated request or a redelivered event only once in NestJS.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/nestjs-idempotency"><img src="https://img.shields.io/npm/v/@turystack/nestjs-idempotency" alt="npm version" /></a>
    <a href="https://github.com/turystack/nestjs-idempotency/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/nestjs-idempotency/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/nestjs-idempotency/actions/workflows/tests.yml"><img src="https://github.com/turystack/nestjs-idempotency/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/nestjs-idempotency/actions/workflows/build.yml"><img src="https://github.com/turystack/nestjs-idempotency/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/nestjs-idempotency/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/nestjs-idempotency/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/nestjs-idempotency">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/nestjs-idempotency">npm</a> ·
    <a href="https://github.com/turystack/nestjs-idempotency/issues">Issues</a>
  </p>
</div>

## What it solves

Idempotency keys for repeatable requests and redeliverable events. Records and in-flight claims live in one of three adapters: `dynamodb` (the default, on a table of its own), `redis` or `memory`.

- **Replay instead of repeat:** the second call answers with the stored result.
- **Two calls at the same time:** the second waits for the first, or is refused with a 409.
- **Three adapters:** DynamoDB by default, Redis, and memory for tests.
- **An entry for Lambda:** `/runner` works with no Nest module.

## Installation

```bash
pnpm add @turystack/nestjs-idempotency
```

### Peer dependencies

The host application provides these:

```bash
pnpm add @nestjs/common @nestjs/core @turystack/exceptions @turystack/nestjs-config reflect-metadata
```

Plus the packages of the adapter it uses (optional peers, loaded only by that adapter):

```bash
# adapter 'dynamodb' (the default)
pnpm add @aws-sdk/client-dynamodb
# adapter 'redis'
pnpm add ioredis
```

## Example

```ts
import { Injectable, Module } from '@nestjs/common'
import {
  IdempotencyModule,
  IdempotencyService,
  Idempotent,
} from '@turystack/nestjs-idempotency'

@Injectable()
export class PaymentService {
  // @Idempotent reads the service from this field
  constructor(readonly idempotency: IdempotencyService) {}

  @Idempotent<[string, number]>(([key]) => `payment:${key}`)
  async pay(key: string, amount_cents: number) {
    return { amount_cents, status: 'paid' } // runs once per key
  }
}

@Module({
  imports: [
    IdempotencyModule.register({ dynamodb: { tablePrefix: 'dev-acme-' } }),
  ],
  providers: [PaymentService],
})
export class AppModule {}
```

## Adapters

```ts
IdempotencyModule.register((config) => ({
  dynamodb: { tablePrefix: config.get('DYNAMODB_TABLE_PREFIX') }, // dev-acme- → dev-acme-idempotent-requests
}))
IdempotencyModule.register((config) => ({
  adapter: 'redis',
  redis: { url: config.get('REDIS_URL') },
}))
IdempotencyModule.register({ adapter: 'memory' }) // this process only, for tests
```

`dynamodb` takes `tableName` in place of `tablePrefix` for a table named another way, and also `region`, `endpoint` (a local emulator) and a `client` of your own. On Redis, which has no tables, every key is under `idempotency:`.

A Lambda imports `@turystack/nestjs-idempotency/runner` instead: `IdempotencyService` and `createIdempotencyStore` (`dynamodb`, `memory`), with no Nest module and no Redis client in its bundle.

Every adapter implements `IdempotencyStore.claim`, provided under `IDEMPOTENCY_STORE`; `createIdempotencyStore` builds the `dynamodb` or `memory` one outside Nest. A claim answers `done` (the record), `in_flight` (another caller holds a live claim past the wait — `IdempotencyService` throws `IdempotencyInFlightError`, 409 `idempotency.in_flight`) or `claimed` (run, then `complete` or `release`). `waitTimeout: 0` does not wait. Every store keeps one entry per key, first the claim and then the record; keeps results as JSON (a `Date` replays as a string); and releases only its own claim. One behaviour suite runs on DynamoDB and on Redis.

## Table

The library has a table of its own, `<stage>-<project>-idempotent-requests`. No other library reads or writes it.

| Part | Value |
|---|---|
| Partition key | `pk` (S), no sort key |
| Billing | on-demand |
| TTL attribute | `expires_at` (N, epoch **seconds**) |
| Item | `pk` (the key as it is given, after `prefix` when there is one), `status` (`in_flight` / `done`), `token`, `lease_until` (N, epoch ms), `expires_at`, `fingerprint`, `result` (S, JSON) or `result_omitted` (BOOL) |

`turystack-database dynamodb` of `@turystack/nestjs-database` creates it in the project's migration, from `dynamodb.config.ts`. Whoever else creates it reads the definition from `@turystack/nestjs-idempotency/table`, an entry that loads neither Nest nor the AWS SDK:

```ts
import { IDEMPOTENCY_TABLE, idempotencyTableName } from '@turystack/nestjs-idempotency/table'

new aws.dynamodb.Table('RequestIdempotency', {
  attributes: [{ name: IDEMPOTENCY_TABLE.partitionKey, type: 'S' }],
  billingMode: IDEMPOTENCY_TABLE.billingMode,
  hashKey: IDEMPOTENCY_TABLE.partitionKey,
  name: idempotencyTableName(`${stage}-${project}-`),
  ttl: { attributeName: IDEMPOTENCY_TABLE.ttlAttribute, enabled: true },
})
```

At boot the module reads one key of the table. When the table is missing, the application does not start, and the error has the two `aws dynamodb` commands that create it. The role needs `GetItem`, `PutItem` and `DeleteItem`. `createIdempotencyStore` does not look for the table: a function that starts for every message would pay for it each time.

`@turystack/nestjs-events` creates another table, `<stage>-<project>-idempotency-table`, for the messages its consumers already ran, and reaches it through `createIdempotencyStore`. The two are never the same one: do not hand its name to `IdempotencyModule`.

A key over 1024 bytes is stored as `<text before the first ':'>:sha256:<hex>`. A result whose JSON exceeds 350 000 bytes is not stored: the record keeps `result_omitted`, and a replay throws `IdempotencyResultUnavailableError` (409 `idempotency.result_unavailable`) instead of answering `undefined`.

## TTL vs lease

- **Time to live** (`timeToLiveSeconds`, default one day) — how long a completed key is remembered. DynamoDB deletes expired items up to 48 h late, so an item past `expires_at` is treated as absent.
- **Lease** (`lockTimeToLiveMilliseconds`, default 30 s) — how long an in-flight claim blocks other callers before a crashed attempt can be retaken. An in-flight item never expires before its lease ends. The lease has to outlast the operation: a slower operation can be run again by a caller that retakes it.

## Local emulator (Floci)

Point the `dynamodb` adapter at the emulator with `endpoint` (or `AWS_ENDPOINT_URL`) and the emulator's test credentials. `pnpm services:up` and `pnpm test:e2e` run the adapters against real servers. `src/store/dynamodb.store.e2e.test.ts` uses the local endpoint in `IDEMPOTENCY_LIVE_ENDPOINT` (default `http://localhost:8001`): it creates a `zzidem-*` table, runs claims against it and deletes it (and any older `zzidem-*` table a crashed run left behind).

A result replays as JSON: a `Date` comes back as a string, which is what an HTTP response already sends.

## Documentation

Options, API reference and examples:

**https://tury.dev/libs/nestjs-idempotency**

## Development

```bash
pnpm install
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

## License

[MIT](https://github.com/turystack/nestjs-idempotency/blob/main/LICENSE) © Turystack
