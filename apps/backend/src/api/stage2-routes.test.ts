import type { RequestHandler } from 'express'

import express from 'express'
import supertest from 'supertest'
import { describe, expect, test } from 'vitest'

import { createAuth } from '../auth.ts'
import { registerStage2Routes } from './stage2-routes.ts'

const SECRET = 'a'.repeat(32)

/**
 * Stage 2 acceptance: the HTTP surface the 拾序 client talks to.
 *
 * Uses an in-memory fake centralDb for the token/device state so the tests
 * assert routing, validation, status codes and identity wiring — the pieces
 * that sit between the client and the services. The services themselves are
 * covered by the PostgreSQL integration suites.
 */
const makeDb = () => {
  const tokens = new Map<string, { username: string; used: boolean; revoked: boolean }>()
  const devices = new Map<string, { deviceId: string; revoked: boolean; grants: Set<string> }>()
  const key = (u: string, d: string) => `${u}\u0000${d}`

  return {
    issueRefresh: async (username: string) => {
      const t = `tok-${tokens.size + 1}`
      tokens.set(t, { revoked: false, used: false, username })
      return { expiresAt: new Date(Date.now() + 1e6), token: t }
    },
    listDevices: async (username: string) =>
      [...devices.entries()]
        .filter(([k]) => k.startsWith(`${username}\u0000`))
        .map(([, d]) => ({
          device_id: d.deviceId,
          grants: { app_usage: d.grants.has('app_usage'), health: d.grants.has('health'), location: d.grants.has('location') },
          label: null,
          platform: null,
          revoked_at: d.revoked ? new Date() : null,
        })),
    registerDevice: async (username: string, deviceId: string) => {
      const k = key(username, deviceId)
      if (!devices.has(k)) devices.set(k, { deviceId, grants: new Set(), revoked: false })
      const d = devices.get(k)!
      if (d.revoked) return { ok: false as const, reason: 'revoked' as const }
      return {
        device: {
          device_id: deviceId,
          grants: { app_usage: d.grants.has('app_usage'), health: d.grants.has('health'), location: d.grants.has('location') },
          label: null,
          platform: null,
          revoked_at: null,
        },
        ok: true as const,
      }
    },
    revokeDevice: async (username: string, deviceId: string) => {
      const d = devices.get(key(username, deviceId))
      if (!d || d.revoked) return false
      d.revoked = true
      return true
    },
    revokeAll: async (username: string) => {
      let n = 0
      for (const [, t] of tokens) if (t.username === username && !t.revoked) { t.revoked = true; n++ }
      return n
    },
    revoke: async (t: string) => {
      const row = tokens.get(t)
      if (!row || row.revoked) return false
      row.revoked = true
      return true
    },
    rotate: async (token: string) => {
      const row = tokens.get(token)
      if (!row) return { ok: false as const, reason: 'unknown' as const }
      if (row.revoked) return { ok: false as const, reason: 'revoked' as const }
      if (row.used) return { ok: false as const, reason: 'used' as const }
      row.used = true
      const next = `tok-${tokens.size + 1}`
      tokens.set(next, { revoked: false, used: false, username: row.username })
      return { deviceId: null, ok: true as const, token: next, username: row.username }
    },
    setDeviceGrant: async (username: string, deviceId: string, domain: string, granted: boolean) => {
      if (!['health', 'location', 'app_usage'].includes(domain)) {
        return { ok: false as const, reason: 'invalid_domain' as const }
      }
      const d = devices.get(key(username, deviceId))
      if (!d) return { ok: false as const, reason: 'not_found' as const }
      if (d.revoked) return { ok: false as const, reason: 'revoked' as const }
      if (granted) d.grants.add(domain)
      else d.grants.delete(domain)
      return { device: { device_id: deviceId, grants: {} }, ok: true as const }
    },
    tokens,
  }
}

const buildApp = (db: ReturnType<typeof makeDb>) => {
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
  registerStage2Routes({
    auth,
    authMiddleware,
    // Only the members stage2-routes touches are used here.
    centralDb: db as never,
    httpd: app,
    unauthorized: Object.assign(new Error('unauthorized'), { status: 401 }),
  })
  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message, success: false })
  })
  return { app, auth }
}

