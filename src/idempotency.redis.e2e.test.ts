import { describeIdempotencyBehavior } from '@/idempotency.behavior.fixture.js'
import { redisStorage } from '@/storage.fixture.js'

describeIdempotencyBehavior(redisStorage)
