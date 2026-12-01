/**
 * Stateful invitation keys.
 *
 * Replaces the stateless encrypted invitation token as the authoritative
 * invite-only gate with per-key records the owner can audit and revoke:
 *
 *  - one independent key per person (the owner issues one key per invitee),
 *  - single use by default: the key is consumed on the first successful signup,
 *  - optional expiry, explicit revocation, and a usage trail,
 *  - the server stores only a SHA-256 digest of the key, never the plaintext.
 *
 * Backward compatibility: keys minted before this feature are stateless AES
 * tokens. They do not carry the `invk_` prefix, so a key without the prefix is
 * still validated by the legacy `InvitationAuth`. That keeps already-sent
 * invite links working; everything newly issued is stateful.
 */

import { createHash, randomBytes } from 'node:crypto'

import type { Queryable } from '../db/pool.ts'

/** Newly issued keys carry this prefix so the two schemes can coexist. */
export const INVITATION_KEY_PREFIX = 'invk_'

export const CREATE_INVITATION_KEYS_TABLE = `
  CREATE TABLE IF NOT EXISTS invitation_keys (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    key_hash      CHAR(64) NOT NULL UNIQUE,
    label         VARCHAR(255),
    created_by    VARCHAR(255) NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at    TIMESTAMPTZ,
    used_at       TIMESTAMPTZ,
    used_by       VARCHAR(255),
    revoked_at    TIMESTAMPTZ,
    revoked_by    VARCHAR(255)
  )
`

export const CREATE_INVITATION_KEYS_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_invitation_keys_created ON invitation_keys (created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_invitation_keys_used_by ON invitation_keys (used_by)',
]

export type InvitationKeyState = 'available' | 'used' | 'revoked' | 'expired'

export interface InvitationKeyRow {
  id: string
  label: string | null
  created_by: string
  created_at: Date
  expires_at: Date | null
  used_at: Date | null
  used_by: string | null
  revoked_at: Date | null
  revoked_by: string | null
  state: InvitationKeyState
}

export type InvitationCheck =
  | { ok: true; keyId: string; legacy: boolean }
  | { ok: false; reason: 'unknown' | 'used' | 'revoked' | 'expired' | 'malformed' }

export const hashInvitationKey = (key: string): string => createHash('sha256').update(key).digest('hex')

export const isStatefulKey = (key: string): boolean => key.startsWith(INVITATION_KEY_PREFIX)

const stateOf = (row: {
  used_at: Date | null
  revoked_at: Date | null
  expires_at: Date | null
}): InvitationKeyState => {
  if (row.revoked_at) return 'revoked'
  if (row.used_at) return 'used'
  if (row.expires_at && row.expires_at.getTime() <= Date.now()) return 'expired'
  return 'available'
}

const toRow = (raw: Record<string, unknown>): InvitationKeyRow => {
  const row = {
    created_at: raw.created_at as Date,
    created_by: raw.created_by as string,
    expires_at: (raw.expires_at as Date | null) ?? null,
    id: raw.id as string,
    label: (raw.label as string | null) ?? null,
    revoked_at: (raw.revoked_at as Date | null) ?? null,
    revoked_by: (raw.revoked_by as string | null) ?? null,
    used_at: (raw.used_at as Date | null) ?? null,
    used_by: (raw.used_by as string | null) ?? null,
  }
  return { ...row, state: stateOf(row) }
}

export interface InvitationKeyApi {
  /** Issue one key. The plaintext is returned once; only its digest is stored. */
  issueInvitationKey: (
    createdBy: string,
    opts?: { label?: string | null; expiryHours?: number | null },
  ) => Promise<{ key: string; row: InvitationKeyRow }>
  /** List issued keys, newest first, with their derived state. */
  listInvitationKeys: (limit?: number) => Promise<InvitationKeyRow[]>
  /** Revoke one key by its plaintext. */
  revokeInvitationKey: (key: string, revokedBy: string) => Promise<boolean>
  /** Read one key's state without consuming it. */
  checkInvitationKey: (key: string) => Promise<InvitationCheck>
  /** Consume a key for a user. Atomic: two concurrent signups cannot both win. */
  consumeInvitationKey: (key: string, username: string) => Promise<InvitationCheck>
  /** Prune keys revoked or used more than `days` ago. */
  pruneOldKeys: (days?: number) => Promise<number>
}

