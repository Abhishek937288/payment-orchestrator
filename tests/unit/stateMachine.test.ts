// tests/unit/stateMachine.test.ts
import { describe, expect, it } from 'vitest'
import type { PaymentStatus } from '../../src/config/db'
import { AppError } from '../../src/shared/errors'
import {
  ALLOWED,
  assertTransition,
  canTransition,
  isTerminal,
  pathTo,
} from '../../src/modules/payments/stateMachine'

const STATUSES: PaymentStatus[] = ['created', 'authorized', 'captured', 'failed', 'refunded']

// Written by hand from plan/architecture.md §4, on purpose NOT derived from ALLOWED.
// If ALLOWED changes by accident, this list disagrees and the tests fail.
const EXPECTED_LEGAL: Array<[PaymentStatus, PaymentStatus]> = [
  ['created', 'authorized'],
  ['created', 'failed'],
  ['authorized', 'captured'],
  ['authorized', 'failed'],
  ['captured', 'refunded'],
]

const isExpectedLegal = (from: PaymentStatus, to: PaymentStatus) =>
  EXPECTED_LEGAL.some(([f, t]) => f === from && t === to)

// All 25 combinations, split into legal and illegal.
const ALL_PAIRS = STATUSES.flatMap((from) => STATUSES.map((to) => [from, to] as [PaymentStatus, PaymentStatus]))
const ILLEGAL = ALL_PAIRS.filter(([from, to]) => !isExpectedLegal(from, to))

describe('stateMachine', () => {
  it('covers all 25 pairs: 5 legal, 20 illegal', () => {
    expect(ALL_PAIRS).toHaveLength(25)
    expect(EXPECTED_LEGAL).toHaveLength(5)
    expect(ILLEGAL).toHaveLength(20)
  })

  describe('legal transitions', () => {
    it.each(EXPECTED_LEGAL)('legal: %s → %s', (from, to) => {
      expect(canTransition(from, to)).toBe(true)
      expect(() => assertTransition(from, to)).not.toThrow()
    })
  })

  describe('illegal transitions', () => {
    it.each(ILLEGAL)('illegal: %s → %s', (from, to) => {
      expect(canTransition(from, to)).toBe(false)
      expect(() => assertTransition(from, to)).toThrow(AppError)
    })

    // Readable named cases, including the example from the task.
    it.each([
      ['refunded', 'captured'], // backwards out of a terminal state
      ['failed', 'authorized'], // revive a failed payment
      ['created', 'captured'], // skip authorization
      ['created', 'refunded'], // refund money never taken
      ['authorized', 'refunded'], // refund before capture
      ['captured', 'captured'], // same-state (duplicate capture)
    ] as Array<[PaymentStatus, PaymentStatus]>)('rejects %s → %s', (from, to) => {
      expect(() => assertTransition(from, to)).toThrow(AppError)
    })
  })

  describe('error shape', () => {
    it('throws a 409 AppError with code and from/to details', () => {
      let caught: unknown
      try {
        assertTransition('refunded', 'captured')
      } catch (e) {
        caught = e
      }

      expect(caught).toBeInstanceOf(AppError)
      const err = caught as AppError
      expect(err.statusCode).toBe(409)
      expect(err.code).toBe('invalid_state_transition')
      expect(err.details).toEqual({ from: 'refunded', to: 'captured' })
      expect(err.message).toContain('refunded')
      expect(err.message).toContain('captured')
    })
  })

  describe('isTerminal', () => {
    it.each([
      ['created', false],
      ['authorized', false],
      ['captured', false],
      ['failed', true],
      ['refunded', true],
    ] as Array<[PaymentStatus, boolean]>)('%s → terminal=%s', (status, expected) => {
      expect(isTerminal(status)).toBe(expected)
    })
  })

  it('ALLOWED has an entry for every status and is frozen', () => {
    expect(Object.keys(ALLOWED).sort()).toEqual([...STATUSES].sort())
    expect(Object.isFrozen(ALLOWED)).toBe(true)
  })
})
describe('pathTo', () => {
  it.each([
    ['created', 'captured', ['authorized', 'captured']],
    ['created', 'refunded', ['authorized', 'captured', 'refunded']],
    ['authorized', 'captured', ['captured']],
    ['created', 'failed', ['failed']],
    ['captured', 'captured', []],
  ] as Array<[PaymentStatus, PaymentStatus, PaymentStatus[]]>)('%s → %s', (from, to, expected) => {
    expect(pathTo(from, to)).toEqual(expected)
  })

  it.each([
    ['refunded', 'captured'],
    ['failed', 'authorized'],
    ['captured', 'failed'],
    ['captured', 'authorized'],
  ] as Array<[PaymentStatus, PaymentStatus]>)('%s → %s is unreachable', (from, to) => {
    expect(pathTo(from, to)).toBeNull()
  })

  it('every step of every path is a legal transition', () => {
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        const path = pathTo(from, to)
        if (!path) continue
        let cur = from
        for (const step of path) {
          expect(canTransition(cur, step)).toBe(true)
          cur = step
        }
      }
    }
  })
})
