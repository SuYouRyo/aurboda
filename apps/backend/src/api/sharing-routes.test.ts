import type { RequestHandler } from 'express'

import express from 'express'
import supertest from 'supertest'
import { describe, expect, test } from 'vitest'

import { createAuth } from '../auth.ts'
import { createSharingRouter } from './sharing-routes.ts'

const SECRET = 'b'.repeat(32)

const buildApp = (sharing: unknown, userExists?: (u: string) => Promise<boolean>) => {
  const auth = createAuth(SECRET)
  const authMiddleware: RequestHandler = (req, _res, next) => {
    const header = req.headers.authorization
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return next(Object.assign(new Error('unauthorized'), { status: 401 }))
    }
    try {
      req.user = auth.getUsernameFromToken(header.slice('Bearer '.length))
      next()
    } catch {
      next(Object.assign(new Error('unauthorized'), { status: 401 }))
    }
  }
  const app = express()
  app.use(express.json())
  app.use(createSharingRouter({ authMiddleware, sharing: sharing as never, userExists }) as never)
  app.use(
    (
      err: Error & { status?: number },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.status(err.status ?? 500).json({ error: err.message, success: false })
    },
  )
  return { app, auth }
}

const invitation = (overrides: Record<string, unknown> = {}) => ({
  created_at: new Date('2026-12-17T01:00:00.000Z'),
  domains: ['location', 'health'],
  expires_at: new Date('2026-12-24T01:00:00.000Z'),
  from_username: 'alice',
  history_days: 30,
  id: '1',
  message: null,
  responded_at: null,
  status: 'pending',
  to_username: 'bob',
  ...overrides,
})

