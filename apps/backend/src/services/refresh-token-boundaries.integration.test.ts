import { Client } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import { createRolePool, withTransaction } from '../db/pool.ts'
import { getTestConnectionUri, startTestDb, stopTestDb } from '../test/db-test-helper.ts'
import {
  createRefreshTokenApi,
  CREATE_REFRESH_TOKENS_INDEXES,
  CREATE_REFRESH_TOKENS_TABLE,
  type RefreshTokenApi,
} from './refresh-token.ts'

const CONTAINER_TIMEOUT = 120_000

/**
 * Stage 2 supplement: the boundaries the product decision names explicitly.
 *
 *  - concurrent refreshes of the same token: one wins, the other is refused,
 *  - single-device logout leaves the user's other devices signed in,
 *  - logout-everywhere kills all of the user's sessions and nobody else's,
 *  - a revoked token is dead even if it was never used.
 */
describe('Refresh token boundaries', () => {
  let client: Client
  let pool: ReturnType<typeof createRolePool>
  let api: RefreshTokenApi

  beforeAll(async () => {
    await startTestDb()
    client = new Client({ connectionString: getTestConnectionUri() })
    await client.connect()
    await client.query(CREATE_REFRESH_TOKENS_TABLE)
    for (const stmt of CREATE_REFRESH_TOKENS_INDEXES) await client.query(stmt)
    pool = createRolePool({ connectionString: getTestConnectionUri(), max: 8 })
    api = createRefreshTokenApi(
      async () => pool,
      (fn) => withTransaction(pool, fn),
    )
  }, CONTAINER_TIMEOUT)

  afterAll(async () => {
    await client?.end().catch(() => {})
    await pool?.end().catch(() => {})
    await stopTestDb()
  })

  beforeEach(async () => {
    await client.query('DELETE FROM refresh_tokens')
  })

  test('two concurrent refreshes of one token: exactly one succeeds', async () => {
    const { token } = await api.issueRefresh('alice')
    // Both refresh calls race on the same row; the row lock must serialise them.
    const results = await Promise.allSettled([api.rotate(token), api.rotate(token)])
    const winners = results.filter((r) => r.status === 'fulfilled' && r.value.ok)
    expect(winners).toHaveLength(1)

    const { rows } = await client.query('SELECT count(*)::int AS n FROM refresh_tokens WHERE used_at IS NULL')
    // Exactly one live token survives: the one the winner minted.
    expect(rows[0].n).toBe(1)
  })

  test('single-device logout leaves the other devices signed in', async () => {
    const phone = await api.issueRefresh('alice', 'phone')
    const tablet = await api.issueRefresh('alice', 'tablet')

    // Log out of the phone only.
    expect(await api.revoke(phone.token)).toBe(true)

    // The phone's token is dead…
    const phoneAfter = await api.rotate(phone.token)
    expect(phoneAfter.ok).toBe(false)
    if (phoneAfter.ok) return
    expect(phoneAfter.reason).toBe('revoked')

    // …but the tablet is untouched.
    const tabletAfter = await api.rotate(tablet.token)
    expect(tabletAfter.ok).toBe(true)
  })

  test("logout-everywhere kills all of one user's sessions and nobody else's", async () => {
    await api.issueRefresh('alice', 'phone')
    await api.issueRefresh('alice', 'tablet')
    await api.issueRefresh('alice', 'laptop')
    const bob = await api.issueRefresh('bob', 'bobphone')

    const killed = await api.revokeAll('alice')
    expect(killed).toBe(3)

    const { rows } = await client.query(
      "SELECT count(*)::int AS n FROM refresh_tokens WHERE username = 'alice' AND revoked_at IS NULL",
    )
    expect(rows[0].n).toBe(0)

    // Bob is unaffected.
    const bobAfter = await api.rotate(bob.token)
    expect(bobAfter.ok).toBe(true)
  })

  test('a revoked-but-unused token cannot be refreshed', async () => {
    const { token } = await api.issueRefresh('alice', 'stolen-laptop')
    await api.revoke(token)
    const out = await api.rotate(token)
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('revoked')
  })

  test('rotation preserves the device id, so a session stays one device', async () => {
    const first = await api.issueRefresh('alice', 'phone')
    const second = await api.rotate(first.token)
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.deviceId).toBe('phone')

    const third = await api.rotate(second.token)
    expect(third.ok).toBe(true)
    if (!third.ok) return
    expect(third.deviceId).toBe('phone')
  })

  test('a refresh token issued to one user never rotates into another user', async () => {
    const alice = await api.issueRefresh('alice')
    const out = await api.rotate(alice.token)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.username).toBe('alice')
  })

  test('revoking is idempotent: the second revoke reports nothing done', async () => {
    const { token } = await api.issueRefresh('alice')
    expect(await api.revoke(token)).toBe(true)
    expect(await api.revoke(token)).toBe(false)
  })

  test('an expired refresh token cannot be rotated', async () => {
    const { token } = await api.issueRefresh('alice')
    await client.query("UPDATE refresh_tokens SET expires_at = NOW() - INTERVAL '1 minute'")
    const out = await api.rotate(token)
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('expired')
  })
})
