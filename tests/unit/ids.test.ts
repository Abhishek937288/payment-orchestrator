import { describe, expect, it } from 'vitest'
import { ID_PREFIXES, newId } from '../../src/shared/ids'

describe('newId', () => {
  it('starts with the given prefix followed by 32 hex chars', () => {
    expect(newId(ID_PREFIXES.payment)).toMatch(/^pay_[0-9a-f]{32}$/)
    expect(newId(ID_PREFIXES.merchant)).toMatch(/^mer_[0-9a-f]{32}$/)
  })

  it('does not repeat', () => {
    const ids = new Set(Array.from({ length: 10_000 }, () => newId(ID_PREFIXES.event)))
    expect(ids.size).toBe(10_000)
  })
})
