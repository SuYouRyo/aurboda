/**
 * REST surface for user-to-user sharing (invitations + grants).
 *
 * Mounted at the root of the authenticated API alongside /devices. Every route
 * requires the same Bearer token; the caller's username is the only identity
 * that may create invitations as themselves, respond to their own incoming
 * invitations, or change grants they own.
 */

import type { AnyMiddleware, TypedRouter } from '../typed-router.ts'
import type { ShareEvent, ShareGrant, ShareInvitation, SharingApi, SharingOutcome } from '../services/sharing.ts'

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
): { ok: true; toUsername: string; title: string; eventBody: string | null } | { ok: false; error: string } => {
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

const unavailable = (
  res: { status: (n: number) => { json: (b: Record<string, unknown>) => unknown } },
): void => {
  res.status(503).json({ error: 'sharing is not configured', success: false })
}

export const createSharingRouter = ({ authMiddleware, sharing, userExists }: SharingRouteDeps): TypedRouter => {
  const router = typedRouter()

  router.get<Record<string, never>, Record<string, unknown>>('/sharing/domains', authMiddleware, (_req, res) => {
    res.json({
      default_history_days: DEFAULT_HISTORY_DAYS,
      domains: SHARE_DOMAINS.map((id) => ({ id, label: SHARE_DOMAIN_LABELS[id] })),
      success: true,
    })
  })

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
        const outcome = await sharing.createEvent(req.user ?? '', input.toUsername, input.title, input.eventBody)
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

  return router
}