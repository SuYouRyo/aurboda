import { afterEach, describe, expect, test, vi } from 'vitest'

import { checkInvitation, type EnforcedInvitationDeps } from './invitation-enforcement.ts'

/**
 * Stage 2 supplement: the invite_only gate must be enforced by the server,
 * not merely by the client. These tests pin the decision table, including the
 * legacy-token transition, so a regression cannot silently allow open signup.
 */
const makeDeps = (
  mode: 'open' | 'invite_only' | 'closed',
  opts: {
    legacy?: { valid: boolean; expired?: boolean }
    keyCheck?: { ok: boolean; reason?: string }
    consumeOk?: boolean
  } = {},
): EnforcedInvitationDeps => ({
  centralDb: { getSignupMode: async () => mode },
  invitationAuth: {
    validateInvitationToken: () => opts.legacy ?? { valid: false },
  },
  invitationKeys: {
    checkInvitationKey: async () => (opts.keyCheck ?? { ok: false }) as never,
    consumeInvitationKey: async () => ({ ok: opts.consumeOk ?? true }) as never,
  },
})

describe('Invitation enforcement gate', () => {
  afterEach(() => vi.restoreAllMocks())

  test('closed mode refuses everyone, with or without a key', async () => {
    const a = await checkInvitation(makeDeps('closed'), undefined)
    expect(a.ok).toBe(false)
    const b = await checkInvitation(makeDeps('closed'), 'invk_whatever')
    expect(b.ok).toBe(false)
  })

  test('open mode lets a signup through without any invitation', async () => {
    const out = await checkInvitation(makeDeps('open'), undefined)
    expect(out.ok).toBe(true)
  })

  test('invite_only without an invitation is refused', async () => {
    const out = await checkInvitation(makeDeps('invite_only'), undefined)
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('An invitation is required to sign up')
  })

  test('invite_only accepts a valid stateful key and hands back a consume callback', async () => {
    const deps = makeDeps('invite_only', { keyCheck: { ok: true }, consumeOk: true })
    const out = await checkInvitation(deps, 'invk_real')
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(typeof out.consume).toBe('function')
    await expect(out.consume!('alice')).resolves.toBeUndefined()
  })

  test('invite_only refuses a used stateful key with the usage message', async () => {
    const out = await checkInvitation(
      makeDeps('invite_only', { keyCheck: { ok: false, reason: 'used' } }),
      'invk_used',
    )
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('Invitation has already been used')
  })

  test('invite_only refuses a revoked key', async () => {
    const out = await checkInvitation(
      makeDeps('invite_only', { keyCheck: { ok: false, reason: 'revoked' } }),
      'invk_revoked',
    )
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('Invitation has been revoked')
  })

  test('invite_only refuses an expired key', async () => {
    const out = await checkInvitation(
      makeDeps('invite_only', { keyCheck: { ok: false, reason: 'expired' } }),
      'invk_expired',
    )
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('Invitation has expired')
  })

  test('a legacy (unprefixed) token still works under invite_only', async () => {
    const deps = makeDeps('invite_only', { legacy: { valid: true } })
    const out = await checkInvitation(deps, 'some-legacy-encrypted-token')
    expect(out.ok).toBe(true)
    // Legacy tokens are stateless: nothing to consume.
    if (!out.ok) return
    expect(out.consume).toBeUndefined()
  })

  test('a legacy expired token is refused', async () => {
    const deps = makeDeps('invite_only', { legacy: { expired: true, valid: false } })
    const out = await checkInvitation(deps, 'legacy-expired')
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('Invitation has expired')
  })

  test('a stateful key is never accepted just because a legacy validator would pass it', async () => {
    // The validator is told to accept everything; only the key store may decide.
    const deps = makeDeps('invite_only', {
      keyCheck: { ok: false, reason: 'unknown' },
      legacy: { valid: true },
    })
    const out = await checkInvitation(deps, 'invk_unknown')
    expect(out.ok).toBe(false)
  })

  test('consume failing after the check throws (so the caller can roll back)', async () => {
    const deps = makeDeps('invite_only', { keyCheck: { ok: true }, consumeOk: false })
    const out = await checkInvitation(deps, 'invk_race')
    expect(out.ok).toBe(true)
    if (!out.ok) return
    await expect(out.consume!('alice')).rejects.toThrow()
  })
})