export const createInvitationKeyApi = (
  getClient: () => Promise<Queryable>,
  withTransaction: <T>(fn: (tx: Queryable) => Promise<T>) => Promise<T>,
): InvitationKeyApi => {
  const issueInvitationKey: InvitationKeyApi['issueInvitationKey'] = async (createdBy, opts) => {
    // 24 random bytes, url-safe: long enough that guessing is infeasible.
    const key = `${INVITATION_KEY_PREFIX}${randomBytes(24).toString('base64url')}`
    const expiresAt =
      opts?.expiryHours == null ? null : new Date(Date.now() + opts.expiryHours * 60 * 60 * 1000)
    const client = await getClient()
    const { rows } = await client.query(
      `INSERT INTO invitation_keys (key_hash, label, created_by, expires_at)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [hashInvitationKey(key), opts?.label ?? null, createdBy, expiresAt],
    )
    return { key, row: toRow(rows[0]) }
  }

  const listInvitationKeys: InvitationKeyApi['listInvitationKeys'] = async (limit = 100) => {
    const client = await getClient()
    const { rows } = await client.query(
      'SELECT * FROM invitation_keys ORDER BY created_at DESC LIMIT $1',
      [limit],
    )
    return rows.map(toRow)
  }

  const revokeInvitationKey: InvitationKeyApi['revokeInvitationKey'] = async (key, revokedBy) => {
    const client = await getClient()
    const { rowCount } = await client.query(
      `UPDATE invitation_keys SET revoked_at = NOW(), revoked_by = $2
       WHERE key_hash = $1 AND revoked_at IS NULL AND used_at IS NULL`,
      [hashInvitationKey(key), revokedBy],
    )
    return (rowCount ?? 0) > 0
  }

  const checkInvitationKey: InvitationKeyApi['checkInvitationKey'] = async (key) => {
    if (!isStatefulKey(key)) return { legacy: true, keyId: '', ok: true }
    const client = await getClient()
    const { rows } = await client.query('SELECT * FROM invitation_keys WHERE key_hash = $1', [
      hashInvitationKey(key),
    ])
    if (rows.length === 0) return { ok: false, reason: 'unknown' }
    const state = stateOf(rows[0] as never)
    if (state === 'available') return { keyId: rows[0].id as string, legacy: false, ok: true }
    return { ok: false, reason: state === 'expired' ? 'expired' : state }
  }

  const consumeInvitationKey: InvitationKeyApi['consumeInvitationKey'] = async (key, username) =>
    withTransaction(async (tx) => {
      if (!isStatefulKey(key)) return { legacy: true, keyId: '', ok: true }
      // Row lock makes the single-use guarantee hold under concurrent signups.
      const { rows } = await tx.query('SELECT * FROM invitation_keys WHERE key_hash = $1 FOR UPDATE', [
        hashInvitationKey(key),
      ])
      if (rows.length === 0) return { ok: false, reason: 'unknown' }
      const row = rows[0] as Record<string, unknown>
      const state = stateOf(row as never)
      if (state !== 'available') {
        return { ok: false, reason: state === 'expired' ? 'expired' : (state as 'used' | 'revoked') }
      }
      await tx.query('UPDATE invitation_keys SET used_at = NOW(), used_by = $2 WHERE id = $1', [
        row.id,
        username,
      ])
      return { keyId: row.id as string, legacy: false, ok: true }
    })

  const pruneOldKeys: InvitationKeyApi['pruneOldKeys'] = async (days = 90) => {
    const client = await getClient()
    const { rowCount } = await client.query(
      `DELETE FROM invitation_keys
       WHERE (used_at IS NOT NULL OR revoked_at IS NOT NULL)
         AND COALESCE(used_at, revoked_at) < NOW() - ($1 || ' days')::interval`,
      [String(days)],
    )
    return rowCount ?? 0
  }

  return {
    checkInvitationKey,
    consumeInvitationKey,
    issueInvitationKey,
    listInvitationKeys,
    pruneOldKeys,
    revokeInvitationKey,
  }
}
