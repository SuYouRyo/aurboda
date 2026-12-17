/**
 * User-to-user sharing: invitations and grants.
 *
 * A share target is another Aevia account. The owner sends an invitation listing
 * the data domains they are willing to share and how many days of history the
 * target may look back. Accepting it creates (or updates) an active grant; the
 * owner can narrow the domains/history or revoke at any time. Nothing is shared
 * until the invitation is accepted, and declines/cancellations/revocations are
 * kept for audit rather than deleted.
 *
 * Tables live in the central DB: like devices and refresh tokens, relationships
 * span per-user databases and must be resolvable before opening one of them.
 */

import type { Queryable } from '../db/pool.ts'

export const SHARE_DOMAINS = ['location', 'health', 'app_usage', 'events'] as const
export type ShareDomain = (typeof SHARE_DOMAINS)[number]

export const SHARE_DOMAIN_LABELS: Record<ShareDomain, string> = {
  app_usage: '应用使用摘要',
  events: '事件提醒',
  health: '健康摘要',
  location: '位置记录',
}

export const DEFAULT_HISTORY_DAYS = 30
export const MAX_HISTORY_DAYS = 3650
export const INVITATION_TTL_DAYS = 7

export const CREATE_SHARE_INVITATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS share_invitations (
    id            BIGSERIAL PRIMARY KEY,
    from_username VARCHAR(255) NOT NULL,
    to_username   VARCHAR(255) NOT NULL,
    domains       TEXT[] NOT NULL,
    history_days  INTEGER NOT NULL DEFAULT 30,
    message       TEXT,
    status        VARCHAR(16) NOT NULL DEFAULT 'pending',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    responded_at  TIMESTAMPTZ,
    expires_at    TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '7 days')
  )
`

export const CREATE_SHARE_GRANTS_TABLE = `
  CREATE TABLE IF NOT EXISTS share_grants (
    id           BIGSERIAL PRIMARY KEY,
    owner        VARCHAR(255) NOT NULL,
    grantee      VARCHAR(255) NOT NULL,
    domains      TEXT[] NOT NULL,
    history_days INTEGER NOT NULL DEFAULT 30,
    status       VARCHAR(16) NOT NULL DEFAULT 'active',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at   TIMESTAMPTZ,
    UNIQUE (owner, grantee)
  )
`

export const CREATE_SHARE_EVENTS_TABLE = `
  CREATE TABLE IF NOT EXISTS share_events (
    id          BIGSERIAL PRIMARY KEY,
    owner       VARCHAR(255) NOT NULL,
    grantee     VARCHAR(255) NOT NULL,
    title       VARCHAR(120) NOT NULL,
    body        TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    read_at     TIMESTAMPTZ
  )
