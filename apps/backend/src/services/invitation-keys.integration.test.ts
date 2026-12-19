import { Client } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import { createRolePool, withTransaction } from '../db/pool.ts'
import { getTestConnectionUri, startTestDb, stopTestDb } from '../test/db-test-helper.ts'
import {
  createInvitationKeyApi,
  CREATE_INVITATION_KEYS_INDEXES,
  CREATE_INVITATION_KEYS_TABLE,
  hashInvitationKey,
  INVITATION_KEY_PREFIX,
  type InvitationKeyApi,
} from './invitation-keys.ts'

const CONTAINER_TIMEOUT = 120_000

/**
 * Stage 2 supplement acceptance: stateful invitation keys.
 *
 * The rules under test are the product decisions, not implementation details:
 * one key per invitee, single use by default, expiry, explicit revocation,
 * usage trail, and only the digest stored server-side.
 */
describe('Invitation keys integration', () => {
  let client: Client
  let pool: ReturnType<typeof createRolePool>
  let api: InvitationKeyApi

  beforeAll(async () => {
    await startTestDb()
    client = new Client({ connectionString: getTestConnectionUri() })
    await client.connect()
    await client.query(CREATE_INVITATION_KEYS_TABLE)
    for (const stmt of CREATE_INVITATION_KEYS_INDEXES) await client.query(stmt)
    // A real pool: consume() runs in a transaction and needs its own connection.
    pool = createRolePool({ connectionString: getTestConnectionUri(), max: 5 })
    api = createInvitationKeyApi(
      async () => pool,
      (fn) => withTransaction(pool, fn) as never,
    )
  }, CONTAINER_TIMEOUT)

  afterAll(async () => {
    await client?.end().catch(() => {})
    await pool?.end().catch(() => {})
    await stopTestDb()
  })

  beforeEach(async () => {
    await client.query('DELETE FROM invitation_keys')
  })

  test('an issued key is prefixed, unique, and stored only as a digest', async () => {
    const { key, row } = await api.issueInvitationKey('owner', { label: 'for alice' })
    expect(key.startsWith(INVITATION_KEY_PREFIX)).toBe(true)
    expect(row.state).toBe('available')
    expect(row.label).toBe('for alice')

    const { rows } = await client.query('SELECT key_hash FROM invitation_keys')
    expect(rows).toHaveLength(1)
    expect(rows[0].key_hash).toBe(hashInvitationKey(key))
    // The plaintext must not be recoverable from the row.
    const { rows: all } = await client.query('SELECT * FROM invitation_keys')
    expect(JSON.stringify(all[0])).not.toContain(key)
  })

  test('two issued keys are different (one key per person)', async () => {
    const a = await api.issueInvitationKey('owner')
    const b = await api.issueInvitationKey('owner')
    expect(a.key).not.toBe(b.key)
    expect((await client.query('SELECT count(*)::int AS n FROM invitation_keys')).rows[0].n).toBe(2)
  })

  test('a fresh key checks out as available', async () => {
    const { key } = await api.issueInvitationKey('owner')
    const check = await api.checkInvitationKey(key)
    expect(check.ok).toBe(true)
  })

  test('single use: consuming once succeeds, a second consume fails as used', async () => {
    const { key } = await api.issueInvitationKey('owner')
    const first = await api.consumeInvitationKey(key, 'alice')
    expect(first.ok).toBe(true)

    const second = await api.consumeInvitationKey(key, 'bob')
    expect(second.ok).toBe(false)
    if (second.ok) return
    expect(second.reason).toBe('used')

    // The usage trail records who used it.
    const { rows } = await client.query('SELECT used_by, used_at FROM invitation_keys')
    expect(rows[0].used_by).toBe('alice')
    expect(rows[0].used_at).not.toBeNull()
  })

  test('concurrent consumption of one key yields exactly one winner', async () => {
    const { key } = await api.issueInvitationKey('owner')
    // Two independent connections race for the same key.
    const other = createRolePool({ connectionString: getTestConnectionUri(), max: 5 })
    const api2 = createInvitationKeyApi(
      async () => other,
      (fn) => withTransaction(other, fn) as never,
    )
    const results = await Promise.allSettled([
      api.consumeInvitationKey(key, 'alice'),
      api2.consumeInvitationKey(key, 'bob'),
    ])
    await other.end()

    const okCount = results.filter((r) => r.status === 'fulfilled' && r.value.ok).length
    expect(okCount).toBe(1)
    const { rows } = await client.query(
      'SELECT count(*)::int AS n FROM invitation_keys WHERE used_at IS NOT NULL',
    )
    expect(rows[0].n).toBe(1)
  })

  test('an expired key is refused, and consuming it does nothing', async () => {
    const { key } = await api.issueInvitationKey('owner', { expiryHours: 1 })
    await client.query("UPDATE invitation_keys SET expires_at = NOW() - INTERVAL '1 hour'")

    const check = await api.checkInvitationKey(key)
    expect(check.ok).toBe(false)
    if (check.ok) return
    expect(check.reason).toBe('expired')

    const consume = await api.consumeInvitationKey(key, 'alice')
    expect(consume.ok).toBe(false)

    const { rows } = await client.query('SELECT used_at FROM invitation_keys')
    expect(rows[0].used_at).toBeNull()
  })

  test('a revoked key is refused and records who revoked it', async () => {
    const { key } = await api.issueInvitationKey('owner')
    expect(await api.revokeInvitationKey(key, 'owner')).toBe(true)

    const consume = await api.consumeInvitationKey(key, 'alice')
    expect(consume.ok).toBe(false)
    if (consume.ok) return
    expect(consume.reason).toBe('revoked')

    const { rows } = await client.query('SELECT revoked_by FROM invitation_keys')
    expect(rows[0].revoked_by).toBe('owner')
  })

  test('a used key cannot be revoked afterwards (nothing to revoke)', async () => {
    const { key } = await api.issueInvitationKey('owner')
    await api.consumeInvitationKey(key, 'alice')
    expect(await api.revokeInvitationKey(key, 'owner')).toBe(false)
  })

  test('an unknown key is refused', async () => {
    const out = await api.consumeInvitationKey(`${INVITATION_KEY_PREFIX}does-not-exist`, 'alice')
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('unknown')
  })

  test('a key without the prefix is treated as legacy, not stateful', async () => {
    // Legacy AES tokens must keep working during the transition.
    const out = await api.checkInvitationKey('legacy-encrypted-token-looking-thing')
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.legacy).toBe(true)
  })

  test('list returns keys newest first with derived states', async () => {
    const a = await api.issueInvitationKey('owner', { label: 'a' })
    const b = await api.issueInvitationKey('owner', { label: 'b' })
    await api.consumeInvitationKey(b.key, 'bob')
    await api.revokeInvitationKey(a.key, 'owner')

    const rows = await api.listInvitationKeys()
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => r.label)).toEqual(['b', 'a'])
    expect(rows[0].state).toBe('used')
    expect(rows[1].state).toBe('revoked')
  })

  test('expiry is honoured when issued with a window', async () => {
    const { row } = await api.issueInvitationKey('owner', { expiryHours: 48 })
    expect(row.expires_at).not.toBeNull()
    const hours = (row.expires_at!.getTime() - Date.now()) / 3_600_000
    expect(hours).toBeGreaterThan(47)
    expect(hours).toBeLessThanOrEqual(48)
  })

  test('a key issued without expiry has none', async () => {
    const { row } = await api.issueInvitationKey('owner')
    expect(row.expires_at).toBeNull()
  })
})
