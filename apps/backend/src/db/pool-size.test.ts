import { describe, expect, test } from 'vitest'

import {
  DEFAULT_USER_POOL_MAX,
  MAX_USER_POOL_MAX,
  MIN_USER_POOL_MAX,
  resolveUserPoolMax,
} from './pool-size.ts'

describe('resolveUserPoolMax', () => {
  test('defaults when unset or blank', () => {
    expect(resolveUserPoolMax(undefined)).toBe(DEFAULT_USER_POOL_MAX)
    expect(resolveUserPoolMax('')).toBe(DEFAULT_USER_POOL_MAX)
    expect(resolveUserPoolMax('   ')).toBe(DEFAULT_USER_POOL_MAX)
  })

  test('honours a valid override', () => {
    expect(resolveUserPoolMax('2')).toBe(2)
    expect(resolveUserPoolMax('10')).toBe(10)
    expect(resolveUserPoolMax(' 3 ')).toBe(3)
  })

  test('clamps out-of-range values instead of crashing the service', () => {
    expect(resolveUserPoolMax('0')).toBe(MIN_USER_POOL_MAX)
    expect(resolveUserPoolMax('-7')).toBe(MIN_USER_POOL_MAX)
    expect(resolveUserPoolMax('9999')).toBe(MAX_USER_POOL_MAX)
  })

  test('falls back on garbage', () => {
    expect(resolveUserPoolMax('abc')).toBe(DEFAULT_USER_POOL_MAX)
    expect(resolveUserPoolMax('NaN')).toBe(DEFAULT_USER_POOL_MAX)
  })

  test('truncates fractions', () => {
    expect(resolveUserPoolMax('2.9')).toBe(2)
  })
})