describe('Sharing routes', () => {
  test('GET /sharing/domains lists the four shareable domains', async () => {
    const { app, auth } = buildApp({})
    const res = await supertest(app)
      .get('/sharing/domains')
      .set('Authorization', `Bearer ${auth.createToken('alice')}`)
    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.domains.map((d: { id: string }) => d.id)).toEqual([
      'location',
      'health',
      'app_usage',
      'events',
    ])
  })

  test('without a token the sharing API is refused', async () => {
    const { app } = buildApp({})
    const res = await supertest(app).get('/sharing/invitations')
    expect(res.status).toBe(401)
  })

  test('GET /sharing/invitations returns incoming and outgoing lists with ISO dates', async () => {
    const sharing = {
      listInvitations: async () => ({ incoming: [invitation()], outgoing: [] }),
    }
    const { app, auth } = buildApp(sharing)
    const res = await supertest(app)
      .get('/sharing/invitations')
      .set('Authorization', `Bearer ${auth.createToken('bob')}`)
    expect(res.status).toBe(200)
    expect(res.body.incoming[0].created_at).toBe('2026-12-17T01:00:00.000Z')
    expect(res.body.outgoing).toEqual([])
  })

  test('POST /sharing/invitations validates self-invite, unknown target and domain array', async () => {
    const sharing = {
      createInvitation: async () => ({ ok: true, value: invitation() }),
    }
    const { app, auth } = buildApp(sharing, async () => false)
    const alice = auth.createToken('alice')

    const self = await supertest(app)
      .post('/sharing/invitations')
      .set('Authorization', `Bearer ${alice}`)
      .send({ to_username: 'alice', domains: ['location'] })
    expect(self.status).toBe(400)

    const unknown = await supertest(app)
      .post('/sharing/invitations')
      .set('Authorization', `Bearer ${alice}`)
      .send({ to_username: 'bob', domains: ['location'] })
    expect(unknown.status).toBe(404)

    const empty = await supertest(app)
      .post('/sharing/invitations')
      .set('Authorization', `Bearer ${alice}`)
      .send({ to_username: 'bob', domains: [] })
    expect(empty.status).toBe(400)

    const badDays = await supertest(app)
      .post('/sharing/invitations')
      .set('Authorization', `Bearer ${alice}`)
      .send({ to_username: 'bob', domains: ['location'], history_days: 0 })
    expect(badDays.status).toBe(400)
  })

  test('POST /sharing/invitations maps duplicate to 409', async () => {
    const sharing = {
      createInvitation: async () => ({ ok: false, reason: 'duplicate' }),
    }
    const { app, auth } = buildApp(sharing, async () => true)
    const res = await supertest(app)
      .post('/sharing/invitations')
      .set('Authorization', `Bearer ${auth.createToken('alice')}`)
      .send({ to_username: 'bob', domains: ['location'] })
    expect(res.status).toBe(409)
  })

  test('accept returns the created grant and maps expired invitations to 410', async () => {
    const sharing = {
      respondInvitation: async (_id: string, _user: string, action: string) =>
        action === 'accept'
          ? {
              ok: true,
              value: {
                grant: {
                  created_at: new Date('2026-12-17T02:00:00.000Z'),
                  domains: ['location'],
                  grantee: 'bob',
                  history_days: 30,
                  id: '2',
                  owner: 'alice',
                  revoked_at: null,
                  status: 'active',
                  updated_at: new Date('2026-12-17T02:00:00.000Z'),
                },
                invitation: invitation({ status: 'accepted' }),
              },
            }
          : { ok: false, reason: 'expired' },
    }
    const { app, auth } = buildApp(sharing)
    const bob = auth.createToken('bob')

    const ok = await supertest(app)
      .post('/sharing/invitations/1/accept')
      .set('Authorization', `Bearer ${bob}`)
      .send({})
    expect(ok.status).toBe(200)
    expect(ok.body.grant.owner).toBe('alice')

    const expired = await supertest(app)
      .post('/sharing/invitations/1/decline')
      .set('Authorization', `Bearer ${bob}`)
      .send({})
    expect(expired.status).toBe(410)
  })

  test('POST /sharing/events sends only with an active events grant and lists ISO dates', async () => {
    const created = {
      body: '记得带伞',
      created_at: new Date('2026-12-17T03:00:00.000Z'),
      grantee: 'bob',
      id: '9',
      owner: 'alice',
      read_at: null,
      title: '提醒',
    }
    const sharing = {
      createEvent: async (_owner: string, grantee: string) =>
        grantee === 'bob' ? { ok: true, value: created } : { ok: false, reason: 'forbidden' },
      listEvents: async () => ({ received: [created], sent: [] }),
      markEventRead: async (_id: string, user: string) =>
        user === 'bob'
          ? { ok: true, value: { ...created, read_at: new Date('2026-12-17T03:05:00.000Z') } }
          : { ok: false, reason: 'forbidden' },
    }
    const { app, auth } = buildApp(sharing)
    const alice = auth.createToken('alice')
    const bob = auth.createToken('bob')

    const ok = await supertest(app)
      .post('/sharing/events')
      .set('Authorization', `Bearer ${alice}`)
      .send({ to_username: 'bob', title: '提醒', body: '记得带伞' })
    expect(ok.status).toBe(200)
    expect(ok.body.event.created_at).toBe('2026-12-17T03:00:00.000Z')

    const noGrant = await supertest(app)
      .post('/sharing/events')
      .set('Authorization', `Bearer ${alice}`)
      .send({ to_username: 'carol', title: '提醒' })
    expect(noGrant.status).toBe(403)

    const blankTitle = await supertest(app)
      .post('/sharing/events')
      .set('Authorization', `Bearer ${alice}`)
      .send({ to_username: 'bob', title: '  ' })
    expect(blankTitle.status).toBe(400)

    const list = await supertest(app).get('/sharing/events').set('Authorization', `Bearer ${bob}`)
    expect(list.status).toBe(200)
    expect(list.body.received[0].id).toBe('9')
    expect(list.body.sent).toEqual([])

    const read = await supertest(app)
      .post('/sharing/events/9/read')
      .set('Authorization', `Bearer ${bob}`)
      .send({})
    expect(read.status).toBe(200)
    expect(read.body.event.read_at).toBe('2026-12-17T03:05:00.000Z')
  })

  test('PATCH /sharing/grants/:id rejects an empty update and passes fields through', async () => {
    const sharing = {
      updateGrant: async () => ({
        ok: true,
        value: {
          created_at: new Date(),
          domains: ['health'],
          grantee: 'bob',
          history_days: 7,
          id: '2',
          owner: 'alice',
          revoked_at: null,
          status: 'active',
          updated_at: new Date(),
        },
      }),
    }
    const { app, auth } = buildApp(sharing)
    const alice = auth.createToken('alice')
    const empty = await supertest(app)
      .patch('/sharing/grants/2')
      .set('Authorization', `Bearer ${alice}`)
      .send({})
    expect(empty.status).toBe(400)
    const ok = await supertest(app)
      .patch('/sharing/grants/2')
      .set('Authorization', `Bearer ${alice}`)
      .send({ domains: ['health'], history_days: 7 })
    expect(ok.status).toBe(200)
    expect(ok.body.grant.history_days).toBe(7)
  })
})
