import { stripVTControlCharacters } from 'node:util'

import type { ArgumentsHost } from '@nestjs/common'
import { ConflictError } from '@turystack/exceptions'
import { AppErrorTransform } from '@turystack/nestjs-server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IdempotencyKeyReusedError } from '@/idempotency.errors.js'

/**
 * What the real `AppErrorTransform` of `@turystack/nestjs-server` answers
 * for `error`, and what Nest's logger wrote while it did.
 */
function answer(error: Error): {
	body: Record<string, unknown>
	log: string
} {
	const written: string[] = []
	const capture = (chunk: unknown) => {
		written.push(String(chunk))

		return true
	}
	vi.spyOn(process.stdout, 'write').mockImplementation(capture)
	vi.spyOn(process.stderr, 'write').mockImplementation(capture)

	const response = {
		headersSent: false,
		json: vi.fn(),
		status: vi.fn(),
	}
	response.status.mockReturnValue(response)
	const host = {
		switchToHttp: () => ({
			getResponse: () => response,
		}),
	} as unknown as ArgumentsHost

	new AppErrorTransform().catch(error, host)
	vi.restoreAllMocks()

	return {
		body: response.json.mock.calls[0]?.[0] as Record<string, unknown>,
		log: stripVTControlCharacters(written.join('')),
	}
}

describe('idempotency errors in the API body', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('answers a reused key without the resolved key, and logs the key in full', () => {
		const error = new IdempotencyKeyReusedError('payment:user-42:pay-1')
		const { body, log } = answer(error)

		expect(error).toBeInstanceOf(ConflictError)
		expect(body).toEqual({
			code: 'idempotency.key_reused',
			message: 'The idempotency key was already used with a different payload.',
			status_code: 409,
		})
		expect(body).not.toHaveProperty('statusCode')
		expect(JSON.stringify(body)).not.toContain('user-42')
		expect(error.key).toBe('payment:user-42:pay-1')
		expect(error).not.toHaveProperty('keyDigest')
		expect(log).toContain("key: 'payment:user-42:pay-1'")
		expect(log).toContain('IdempotencyKeyReusedError')
	})
})
