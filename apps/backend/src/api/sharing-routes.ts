/**
 * REST surface for user-to-user sharing (invitations + grants).
 *
 * Mounted at the root of the authenticated API alongside /devices. Every route
 * requires the same Bearer token; the caller's username is the only identity
 * that may create invitations as themselves, respond to their own incoming
 * invitations, or change grants they own.
 */

import type {
  ShareEvent,
  ShareGrant,
  ShareInvitation,
  SharingApi,
  SharingOutcome,
} from '../services/sharing.ts'
import type { AnyMiddleware, TypedRouter } from '../typed-router.ts'

import { query } from '../db/connection.ts'
import { isValidUsername } from '../services/account-signup.ts'
import {
  DEFAULT_HISTORY_DAYS,
  isValidHistoryDays,
  SHARE_DOMAINS,
  SHARE_DOMAIN_LABELS,
} from '../services/sharing.ts'
import { typedRouter } from '../typed-router.ts'

export interface SharingRouteDeps {
  authMiddleware: AnyMiddleware
  sharing?: SharingApi
  /** Optional account existence check; when provided, unknown targets get 404. */
  userExists?: (username: string) => Promise<boolean>
}

const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 })

const serializeInvitation = (i: ShareInvitation) => ({
  ...i,
  created_at: i.created_at.toISOString(),
  expires_at: i.expires_at.toISOString(),
  responded_at: i.responded_at ? i.responded_at.toISOString() : null,
})

const serializeGrant = (g: ShareGrant) => ({
  ...g,
  created_at: g.created_at.toISOString(),
  revoked_at: g.revoked_at ? g.revoked_at.toISOString() : null,
  updated_at: g.updated_at.toISOString(),
})

const serializeEvent = (e: ShareEvent) => ({
  ...e,
  created_at: e.created_at.toISOString(),
  read_at: e.read_at ? e.read_at.toISOString() : null,
})

const failureStatus = (outcome: Extract<SharingOutcome<unknown>, { ok: false }>): number => {
  switch (outcome.reason) {
    case 'not_found':
      return 404
    case 'forbidden':
      return 403
    case 'duplicate':
      return 409
    case 'expired':
      return 410
    default:
      return 400
  }
}

interface InvitationInput {
  toUsername: string
  domains: string[]
  historyDays: number
  message: string | null
}

const parseInvitationInput = (
  fromUsername: string,
  body: Record<string, unknown>,
): InvitationInput | { status: number; error: string } => {
  const toUsername = typeof body.to_username === 'string' ? body.to_username.trim() : ''
  if (!isValidUsername(toUsername)) {
    return { error: 'to_username must be a valid username', status: 400 }
  }
  if (toUsername === fromUsername) return { error: 'cannot invite yourself', status: 400 }
  const domains = body.domains
  if (!Array.isArray(domains) || domains.length === 0) {
    return { error: 'domains must be a non-empty array', status: 400 }
  }
  const historyDays = body.history_days === undefined ? DEFAULT_HISTORY_DAYS : body.history_days
  if (!isValidHistoryDays(historyDays)) {
    return { error: 'history_days must be an integer between 1 and 3650', status: 400 }
  }
  let message: string | null = null
  if (body.message !== undefined && body.message !== null) {
    if (typeof body.message !== 'string' || body.message.length > 500) {
      return { error: 'message must be a string of at most 500 characters', status: 400 }
    }
    message = body.message.trim() || null
  }
  return { domains: domains as string[], historyDays, message, toUsername }
}

const parseEventInput = (
  body: Record<string, unknown>,
):
  | { ok: true; toUsername: string; title: string; eventBody: string | null }
  | { ok: false; error: string } => {
  const toUsername = typeof body.to_username === 'string' ? body.to_username.trim() : ''
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  if (!isValidUsername(toUsername)) return { error: 'to_username must be a valid username', ok: false }
  if (title.length === 0 || title.length > 120) return { error: 'title must be 1-120 characters', ok: false }
  let eventBody: string | null = null
  if (body.body !== undefined && body.body !== null) {
    if (typeof body.body !== 'string' || body.body.length > 500) {
      return { error: 'body must be a string of at most 500 characters', ok: false }
    }
    eventBody = body.body.trim() || null
  }
  return { eventBody, ok: true, title, toUsername }
}

