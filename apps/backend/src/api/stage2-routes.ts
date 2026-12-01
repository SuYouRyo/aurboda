/**
 * Stage 2 auth + device routes for the 拾序 client.
 *
 * Mounted alongside the existing auth routes so the client has one place for:
 *  - exchanging a refresh token for a fresh access token (rotation),
 *  - revoking its own refresh token on logout,
 *  - registering/listing/revoking its devices and toggling domain grants.
 *
 * Nothing here weakens the existing token: the access token stays the same
 * stateless AES token minted by `auth.createToken`, and every route that needs
 * an identity uses the same `authMiddleware`.
 */

import type { Express } from 'express'

import type { Auth } from '../auth.ts'
import type { AnyMiddleware, TypedRouter } from '../typed-router.ts'
import { typedRouter } from '../typed-router.ts'
import type { CentralDb } from '../services/central-db.ts'

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: string
    }
  }
}
import { DEVICE_DOMAINS } from '../services/devices.ts'

/**
 * The subset of CentralDb this router needs. Declared structurally so the router
 * compiles (and is tested) independently of how CentralDb composes its APIs.
 */
export interface Stage2CentralDb {
  rotate: (token: string, deviceId?: string | null) => Promise<
    | { ok: true; token: string; username: string; deviceId: string | null }
    | { ok: false; reason: string }
  >
  revoke: (token: string) => Promise<boolean>
  revokeAll: (username: string) => Promise<number>
  revokeDevice: (username: string, deviceId: string) => Promise<boolean>
  registerDevice: (
    username: string,
    deviceId: string,
    opts?: { label?: string | null; platform?: string | null },
  ) => Promise<{ ok: boolean; reason?: string; device?: unknown }>
  listDevices: (username: string) => Promise<unknown[]>
  setDeviceGrant: (username: string, deviceId: string, domain: string, granted: boolean) => Promise<unknown>
}

export interface Stage2Deps {
  httpd: Express
  auth: Auth
  authMiddleware: AnyMiddleware
  centralDb: Stage2CentralDb
  unauthorized: Error
}

const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 })

export const registerStage2Routes = ({
  httpd,
  auth,
  authMiddleware,
  centralDb,
  unauthorized,
}: Stage2Deps): void => {
  const router: TypedRouter = typedRouter()

  /**
   * Exchange a refresh token for a new access token, rotating the refresh token.
   * The client sends the refresh token in the body (never in a URL).
   */
  router.post<Record<string, never>, Record<string, unknown>>('/auth/refresh', async (req, res, next) => {
    try {
      const { refresh_token: refreshToken, device_id: deviceId } = req.body ?? {}
      if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
        next(badRequest('refresh_token is required'))
        return
      }
      const outcome = await centralDb.rotate(refreshToken, typeof deviceId === 'string' ? deviceId : null)
      if (!outcome.ok) {
        // A used/expired/revoked token is an authentication failure, not a 500.
        res.status(401).json({ error: 'Invalid refresh token', reason: outcome.reason, success: false })
        return
      }
      const accessToken = auth.createToken(outcome.username)
      res.json({
        access_token: accessToken,
        refresh_token: outcome.token,
        success: true,
      })
    } catch (err) {
      next(err)
    }
  })

  /** Revoke the caller's refresh token (logout on this device). */
  router.post<Record<string, never>, Record<string, unknown>>('/auth/logout', authMiddleware, async (req, res, next) => {
    try {
      const { refresh_token: refreshToken } = req.body ?? {}
      if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
        next(badRequest('refresh_token is required'))
        return
      }
      await centralDb.revoke(refreshToken)
      res.json({ success: true })
    } catch (err) {
      next(err)
    }
  })

  /** Revoke every refresh token for the caller (logout everywhere). */
  router.post<Record<string, never>, Record<string, unknown>>('/auth/logout-all', authMiddleware, async (req, res, next) => {
    try {
      const revoked = await centralDb.revokeAll(req.user!)
      res.json({ revoked, success: true })
    } catch (err) {
      next(err)
    }
  })

  /** Register (or refresh) this device. Idempotent on the device id. */
  router.post<Record<string, never>, Record<string, unknown>>('/devices', authMiddleware, async (req, res, next) => {
    try {
      const { device_id: deviceId, label, platform } = req.body ?? {}
      if (typeof deviceId !== 'string' || deviceId.length === 0) {
        next(badRequest('device_id is required'))
        return
      }
      const out = (await centralDb.registerDevice(req.user!, deviceId, {
        label: typeof label === 'string' ? label : null,
        platform: typeof platform === 'string' ? platform : null,
      })) as { ok: boolean; reason?: string; device?: unknown }
      if (!out.ok) {
        res.status(403).json({ error: 'Device is revoked', success: false })
        return
      }
      res.json({ device: out.device, success: true })
    } catch (err) {
      next(err)
    }
  })

  /** List the caller's devices with their domain grants. */
  router.get<Record<string, never>, Record<string, unknown>>('/devices', authMiddleware, async (req, res, next) => {
    try {
      res.json({ devices: await centralDb.listDevices(req.user!), success: true })
    } catch (err) {
      next(err)
    }
  })

  /** Grant or revoke one data domain for one device. */
  router.put<Record<string, string>, Record<string, unknown>>('/devices/:deviceId/grants/:domain', authMiddleware, async (req, res, next) => {
    try {
      const granted = req.body?.granted
      if (typeof granted !== 'boolean') {
        next(badRequest('granted must be a boolean'))
        return
      }
      const out = (await centralDb.setDeviceGrant(
        req.user!,
        String(req.params.deviceId),
        String(req.params.domain),
        granted,
      )) as { ok: boolean; reason?: string; device?: unknown }
      if (!out.ok) {
        const status = out.reason === 'invalid_domain' ? 400 : out.reason === 'not_found' ? 404 : 403
        res.status(status).json({ error: out.reason, success: false })
        return
      }
      res.json({ device: out.device, success: true })
    } catch (err) {
      next(err)
    }
  })

  /** Revoke a device: all its grants stop counting. */
  router.delete<Record<string, string>, Record<string, unknown>>('/devices/:deviceId', authMiddleware, async (req, res, next) => {
    try {
      const revoked = await centralDb.revokeDevice(req.user!, String(req.params.deviceId))
      res.json({ revoked, success: true })
    } catch (err) {
      next(err)
    }
  })

  /** Which domains this API supports; the client builds its permission UI from this. */
  router.get<Record<string, never>, Record<string, unknown>>('/devices/domains', authMiddleware, (_req, res) => {
    res.json({ domains: DEVICE_DOMAINS, success: true })
  })

  httpd.use(router as unknown as Express)
}
