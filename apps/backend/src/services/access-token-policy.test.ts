import { describe, expect, test } from 'vitest'

import {
  ACCESS_TOKEN_TTL_MS,
  createAccessTokenPolicy,
  LEGACY_GRACE_MS,
  REFRESH_TTL_DAYS,
} from './access-token-policy.ts'

/**
 * Stage 2 supplement: the access-token lifetime policy.
 *
 * These pin the *contract* the client and the middleware share: a stated TTL,
 * no clocks in the future, and a bounded grace window for tokens minted before
 * expiry was enforced (so existing installs do not break mid-update).
 */
describe('Access token policy', () => {
  const policy = createAccessTokenPolicy()

  test('the stated TTL is one hour', () => {
    expect(ACCESS_TOKEN_TTL_MS).toBe(60 * 60 * 1000)
  })

  test('the refresh lifetime is thirty days', () => {
    expect(REFRESH_TTL_DAYS).toBe(30)
  })

  test('a token issued now is fresh', () => {
    const now = 1_800_000_000_000
    expect(policy.isFresh(now, now)).toBe(true)
  })

  test('a token one second past the TTL is stale', () => {
    const now = 1_800_000_000_000
    expect(policy.isFresh(now - ACCESS_TOKEN_TTL_MS - 1000, now)).toBe(false)
  })

  test('a token exactly at the TTL boundary is still fresh', () => {
    const now = 1_800_000_000_000
    expect(policy.isFresh(now - ACCESS_TOKEN_TTL_MS, now)).toBe(true)
  })

  test('a token from the future is not trusted', () => {
    const now = 1_800_000_000_000
    expect(policy.isFresh(now + 60_000, now)).toBe(false)
  })

  test('a custom TTL is honoured', () => {
    const short = createAccessTokenPolicy({ ttlMs: 1000 })
    const now = 1_800_000_000_000
    expect(short.isFresh(now - 500, now)).toBe(true)
    expect(short.isFresh(now - 1500, now)).toBe(false)
  })

  test('legacy tokens are accepted while enforcement is off', () => {
    // deployedAtMs 0 means "not switched on": keep everything working.
    expect(policy.legacyAccepted(1_800_000_000_000, 0)).toBe(true)
  })

  test('legacy tokens are accepted inside the grace window', () => {
    const deployed = 1_800_000_000_000
    expect(policy.legacyAccepted(deployed + LEGACY_GRACE_MS - 1000, deployed)).toBe(true)
  })

  test('legacy tokens are refused after the grace window', () => {
    const deployed = 1_800_000_000_000
    expect(policy.legacyAccepted(deployed + LEGACY_GRACE_MS + 1000, deployed)).toBe(false)
  })

  test('the grace window is thirty days', () => {
    expect(LEGACY_GRACE_MS).toBe(30 * 24 * 60 * 60 * 1000)
  })
})
