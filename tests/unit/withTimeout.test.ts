import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProviderError, ProviderTimeoutError } from '../../src/providers/errors'
import { withTimeout } from '../../src/providers/withTimeout'

describe('withTimeout', () => {
  afterEach(() => vi.useRealTimers())

  it('resolves with the provider result when it is fast enough', async () => {
    await expect(withTimeout('razorpay', Promise.resolve('ok'), 1000)).resolves.toBe('ok')
  })

  it('rejects with ProviderTimeoutError (kind unknown) when the provider hangs', async () => {
    vi.useFakeTimers()
    const call = withTimeout('razorpay', new Promise(() => {}), 10_000) // never settles
    const assertion = expect(call).rejects.toMatchObject({ name: 'ProviderTimeoutError', kind: 'unknown' })
    await vi.advanceTimersByTimeAsync(10_000)
    await assertion
    await expect(call).rejects.toBeInstanceOf(ProviderTimeoutError)
    await expect(call).rejects.toBeInstanceOf(ProviderError)
  })

  it('passes through the provider error unchanged', async () => {
    const err = new ProviderError('razorpay', 'rejected', 'Authentication failed')
    await expect(withTimeout('razorpay', Promise.reject(err), 1000)).rejects.toBe(err)
  })

  it('clears its timer after the call settles', async () => {
    vi.useFakeTimers()
    await withTimeout('razorpay', Promise.resolve('ok'), 10_000)
    expect(vi.getTimerCount()).toBe(0)
  })
})