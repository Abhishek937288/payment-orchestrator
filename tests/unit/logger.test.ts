import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createLogger } from '../../src/shared/logger'

// Logger that writes into a string so the test can inspect the output.
const captureLogger = () => {
  let output = ''
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString()
      callback()
    },
  })
  return { log: createLogger(stream), output: () => output }
}

const SECRET_VALUES = ['secret123', 'whsec123', 'sk_live_abc', 'datakey123']
const credentials = { key_id: 'rzp_test_ab12', key_secret: 'secret123', webhook_secret: 'whsec123' }

const expectNoSecrets = (output: string) => {
  for (const value of SECRET_VALUES) expect(output).not.toContain(value)
  expect(output).toContain('[REDACTED]')
}

describe('logger redaction', () => {
  it.each([
    ['top level', { credentials }],
    ['one level deep', { body: { provider: 'razorpay', credentials } }],
    ['two levels deep', { req: { body: { credentials } } }],
    ['loose secret fields', { key_secret: 'secret123', webhook_secret: 'whsec123' }],
    ['nested loose fields', { input: { key_secret: 'secret123', webhook_secret: 'whsec123' } }],
    ['merchant API key', { response: { api_key: 'sk_live_abc' } }],
    ['Authorization header', { req: { headers: { authorization: 'Bearer sk_live_abc' } } }],
    ['x-api-key header', { headers: { 'x-api-key': 'sk_live_abc' } }],
    ['encrypted columns and data key', { row: { credentialsEnc: 'datakey123', dataKeyEnc: 'datakey123', dataKey: 'datakey123' } }],
  ])('hides secrets: %s', (_name, payload) => {
    const { log, output } = captureLogger()
    log.info(payload, 'test')
    expectNoSecrets(output())
  })

  it('keeps non-secret fields readable', () => {
    const { log, output } = captureLogger()
    log.info({ merchantId: 'mer_123', provider: 'razorpay', body: { credentials } }, 'saving provider')
    const line = JSON.parse(output())
    expect(line.merchantId).toBe('mer_123')
    expect(line.provider).toBe('razorpay')
    expect(line.body.credentials).toBe('[REDACTED]')
  })

  it('does not change the object that was logged', () => {
    const { log } = captureLogger()
    const payload = { body: { credentials } }
    log.info(payload, 'test')
    expect(payload.body.credentials.key_secret).toBe('secret123')
  })
})