`

export const CREATE_SHARING_INDEXES = [
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_share_invitations_pending ON share_invitations (from_username, to_username) WHERE status = 'pending'",
  'CREATE INDEX IF NOT EXISTS idx_share_invitations_to ON share_invitations (to_username, status)',
  'CREATE INDEX IF NOT EXISTS idx_share_invitations_from ON share_invitations (from_username, status)',
  'CREATE INDEX IF NOT EXISTS idx_share_grants_owner ON share_grants (owner, status)',
  'CREATE INDEX IF NOT EXISTS idx_share_grants_grantee ON share_grants (grantee, status)',
  'CREATE INDEX IF NOT EXISTS idx_share_events_grantee ON share_events (grantee, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_share_events_owner ON share_events (owner, created_at DESC)',
]

export type InvitationStatus = 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired'
export type GrantStatus = 'active' | 'revoked'

export interface ShareInvitation {
  id: string
  from_username: string
  to_username: string
  domains: ShareDomain[]
  history_days: number
  message: string | null
  status: InvitationStatus
  created_at: Date
  responded_at: Date | null
  expires_at: Date
}

export interface ShareGrant {
  id: string
  owner: string
  grantee: string
  domains: ShareDomain[]
  history_days: number
  status: GrantStatus
  created_at: Date
  updated_at: Date
  revoked_at: Date | null
}

export type SharingOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false
      reason:
        | 'not_found'
        | 'forbidden'
        | 'not_pending'
        | 'expired'
        | 'duplicate'
        | 'invalid_domains'
        | 'invalid_history_days'
        | 'self'
    }

export interface ShareEvent {
  id: string
  owner: string
  grantee: string
  title: string
  body: string | null
  created_at: Date
  read_at: Date | null
}

export interface SharingApi {
  createEvent: (
    owner: string,
    grantee: string,
    title: string,
    body?: string | null,
  ) => Promise<SharingOutcome<ShareEvent>>
  listEvents: (username: string) => Promise<{ received: ShareEvent[]; sent: ShareEvent[] }>
  markEventRead: (id: string, grantee: string) => Promise<SharingOutcome<ShareEvent>>
  createInvitation: (
    fromUsername: string,
    toUsername: string,
    domains: string[],
    historyDays: number,
    message?: string | null,
  ) => Promise<SharingOutcome<ShareInvitation>>
  listInvitations: (username: string) => Promise<{ incoming: ShareInvitation[]; outgoing: ShareInvitation[] }>
  respondInvitation: (
    id: string,
    username: string,
    action: 'accept' | 'decline',
  ) => Promise<SharingOutcome<{ invitation: ShareInvitation; grant?: ShareGrant }>>
  cancelInvitation: (id: string, username: string) => Promise<SharingOutcome<ShareInvitation>>
  listGrants: (username: string) => Promise<{ incoming: ShareGrant[]; outgoing: ShareGrant[] }>
  updateGrant: (
    id: string,
    owner: string,
    fields: { domains?: string[]; history_days?: number },
  ) => Promise<SharingOutcome<ShareGrant>>
  revokeGrant: (id: string, owner: string) => Promise<SharingOutcome<ShareGrant>>
  getActiveGrant: (owner: string, grantee: string) => Promise<ShareGrant | null>
}

export const normalizeDomains = (domains: unknown): ShareDomain[] | null => {
  if (!Array.isArray(domains) || domains.length === 0) return null
  const out: ShareDomain[] = []
  for (const raw of domains) {
    if (typeof raw !== 'string' || !(SHARE_DOMAINS as readonly string[]).includes(raw)) return null
    if (!(out as string[]).includes(raw)) out.push(raw as ShareDomain)
  }
  return out
}

export const isValidHistoryDays = (days: unknown): days is number =>
  typeof days === 'number' && Number.isInteger(days) && days >= 1 && days <= MAX_HISTORY_DAYS

const toDomains = (value: unknown): ShareDomain[] => {
  if (!Array.isArray(value)) return []
  return value.filter((d): d is ShareDomain => typeof d === 'string' && (SHARE_DOMAINS as readonly string[]).includes(d))
}

const mapInvitation = (row: Record<string, unknown>): ShareInvitation => ({
  created_at: row.created_at as Date,
  domains: toDomains(row.domains),
  expires_at: row.expires_at as Date,
  from_username: row.from_username as string,
  history_days: Number(row.history_days),
  id: String(row.id),
  message: (row.message as string | null) ?? null,
  responded_at: (row.responded_at as Date | null) ?? null,
  status: (row.effective_status ?? row.status) as InvitationStatus,
  to_username: row.to_username as string,
})

const mapEvent = (row: Record<string, unknown>): ShareEvent => ({
  body: (row.body as string | null) ?? null,
  created_at: row.created_at as Date,
  grantee: row.grantee as string,
  id: String(row.id),
  owner: row.owner as string,
  read_at: (row.read_at as Date | null) ?? null,
  title: row.title as string,
})

const mapGrant = (row: Record<string, unknown>): ShareGrant => ({
  created_at: row.created_at as Date,
  domains: toDomains(row.domains),
  grantee: row.grantee as string,
  history_days: Number(row.history_days),
  id: String(row.id),
  owner: row.owner as string,
  revoked_at: (row.revoked_at as Date | null) ?? null,
  status: row.status as GrantStatus,
  updated_at: row.updated_at as Date,
})

const INVITATION_SELECT = `
  SELECT *,
    CASE WHEN status = 'pending' AND expires_at < NOW() THEN 'expired' ELSE status END AS effective_status
  FROM share_invitations
