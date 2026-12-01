/**
 * Refresh tokens: opaque, random, stored as a SHA-256 digest.
 *
 * Design (stage 2, 拾序 client):
 *  - Access token stays the existing stateless AES token; it is short-lived by
 *    policy and the client re-mints it through /auth/refresh.
 *  - Refresh token is an opaque 32-byte random string handed to the client once.
 *    The server stores ONLY its SHA-256 digest, never the token itself.
 *  - Rotation: every successful refresh issues a new token and marks the old one
 *    used. Re-presenting a used token is refused (replay detection).
 *  - Revocation: one token, or all tokens for a user (logout everywhere).
 *
 * The table lives in the central DB because tokens are cross-device credentials,
 * not per-user data.
 */

import { createHash, randomBytes } from 'node:crypto'

import type { Queryable } from '../db/pool.ts'

export const CREATE_REFRESH_TOKENS_TABLE = `
  CREATE TABLE IF NOT EXISTS refresh_tokens (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username       VARCHAR(255) NOT NULL,
    token_hash     CHAR(64) NOT NULL UNIQUE,
    device_id      VARCHAR(255),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at     TIMESTAMPTZ NOT NULL,
    used_at        TIMESTAMPTZ,
    revoked_at     TIMESTAMPTZ
  )
`

export const CREATE_REFRESH_TOKENS_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_refresh_tokens_username ON refresh_tokens (username)',
  'CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires ON refresh_tokens (expires_at)',
]

export interface RefreshTokenRow {
  id: string
  username: string
  device_id: string | null
  expires_at: Date
  used_at: Date | null
  revoked_at: Date | null
}

export type RefreshOutcome =
  | { ok: true; token: string; username: string; deviceId: string | null }
  | { ok: false; reason: 'unknown' | 'expired' | 'used' | 'revoked' }

export const REFRESH_TTL_DAYS = 30

export const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')

export interface RefreshTokenApi {
  /** Mint a fresh refresh token; returns the plaintext once (never stored). */
  issueRefresh: (
    username: string,
    deviceId?: string | null,
    ttlDays?: number,
  ) => Promise<{ token: string; expiresAt: Date }>
  /** Validate and rotate in one transaction. Re-use of a used token fails. */
  rotate: (token: string, deviceId?: string | null) => Promise<RefreshOutcome>
  /** Revoke a single token (by plaintext). */
  revoke: (token: string) => Promise<boolean>
  /** Revoke every live token for a user (logout everywhere). */
  revokeAll: (username: string) => Promise<number>
  /** Delete expired/revoked rows older than the retention window. */
  prune: () => Promise<number>
}

export const createRefreshTokenApi = (
  getClient: () => Promise<Queryable>,
  withTransaction: <T>(fn: (tx: Queryable) => Promise<T>) => Promise<T>,
): RefreshTokenApi => {
  const issueRefresh = async (
    username: string,
    deviceId?: string | null,
    ttlDays: number = REFRESH_TTL_DAYS,
  ): Promise<{ token: string; expiresAt: Date }> => {
    const token = randomBytes(32).toString('base64url')
    const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000)
    const client = await getClient()
    await client.query(
      'INSERT INTO refresh_tokens (username, token_hash, device_id, expires_at) VALUES ($1, $2, $3, $4)',
      [username, hashToken(token), deviceId ?? null, expiresAt],
    )
    return { expiresAt, token }
  }

  const rotate = async (token: string, deviceId?: string | null): Promise<RefreshOutcome> =>
    withTransaction(async (tx) => {
      const hash = hashToken(token)
      // Lock the row so two concurrent refreshes cannot both rotate it.
      const { rows } = await tx.query<RefreshTokenRow>(
        'SELECT id, username, device_id, expires_at, used_at, revoked_at FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE',
        [hash],
      )
      const row = rows[0]
      if (!row) return { ok: false, reason: 'unknown' }
      if (row.revoked_at) return { ok: false, reason: 'revoked' }
      if (row.used_at) return { ok: false, reason: 'used' }
      if (row.expires_at.getTime() <= Date.now()) return { ok: false, reason: 'expired' }

      await tx.query('UPDATE refresh_tokens SET used_at = NOW() WHERE id = $1', [row.id])

      const next = randomBytes(32).toString('base64url')
      const nextExpiry = new Date(Date.now() + REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000)
      await tx.query(
        'INSERT INTO refresh_tokens (username, token_hash, device_id, expires_at) VALUES ($1, $2, $3, $4)',
        [row.username, hashToken(next), deviceId ?? row.device_id, nextExpiry],
      )
      return { deviceId: deviceId ?? row.device_id, ok: true, token: next, username: row.username }
    })

  const revoke = async (token: string): Promise<boolean> => {
    const client = await getClient()
    const { rowCount } = await client.query(
      'UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL',
      [hashToken(token)],
    )
    return (rowCount ?? 0) > 0
  }

  const revokeAll = async (username: string): Promise<number> => {
    const client = await getClient()
    const { rowCount } = await client.query(
      'UPDATE refresh_tokens SET revoked_at = NOW() WHERE username = $1 AND revoked_at IS NULL',
      [username],
    )
    return rowCount ?? 0
  }

  const prune = async (): Promise<number> => {
    const client = await getClient()
    const { rowCount } = await client.query(
      "DELETE FROM refresh_tokens WHERE expires_at < NOW() - INTERVAL '30 days'",
    )
    return rowCount ?? 0
  }

  return { issueRefresh, prune, revoke, revokeAll, rotate }
}