const unavailable = (res: {
  status: (n: number) => { json: (b: Record<string, unknown>) => unknown }
}): void => {
  res.status(503).json({ error: 'sharing is not configured', success: false })
}

export const createSharingRouter = ({
  authMiddleware,
  sharing,
  userExists,
}: SharingRouteDeps): TypedRouter => {
  const router = typedRouter()

  router.get<Record<string, never>, Record<string, unknown>>(
    '/sharing/domains',
    authMiddleware,
    (_req, res) => {
      res.json({
        default_history_days: DEFAULT_HISTORY_DAYS,
        domains: SHARE_DOMAINS.map((id) => ({ id, label: SHARE_DOMAIN_LABELS[id] })),
        success: true,
      })
    },
  )

  router.get<Record<string, never>, Record<string, unknown>>(
    '/sharing/invitations',
    authMiddleware,
    async (req, res, next) => {
      if (!sharing) return unavailable(res)
      try {
        const { incoming, outgoing } = await sharing.listInvitations(req.user ?? '')
        res.json({
          incoming: incoming.map(serializeInvitation),
          outgoing: outgoing.map(serializeInvitation),
          success: true,
        })
      } catch (err) {
        next(err)
      }
    },
  )

  router.post<Record<string, never>, Record<string, unknown>>(
    '/sharing/invitations',
    authMiddleware,
    async (req, res, next) => {
      if (!sharing) return unavailable(res)
      try {
        const fromUsername = req.user ?? ''
        const input = parseInvitationInput(fromUsername, (req.body ?? {}) as Record<string, unknown>)
        if ('error' in input) {
          res.status(input.status).json({ error: input.error, success: false })
          return
        }
        if (userExists && !(await userExists(input.toUsername))) {
          res.status(404).json({ error: 'target account not found', success: false })
          return
        }
        const outcome = await sharing.createInvitation(
          fromUsername,
          input.toUsername,
          input.domains,
          input.historyDays,
          input.message,
        )
        if (!outcome.ok) {
          res.status(failureStatus(outcome)).json({ error: outcome.reason, success: false })
          return
        }
        res.json({ invitation: serializeInvitation(outcome.value), success: true })
      } catch (err) {
        next(err)
      }
    },
  )

  for (const action of ['accept', 'decline'] as const) {
    router.post<Record<string, string>, Record<string, unknown>>(
      `/sharing/invitations/:id/${action}`,
      authMiddleware,
      async (req, res, next) => {
        if (!sharing) return unavailable(res)
        try {
          const outcome = await sharing.respondInvitation(String(req.params.id), req.user ?? '', action)
          if (!outcome.ok) {
            res.status(failureStatus(outcome)).json({ error: outcome.reason, success: false })
            return
          }
          res.json({
            ...(outcome.value.grant ? { grant: serializeGrant(outcome.value.grant) } : {}),
            invitation: serializeInvitation(outcome.value.invitation),
            success: true,
          })
        } catch (err) {
          next(err)
        }
      },
    )
  }

  router.delete<Record<string, string>, Record<string, unknown>>(
    '/sharing/invitations/:id',
    authMiddleware,
    async (req, res, next) => {
      if (!sharing) return unavailable(res)
      try {
        const outcome = await sharing.cancelInvitation(String(req.params.id), req.user ?? '')
        if (!outcome.ok) {
          res.status(failureStatus(outcome)).json({ error: outcome.reason, success: false })
          return
        }
        res.json({ invitation: serializeInvitation(outcome.value), success: true })
      } catch (err) {
        next(err)
      }
    },
  )

  router.get<Record<string, never>, Record<string, unknown>>(
    '/sharing/grants',
    authMiddleware,
    async (req, res, next) => {
      if (!sharing) return unavailable(res)
      try {
        const { incoming, outgoing } = await sharing.listGrants(req.user ?? '')
        res.json({
          incoming: incoming.map(serializeGrant),
          outgoing: outgoing.map(serializeGrant),
          success: true,
        })
      } catch (err) {
        next(err)
      }
    },
  )

  router.patch<Record<string, string>, Record<string, unknown>>(
    '/sharing/grants/:id',
    authMiddleware,
    async (req, res, next) => {
      if (!sharing) return unavailable(res)
      try {
        const body = (req.body ?? {}) as Record<string, unknown>
        const fields: { domains?: string[]; history_days?: number } = {}
        if (body.domains !== undefined) {
          if (!Array.isArray(body.domains) || body.domains.length === 0) {
            next(badRequest('domains must be a non-empty array'))
            return
          }
          fields.domains = body.domains as string[]
        }
        if (body.history_days !== undefined) {
          if (!isValidHistoryDays(body.history_days)) {
            next(badRequest('history_days must be an integer between 1 and 3650'))
            return
          }
          fields.history_days = body.history_days
        }
        if (fields.domains === undefined && fields.history_days === undefined) {
          next(badRequest('no updatable fields provided'))
          return
        }
        const outcome = await sharing.updateGrant(String(req.params.id), req.user ?? '', fields)
        if (!outcome.ok) {
          res.status(failureStatus(outcome)).json({ error: outcome.reason, success: false })
          return
        }
        res.json({ grant: serializeGrant(outcome.value), success: true })
      } catch (err) {
        next(err)
      }
    },
  )

  router.delete<Record<string, string>, Record<string, unknown>>(
    '/sharing/grants/:id',
    authMiddleware,
    async (req, res, next) => {
      if (!sharing) return unavailable(res)
      try {
        const outcome = await sharing.revokeGrant(String(req.params.id), req.user ?? '')
        if (!outcome.ok) {
          res.status(failureStatus(outcome)).json({ error: outcome.reason, success: false })
          return
        }
        res.json({ grant: serializeGrant(outcome.value), success: true })
      } catch (err) {
        next(err)
      }
    },
  )

  router.get<Record<string, never>, Record<string, unknown>>(
    '/sharing/events',
    authMiddleware,
    async (req, res, next) => {
      if (!sharing) return unavailable(res)
      try {
        const { received, sent } = await sharing.listEvents(req.user ?? '')
        res.json({
          received: received.map(serializeEvent),
          sent: sent.map(serializeEvent),
          success: true,
        })
      } catch (err) {
        next(err)
      }
    },
  )

  router.post<Record<string, never>, Record<string, unknown>>(
    '/sharing/events',
    authMiddleware,
    async (req, res, next) => {
      if (!sharing) return unavailable(res)
      try {
        const input = parseEventInput((req.body ?? {}) as Record<string, unknown>)
        if (!input.ok) {
          res.status(400).json({ error: input.error, success: false })
          return
        }
        const outcome = await sharing.createEvent(
          req.user ?? '',
          input.toUsername,
          input.title,
          input.eventBody,
        )
        if (!outcome.ok) {
          res.status(failureStatus(outcome)).json({
            error: outcome.reason === 'forbidden' ? 'no active events grant for this user' : outcome.reason,
            success: false,
          })
          return
        }
        res.json({ event: serializeEvent(outcome.value), success: true })
      } catch (err) {
        next(err)
      }
    },
  )

  router.post<Record<string, string>, Record<string, unknown>>(
    '/sharing/events/:id/read',
    authMiddleware,
    async (req, res, next) => {
      if (!sharing) return unavailable(res)
      try {
        const outcome = await sharing.markEventRead(String(req.params.id), req.user ?? '')
        if (!outcome.ok) {
          res.status(failureStatus(outcome)).json({ error: outcome.reason, success: false })
          return
        }
        res.json({ event: serializeEvent(outcome.value), success: true })
      } catch (err) {
        next(err)
      }
    },
  )

  /**
   * 授权摘要：被授权方读取授权方在授权域与历史窗口内的真实汇总。
   * 只返回聚合数字（不返回原始记录），且只覆盖 grant.domains 里包含的域；
   * 没有数据的指标返回 null 而不是 0，由客户端如实显示空态。
   */
  router.get<Record<string, string>, Record<string, unknown>>(
    '/sharing/summary/:owner',
    authMiddleware,
    // oxlint-disable-next-line eslint/complexity -- route dispatches sharing domains with explicit validation
    async (req, res, next) => {
      if (!sharing) return unavailable(res)
      try {
        const owner = String(req.params.owner ?? '').trim()
        const me = req.user ?? ''
        if (!isValidUsername(owner) || owner === me) {
          res.status(400).json({ error: 'invalid owner', success: false })
          return
        }
        const grant = await sharing.getActiveGrant(owner, me)
        if (!grant) {
          res.status(403).json({ error: 'no_active_grant', success: false })
          return
        }
        const since = new Date(Date.now() - grant.history_days * 24 * 60 * 60 * 1000)
        let location: Record<string, unknown> | null = null
        let health: Record<string, unknown> | null = null
        let appUsage: Record<string, unknown> | null = null

        if (grant.domains.includes('location')) {
          const { rows } = await query(
            owner,
            `SELECT count(*)::int AS stays,
                    coalesce(sum(extract(epoch FROM (end_time - start_time))), 0)::bigint AS stay_seconds,
                    max(end_time) AS last_at
               FROM location_stays
              WHERE start_time >= $1`,
            [since],
          )
          const row = rows[0] ?? {}
          location = {
            last_at: row.last_at ? new Date(row.last_at as string).toISOString() : null,
            stay_seconds: Number(row.stay_seconds ?? 0),
            stays: Number(row.stays ?? 0),
          }
        }

        if (grant.domains.includes('health')) {
          const { rows } = await query(
            owner,
            `SELECT metric,
                    count(*)::int AS samples,
                    count(DISTINCT (time AT TIME ZONE 'Asia/Shanghai')::date)::int AS days_with_data,
                    avg(value)::float8 AS avg_value,
                    min(value)::float8 AS min_value,
                    max(value)::float8 AS max_value,
                    max(time) AS last_at
               FROM time_series
              WHERE metric = ANY($1)
                AND time >= $2
                AND deleted_at IS NULL
              GROUP BY metric
              ORDER BY metric`,
            [['steps', 'heart_rate', 'calories_active'], since],
          )
          const metrics = (rows as Record<string, unknown>[]).map((r) => ({
            avg_value: Number(r.avg_value ?? 0),
            days_with_data: Number(r.days_with_data ?? 0),
            last_at: r.last_at ? new Date(r.last_at as string).toISOString() : null,
            max_value: Number(r.max_value ?? 0),
            metric: String(r.metric),
            min_value: Number(r.min_value ?? 0),
            samples: Number(r.samples ?? 0),
          }))
          const latest = metrics.reduce<string | null>((acc, m) => {
            if (!m.last_at) return acc
            return !acc || m.last_at > acc ? m.last_at : acc
          }, null)
          health = { last_at: latest, metrics }
        }

        if (grant.domains.includes('app_usage')) {
          const { rows } = await query(
            owner,
            `SELECT count(DISTINCT nullif(coalesce(title, ''), ''))::int AS apps,
                    coalesce(sum(duration_sec), 0)::bigint AS seconds,
                    max(end_time) AS last_at
               FROM productivity
              WHERE start_time >= $1
                AND deleted_at IS NULL`,
            [since],
          )
          const row = rows[0] ?? {}
          appUsage = {
            apps: Number(row.apps ?? 0),
            last_at: row.last_at ? new Date(row.last_at as string).toISOString() : null,
            seconds: Number(row.seconds ?? 0),
          }
        }

        res.json({
          app_usage: appUsage,
          domains: grant.domains,
          granted_at: grant.created_at.toISOString(),
          health,
          history_days: grant.history_days,
          location,
          owner,
          success: true,
        })
      } catch (err) {
        next(err)
      }
    },
  )

  return router
}