describe('Stage 2 routes', () => {
  test('POST /auth/refresh exchanges a refresh token for a new access token', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const { token } = await db.issueRefresh('alice')

    const res = await supertest(app).post('/auth/refresh').send({ refresh_token: token })
    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(typeof res.body.access_token).toBe('string')
    expect(res.body.refresh_token).not.toBe(token)
    // The access token really decodes to the same user.
    expect(auth.getUsernameFromToken(res.body.access_token)).toBe('alice')
  })

  test('POST /auth/refresh rejects a replayed (already used) token with 401', async () => {
    const db = makeDb()
    const { app } = buildApp(db)
    const { token } = await db.issueRefresh('alice')
    await supertest(app).post('/auth/refresh').send({ refresh_token: token }).expect(200)

    const replay = await supertest(app).post('/auth/refresh').send({ refresh_token: token })
    expect(replay.status).toBe(401)
    expect(replay.body.reason).toBe('used')
  })

  test('POST /auth/refresh without a token is a 400', async () => {
    const db = makeDb()
    const { app } = buildApp(db)
    const res = await supertest(app).post('/auth/refresh').send({})
    expect(res.status).toBe(400)
  })

  test('POST /devices without auth is refused', async () => {
    const db = makeDb()
    const { app } = buildApp(db)
    const res = await supertest(app).post('/devices').send({ device_id: 'd1' })
    expect(res.status).toBe(401)
  })

  test('POST /devices registers a device for the authenticated user', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const bearer = auth.createToken('alice')

    const res = await supertest(app)
      .post('/devices')
      .set('Authorization', `Bearer ${bearer}`)
      .send({ device_id: 'd1', label: 'Phone', platform: 'android' })
    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.device.device_id).toBe('d1')
  })

  test('POST /devices requires a device id', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const res = await supertest(app)
      .post('/devices')
      .set('Authorization', `Bearer ${auth.createToken('alice')}`)
      .send({})
    expect(res.status).toBe(400)
  })

  test('PUT /devices/:id/grants/:domain toggles a grant, and rejects an unknown domain', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const bearer = auth.createToken('alice')
    await supertest(app).post('/devices').set('Authorization', `Bearer ${bearer}`).send({ device_id: 'd1' })

    const ok = await supertest(app)
      .put('/devices/d1/grants/location')
      .set('Authorization', `Bearer ${bearer}`)
      .send({ granted: true })
    expect(ok.status).toBe(200)

    const bad = await supertest(app)
      .put('/devices/d1/grants/telepathy')
      .set('Authorization', `Bearer ${bearer}`)
      .send({ granted: true })
    expect(bad.status).toBe(400)
  })

  test('PUT grant on an unknown device is a 404', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const res = await supertest(app)
      .put('/devices/ghost/grants/location')
      .set('Authorization', `Bearer ${auth.createToken('alice')}`)
      .send({ granted: true })
    expect(res.status).toBe(404)
  })

  test('PUT grant requires a boolean', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const bearer = auth.createToken('alice')
    await supertest(app).post('/devices').set('Authorization', `Bearer ${bearer}`).send({ device_id: 'd1' })
    const res = await supertest(app)
      .put('/devices/d1/grants/location')
      .set('Authorization', `Bearer ${bearer}`)
      .send({ granted: 'yes' })
    expect(res.status).toBe(400)
  })

  test('GET /devices lists only the caller\'s devices', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const alice = auth.createToken('alice')
    const bob = auth.createToken('bob')
    await supertest(app).post('/devices').set('Authorization', `Bearer ${alice}`).send({ device_id: 'a1' })
    await supertest(app).post('/devices').set('Authorization', `Bearer ${bob}`).send({ device_id: 'b1' })

    const res = await supertest(app).get('/devices').set('Authorization', `Bearer ${alice}`)
    expect(res.status).toBe(200)
    expect(res.body.devices.map((d: { device_id: string }) => d.device_id)).toEqual(['a1'])
  })

  test('DELETE /devices/:id revokes the device', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const bearer = auth.createToken('alice')
    await supertest(app).post('/devices').set('Authorization', `Bearer ${bearer}`).send({ device_id: 'd1' })
    const res = await supertest(app).delete('/devices/d1').set('Authorization', `Bearer ${bearer}`)
    expect(res.status).toBe(200)
    expect(res.body.revoked).toBe(true)
  })

  test('GET /devices/domains lists the supported domains', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const res = await supertest(app).get('/devices/domains').set('Authorization', `Bearer ${auth.createToken('alice')}`)
    expect(res.status).toBe(200)
    expect(res.body.domains).toEqual(['health', 'location', 'app_usage'])
  })

  test('POST /auth/logout-all revokes every refresh token for the caller', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const bearer = auth.createToken('alice')
    await db.issueRefresh('alice')
    await db.issueRefresh('alice')
    const res = await supertest(app).post('/auth/logout-all').set('Authorization', `Bearer ${bearer}`).send({})
    expect(res.status).toBe(200)
    expect(res.body.revoked).toBe(2)
  })
})