`

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505'

export const createSharingApi = (
  getClient: () => Promise<Queryable>,
  withTransaction: <T>(fn: (tx: Queryable) => Promise<T>) => Promise<T>,
): SharingApi => {
  const createInvitation: SharingApi['createInvitation'] = async (
    fromUsername,
    toUsername,
    rawDomains,
    historyDays,
    message = null,
  ) => {
    if (fromUsername === toUsername) return { ok: false, reason: 'self' }
    const domains = normalizeDomains(rawDomains)
    if (!domains) return { ok: false, reason: 'invalid_domains' }
    if (!isValidHistoryDays(historyDays)) return { ok: false, reason: 'invalid_history_days' }
    const client = await getClient()
    try {
      const { rows } = await client.query(
        `INSERT INTO share_invitations (from_username, to_username, domains, history_days, message, expires_at)
         VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(days => $6))
         RETURNING *, status AS effective_status`,
        [fromUsername, toUsername, domains, historyDays, message, INVITATION_TTL_DAYS],
      )
      return { ok: true, value: mapInvitation(rows[0]) }
    } catch (err) {
      if (isUniqueViolation(err)) return { ok: false, reason: 'duplicate' }
      throw err
    }
  }

  const listInvitations: SharingApi['listInvitations'] = async (username) => {
    const client = await getClient()
    const incoming = await client.query(
      `${INVITATION_SELECT} WHERE to_username = $1 ORDER BY created_at DESC LIMIT 100`,
      [username],
    )
    const outgoing = await client.query(
      `${INVITATION_SELECT} WHERE from_username = $1 ORDER BY created_at DESC LIMIT 100`,
      [username],
    )
    return {
      incoming: incoming.rows.map(mapInvitation),
      outgoing: outgoing.rows.map(mapInvitation),
    }
  }

  const respondInvitation: SharingApi['respondInvitation'] = async (id, username, action) =>
    withTransaction(async (tx) => {
      const { rows } = await tx.query(
        `${INVITATION_SELECT} WHERE id = $1 FOR UPDATE`,
        [id],
      )
      if (rows.length === 0) return { ok: false, reason: 'not_found' }
      const invitation = mapInvitation(rows[0])
      if (invitation.to_username !== username) return { ok: false, reason: 'forbidden' }
      if (invitation.status === 'expired') return { ok: false, reason: 'expired' }
      if (invitation.status !== 'pending') return { ok: false, reason: 'not_pending' }

      if (action === 'decline') {
        const updated = await tx.query(
          `UPDATE share_invitations SET status = 'declined', responded_at = NOW()
           WHERE id = $1 RETURNING *, status AS effective_status`,
          [id],
        )
        return { ok: true, value: { invitation: mapInvitation(updated.rows[0]) } }
      }

      const updated = await tx.query(
        `UPDATE share_invitations SET status = 'accepted', responded_at = NOW()
         WHERE id = $1 RETURNING *, status AS effective_status`,
        [id],
      )
      const grant = await tx.query(
        `INSERT INTO share_grants (owner, grantee, domains, history_days)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (owner, grantee) DO UPDATE
           SET domains = EXCLUDED.domains,
               history_days = EXCLUDED.history_days,
               status = 'active',
               revoked_at = NULL,
               updated_at = NOW()
         RETURNING *`,
        [invitation.from_username, invitation.to_username, invitation.domains, invitation.history_days],
      )
      return {
        ok: true,
        value: { grant: mapGrant(grant.rows[0]), invitation: mapInvitation(updated.rows[0]) },
      }
    })

  const cancelInvitation: SharingApi['cancelInvitation'] = async (id, username) => {
    const client = await getClient()
    const { rows: found } = await client.query(`${INVITATION_SELECT} WHERE id = $1`, [id])
    if (found.length === 0) return { ok: false, reason: 'not_found' }
    const invitation = mapInvitation(found[0])
    if (invitation.from_username !== username) return { ok: false, reason: 'forbidden' }
    if (invitation.status !== 'pending') return { ok: false, reason: 'not_pending' }
    const { rows } = await client.query(
      `UPDATE share_invitations SET status = 'cancelled', responded_at = NOW()
       WHERE id = $1 RETURNING *, status AS effective_status`,
      [id],
    )
    return { ok: true, value: mapInvitation(rows[0]) }
  }

  const listGrants: SharingApi['listGrants'] = async (username) => {
    const client = await getClient()
    const outgoing = await client.query(
      `SELECT * FROM share_grants WHERE owner = $1 AND status = 'active' ORDER BY updated_at DESC`,
      [username],
    )
    const incoming = await client.query(
      `SELECT * FROM share_grants WHERE grantee = $1 AND status = 'active' ORDER BY updated_at DESC`,
      [username],
    )
    return {
      incoming: incoming.rows.map(mapGrant),
      outgoing: outgoing.rows.map(mapGrant),
    }
  }

  const updateGrant: SharingApi['updateGrant'] = async (id, owner, fields) => {
    const client = await getClient()
    const { rows: found } = await client.query('SELECT * FROM share_grants WHERE id = $1', [id])
    if (found.length === 0) return { ok: false, reason: 'not_found' }
    const grant = mapGrant(found[0])
    if (grant.owner !== owner) return { ok: false, reason: 'forbidden' }
    if (grant.status !== 'active') return { ok: false, reason: 'not_found' }

    let domains = grant.domains
    if (fields.domains !== undefined) {
      const normalized = normalizeDomains(fields.domains)
      if (!normalized) return { ok: false, reason: 'invalid_domains' }
      domains = normalized
    }
    let historyDays = grant.history_days
    if (fields.history_days !== undefined) {
      if (!isValidHistoryDays(fields.history_days)) return { ok: false, reason: 'invalid_history_days' }
      historyDays = fields.history_days
    }
    const { rows } = await client.query(
      `UPDATE share_grants SET domains = $1, history_days = $2, updated_at = NOW()
       WHERE id = $3 RETURNING *`,
      [domains, historyDays, id],
    )
    return { ok: true, value: mapGrant(rows[0]) }
  }

  const revokeGrant: SharingApi['revokeGrant'] = async (id, owner) => {
    const client = await getClient()
    const { rows: found } = await client.query('SELECT * FROM share_grants WHERE id = $1', [id])
    if (found.length === 0) return { ok: false, reason: 'not_found' }
    const grant = mapGrant(found[0])
    if (grant.owner !== owner) return { ok: false, reason: 'forbidden' }
    if (grant.status !== 'active') return { ok: false, reason: 'not_found' }
    const { rows } = await client.query(
      `UPDATE share_grants SET status = 'revoked', revoked_at = NOW(), updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [id],
    )
    return { ok: true, value: mapGrant(rows[0]) }
  }

  const getActiveGrant: SharingApi['getActiveGrant'] = async (owner, grantee) => {
    const client = await getClient()
    const { rows } = await client.query(
      `SELECT * FROM share_grants WHERE owner = $1 AND grantee = $2 AND status = 'active'`,
      [owner, grantee],
    )
    return rows.length === 0 ? null : mapGrant(rows[0])
  }

  const createEvent: SharingApi['createEvent'] = async (owner, grantee, title, body = null) => {
    const client = await getClient()
    const { rows: grants } = await client.query(
      `SELECT * FROM share_grants WHERE owner = $1 AND grantee = $2 AND status = 'active'`,
      [owner, grantee],
    )
    if (grants.length === 0) return { ok: false, reason: 'forbidden' }
    const grant = mapGrant(grants[0])
    if (!grant.domains.includes('events')) return { ok: false, reason: 'forbidden' }
    const { rows } = await client.query(
      `INSERT INTO share_events (owner, grantee, title, body) VALUES ($1, $2, $3, $4) RETURNING *`,
      [owner, grantee, title, body],
    )
    return { ok: true, value: mapEvent(rows[0]) }
  }

  const listEvents: SharingApi['listEvents'] = async (username) => {
    const client = await getClient()
    const received = await client.query(
      `SELECT e.* FROM share_events e
       JOIN share_grants g ON g.owner = e.owner AND g.grantee = e.grantee
       WHERE e.grantee = $1 AND g.status = 'active' AND 'events' = ANY(g.domains)
       ORDER BY e.created_at DESC LIMIT 100`,
      [username],
    )
    const sent = await client.query(
      'SELECT * FROM share_events WHERE owner = $1 ORDER BY created_at DESC LIMIT 100',
      [username],
    )
    return { received: received.rows.map(mapEvent), sent: sent.rows.map(mapEvent) }
  }

  const markEventRead: SharingApi['markEventRead'] = async (id, username) => {
    const client = await getClient()
    const { rows: found } = await client.query('SELECT * FROM share_events WHERE id = $1', [id])
    if (found.length === 0) return { ok: false, reason: 'not_found' }
    const event = mapEvent(found[0])
    if (event.grantee !== username) return { ok: false, reason: 'forbidden' }
    if (event.read_at) return { ok: true, value: event }
    const { rows } = await client.query(
      'UPDATE share_events SET read_at = NOW() WHERE id = $1 RETURNING *',
      [id],
    )
    return { ok: true, value: mapEvent(rows[0]) }
  }

  return {
    cancelInvitation,
    createEvent,
    createInvitation,
    getActiveGrant,
    listEvents,
    listGrants,
    listInvitations,
    markEventRead,
    respondInvitation,
    revokeGrant,
    updateGrant,
  }
}