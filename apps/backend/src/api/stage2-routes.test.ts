import type { RequestHandler } from 'express'

import express from 'express'
import supertest from 'supertest'
import { describe, expect, test } from 'vitest'

import { createAuth } from '../auth.ts'
import { registerStage2Routes, type Stage2LocationInput } from './stage2-routes.ts'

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
          grants: {
            app_usage: d.grants.has('app_usage'),
            health: d.grants.has('health'),
            location: d.grants.has('location'),
          },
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
          grants: {
            app_usage: d.grants.has('app_usage'),
            health: d.grants.has('health'),
            location: d.grants.has('location'),
          },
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
      for (const [, t] of tokens) {
        if (t.username === username && !t.revoked) {
          t.revoked = true
          n++
        }
      }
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

const buildApp = (
  db: ReturnType<typeof makeDb>,
  insertLocation?: (user: string, location: Stage2LocationInput) => Promise<void>,
) => {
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
    insertLocation: insertLocation as never,
    unauthorized: Object.assign(new Error('unauthorized'), { status: 401 }),
  })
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

  test("GET /devices lists only the caller's devices", async () => {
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
    const res = await supertest(app)
      .get('/devices/domains')
      .set('Authorization', `Bearer ${auth.createToken('alice')}`)
    expect(res.status).toBe(200)
    expect(res.body.domains).toEqual(['health', 'location', 'app_usage'])
  })

  test('POST /auth/logout-all revokes every refresh token for the caller', async () => {
    const db = makeDb()
    const { app, auth } = buildApp(db)
    const bearer = auth.createToken('alice')
    await db.issueRefresh('alice')
    await db.issueRefresh('alice')
    const res = await supertest(app)
      .post('/auth/logout-all')
      .set('Authorization', `Bearer ${bearer}`)
      .send({})
    expect(res.status).toBe(200)
    expect(res.body.revoked).toBe(2)
  })
})

describe('POST /ownTracks/bearer (Bearer location write)', () => {
  const body = { lat: 31.2304, lon: 121.4737, tst: 1_800_000_000 }

  test('refuses without a token (401)', async () => {
    const calls: unknown[] = []
    const { app } = buildApp(makeDb(), async (_u, l) => {
      calls.push(l)
    })
    const res = await supertest(app).post('/ownTracks/bearer').send(body)
    expect(res.status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  test('accepts a valid token and writes for the token owner (200)', async () => {
    const db = makeDb()
    const calls: { user: string; location: Stage2LocationInput }[] = []
    const { app, auth } = buildApp(db, async (user, location) => {
      calls.push({ location, user })
    })
    const token = auth.createToken('alice')

    const res = await supertest(app)
      .post('/ownTracks/bearer')
      .set('Authorization', `Bearer ${token}`)
      .send(body)

    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
    // Identity comes from the token, never from the body.
    expect(calls[0].user).toBe('alice')
    expect(calls[0].location.lat).toBe(31.2304)
    expect(calls[0].location.lon).toBe(121.4737)
    expect(calls[0].location.source).toBe('owntracks')
    // tst is Unix seconds; the write gets a Date.
    expect(calls[0].location.time).toBeInstanceOf(Date)
    expect(calls[0].location.time.getTime()).toBe(1_800_000_000_000)
  })

  test('rejects an out-of-range latitude (400)', async () => {
    const calls: unknown[] = []
    const { app, auth } = buildApp(makeDb(), async (_u, l) => {
      calls.push(l)
    })
    const res = await supertest(app)
      .post('/ownTracks/bearer')
      .set('Authorization', `Bearer ${auth.createToken('alice')}`)
      .send({ ...body, lat: 95 })
    expect(res.status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test('rejects a non-positive timestamp (400)', async () => {
    const calls: unknown[] = []
    const { app, auth } = buildApp(makeDb(), async (_u, l) => {
      calls.push(l)
    })
    const res = await supertest(app)
      .post('/ownTracks/bearer')
      .set('Authorization', `Bearer ${auth.createToken('alice')}`)
      .send({ ...body, tst: 0 })
    expect(res.status).toBe(400)
    expect(calls).toHaveLength(0)
  })

  test('a repeated (source, time) is handed to the same writer, which is idempotent by unique key', async () => {
    const db = makeDb()
    const seen: string[] = []
    const { app, auth } = buildApp(db, async (_u, l: Stage2LocationInput) => {
      seen.push(`${l.source}|${l.time.toISOString()}`)
    })
    const token = auth.createToken('alice')
    const send = () =>
      supertest(app).post('/ownTracks/bearer').set('Authorization', `Bearer ${token}`).send(body)

    const first = await send()
    const second = await send()

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    // The route performs no dedupe of its own: both reach the writer, and the
    // table's (source, time) unique constraint + ON CONFLICT DO NOTHING makes
    // the second a no-op. Asserting the key is identical is what protects that.
    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe(seen[1])
  })

  test('answers 503 when no writer is configured', async () => {
    const { app, auth } = buildApp(makeDb())
    const res = await supertest(app)
      .post('/ownTracks/bearer')
      .set('Authorization', `Bearer ${auth.createToken('alice')}`)
      .send(body)
    expect(res.status).toBe(503)
  })
})
