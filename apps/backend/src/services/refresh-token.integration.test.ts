import { Client } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import { createRolePool, withTransaction } from '../db/pool.ts'
import { getTestConnectionUri, startTestDb, stopTestDb } from '../test/db-test-helper.ts'
import {
  createRefreshTokenApi,
  CREATE_REFRESH_TOKENS_INDEXES,
  CREATE_REFRESH_TOKENS_TABLE,
  hashToken,
  REFRESH_TTL_DAYS,
  type RefreshTokenApi,
} from './refresh-token.ts'

const CONTAINER_TIMEOUT = 120_000

/**
 * Stage 2 acceptance: refresh-token issue / rotate / replay-detection / revoke.
 *
 * Runs against a real PostgreSQL in a throwaway container (testcontainers),
 * never against production. The table is created by this suite so the behaviour
 * is verified independently of central-db wiring.
 */
describe('Refresh tokens integration', () => {
  let client: Client
  let pool: ReturnType<typeof createRolePool>
  let api: RefreshTokenApi

  beforeAll(async () => {
    await startTestDb()
    client = new Client({ connectionString: getTestConnectionUri() })
    await client.connect()
    await client.query(CREATE_REFRESH_TOKENS_TABLE)
    for (const stmt of CREATE_REFRESH_TOKENS_INDEXES) await client.query(stmt)
    // A real pool, as in production: concurrent transactions need separate connections.
    pool = createRolePool({ connectionString: getTestConnectionUri(), max: 5 })
    const getClient = async () => pool
    const tx = <T>(fn: (t: Parameters<Parameters<typeof withTransaction>[1]>[0]) => Promise<T>) =>
      withTransaction(pool, fn as never) as Promise<T>
    api = createRefreshTokenApi(getClient, tx)
  }, CONTAINER_TIMEOUT)

  afterAll(async () => {
    await client?.end().catch(() => {})
    await pool?.end().catch(() => {})
    await stopTestDb()
  })

  beforeEach(async () => {
    await client.query('DELETE FROM refresh_tokens')
  })

  test('issue stores only the hash, never the plaintext', async () => {
    const { token } = await api.issueRefresh('alice')
    const { rows } = await client.query('SELECT token_hash FROM refresh_tokens')
    expect(rows).toHaveLength(1)
    expect(rows[0].token_hash).toBe(hashToken(token))
    expect(rows[0].token_hash).not.toBe(token)
    // The plaintext must not appear anywhere in the row.
    const { rows: all } = await client.query('SELECT * FROM refresh_tokens')
    expect(JSON.stringify(all[0])).not.toContain(token)
  })

  test('rotate returns a new token and marks the old one used', async () => {
    const first = await api.issueRefresh('alice')
    const out = await api.rotate(first.token)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.username).toBe('alice')
    expect(out.token).not.toBe(first.token)

    const { rows } = await client.query(
      'SELECT used_at FROM refresh_tokens WHERE token_hash = $1',
      [hashToken(first.token)],
    )
    expect(rows[0].used_at).not.toBeNull()
  })

  test('replaying a used refresh token is refused (no second rotation)', async () => {
    const first = await api.issueRefresh('alice')
    const ok = await api.rotate(first.token)
    expect(ok.ok).toBe(true)

    const replay = await api.rotate(first.token)
    expect(replay.ok).toBe(false)
    if (replay.ok) return
    expect(replay.reason).toBe('used')
    // Exactly one live (unused) token exists: the one rotate minted.
    const { rows } = await client.query('SELECT count(*)::int AS n FROM refresh_tokens WHERE used_at IS NULL')
    expect(rows[0].n).toBe(1)
  })

  test('unknown token is refused', async () => {
    const out = await api.rotate('this-is-not-a-real-token')
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('unknown')
  })

  test('expired token is refused', async () => {
    const { token } = await api.issueRefresh('alice')
    await client.query('UPDATE refresh_tokens SET expires_at = NOW() - INTERVAL \'1 hour\'')
    const out = await api.rotate(token)
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('expired')
  })

  test('revoked token is refused', async () => {
    const { token } = await api.issueRefresh('alice')
    expect(await api.revoke(token)).toBe(true)
    const out = await api.rotate(token)
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('revoked')
  })

  test('revokeAll kills every live token for one user and leaves others alone', async () => {
    await api.issueRefresh('alice')
    await api.issueRefresh('alice')
    const bob = await api.issueRefresh('bob')

    const killed = await api.revokeAll('alice')
    expect(killed).toBe(2)

    // bob's token still rotates fine.
    const out = await api.rotate(bob.token)
    expect(out.ok).toBe(true)
  })

  test('rotation carries the device id across', async () => {
    const first = await api.issueRefresh('alice', 'device-1')
    const out = await api.rotate(first.token)
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.deviceId).toBe('device-1')
    const { rows } = await client.query(
      'SELECT device_id FROM refresh_tokens WHERE token_hash = $1 AND used_at IS NULL',
      [hashToken(out.token)],
    )
    expect(rows[0].device_id).toBe('device-1')
  })

  test('ttl is honoured: a 30-day token expires in ~30 days', async () => {
    const { expiresAt } = await api.issueRefresh('alice')
    const days = (expiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000)
    expect(days).toBeGreaterThan(REFRESH_TTL_DAYS - 1)
    expect(days).toBeLessThanOrEqual(REFRESH_TTL_DAYS)
  })
})
