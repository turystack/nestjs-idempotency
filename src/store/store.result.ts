import { IDEMPOTENCY_MAX_RESULT_BYTES } from '@/idempotency.constants.js'
import type { IdempotencyRecord } from '@/idempotency.types.js'

/**
 * The stored form of a record's result: its JSON, or `isOmitted` when the
 * record already lost it, the JSON exceeds `IDEMPOTENCY_MAX_RESULT_BYTES`, or
 * the result cannot be serialized (a `BigInt`, a cycle). Neither `json` nor
 * `isOmitted` when there is no result.
 */
export function serializeRecordResult(record: IdempotencyRecord): {
	isOmitted: boolean
	json?: string
} {
	if (record.resultOmitted === true) {
		return {
			isOmitted: true,
		}
	}

	let json: string | undefined

	try {
		json = JSON.stringify(record.result)
	} catch {
		return {
			isOmitted: true,
		}
	}

	if (json === undefined) {
		return {
			isOmitted: false,
		}
	}

	const isOversize = Buffer.byteLength(json) > IDEMPOTENCY_MAX_RESULT_BYTES

	return isOversize
		? {
				isOmitted: true,
			}
		: {
				isOmitted: false,
				json,
			}
}

/** The record a stored result reads back as. */
export function deserializeRecordResult(
	fingerprint: string,
	stored: {
		isOmitted: boolean
		json?: string
	},
): IdempotencyRecord {
	return {
		fingerprint,
		...(stored.json !== undefined && {
			result: JSON.parse(stored.json) as unknown,
		}),
		...(stored.isOmitted && {
			resultOmitted: true,
		}),
	}
}
