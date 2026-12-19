/**
 * Per-user Xiaomi Health (mi-fitness) bridge for 拾序 Aevia.
 *
 * Flow:
 *  - The app asks POST /health/xiaomi/binding/qr/start to get a Xiaomi login QR
 *    (proxied from the local mi-fitness API bridge, port 8321, admin key kept
 *    server-side only).
 *  - The app polls GET /health/xiaomi/binding/qr/poll?token=... until the user
 *    confirms the scan. On confirmation the bridge issues a per-Xiaomi-account
 *    API key; we store it against the requesting Aevia username and never return
 *    it to the app.
 *  - POST /health/xiaomi/switch toggles whether opening the app auto-syncs once.
 *  - POST /health/xiaomi/sync runs a foreground one-shot sync using the bound
 *    Xiaomi account's key and imports the data into the requesting Aevia user.
 *    No background worker or schedule is created.
 */

import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { promisify } from 'node:util'

import type { AnyMiddleware, TypedRouter } from '../typed-router.ts'

import { typedRouter } from '../typed-router.ts'

const execFileAsync = promisify(execFile)

export interface XiaomiHealthRouteDeps {
  authMiddleware: AnyMiddleware
  /** Override for unit tests; defaults to the production script path. */
  scriptPath?: string
  scriptRunner?: (token: string, binding: XiaomiBinding, days: number) => Promise<Record<string, unknown>>
}

interface XiaomiBinding {
  xiaomi_user_id: string
  api_key: string
  enabled: boolean
  bound_at: string
  /** False until the first post-bind sync has pulled the wider history window. */
  backfilled?: boolean
  last_sync?: Record<string, unknown> | null
  last_error?: string | null
}

const DEFAULT_SCRIPT =
  process.env.XIAOMI_HEALTH_SYNC_SCRIPT || '/root/aurboda-deploy/scripts/xiaomi-health-sync.py'
const BINDINGS_FILE = process.env.XIAOMI_BINDINGS_FILE || '/root/aurboda-deploy/data/xiaomi-bindings.json'
const BRIDGE_URL = (process.env.XIAOMI_BRIDGE_URL || 'http://127.0.0.1:8321').replace(/\/+$/, '')
const BRIDGE_ADMIN_KEY = process.env.XIAOMI_BRIDGE_ADMIN_KEY || ''

const maskUserId = (id: string): string => {
  if (id.length <= 4) return id
  return `${id.slice(0, 3)}****${id.slice(-3)}`
}

const loadBindings = (): Record<string, XiaomiBinding> => {
  try {
    if (!existsSync(BINDINGS_FILE)) return {}
    const parsed = JSON.parse(readFileSync(BINDINGS_FILE, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, XiaomiBinding>) : {}
  } catch {
    return {}
  }
}

const saveBindings = (bindings: Record<string, XiaomiBinding>): void => {
  mkdirSync(dirname(BINDINGS_FILE), { recursive: true, mode: 0o700 })
  const tmp = `${BINDINGS_FILE}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(bindings, null, 2), { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // best effort on filesystems without POSIX modes
  }
  renameSync(tmp, BINDINGS_FILE)
}

const bridgeCall = async (path: string, init: RequestInit = {}): Promise<Record<string, unknown>> => {
  const headers: Record<string, string> = {
    'X-Admin-Key': BRIDGE_ADMIN_KEY,
    ...(init.headers as Record<string, string> | undefined),
  }
  const resp = await fetch(`${BRIDGE_URL}${path}`, { ...init, headers })
  const text = await resp.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  } catch {
    body = { raw: text.slice(0, 300) }
  }
  if (!resp.ok) {
    const detail =
      typeof body.detail === 'string'
        ? body.detail
        : body.detail
          ? JSON.stringify(body.detail).slice(0, 300)
          : body.error
            ? String(body.error)
            : `bridge HTTP ${resp.status}`
    throw Object.assign(new Error(detail), { status: 502 })
  }
  return body
}

const bridgePngBase64 = async (path: string): Promise<string> => {
  const resp = await fetch(`${BRIDGE_URL}${path}`, { headers: { 'X-Admin-Key': BRIDGE_ADMIN_KEY } })
  if (!resp.ok) throw Object.assign(new Error(`QR image HTTP ${resp.status}`), { status: 502 })
  const buf = Buffer.from(await resp.arrayBuffer())
  return buf.toString('base64')
}

const runScript = async (
  token: string,
  binding: XiaomiBinding,
  days: number,
  scriptPath: string,
): Promise<Record<string, unknown>> => {
  const { stdout } = await execFileAsync('python3', [scriptPath], {
    env: {
      ...process.env,
      AURBODA_TOKEN: token,
      AURBODA_URL: process.env.XIAOMI_IMPORT_BASE_URL || 'http://127.0.0.1:3900',
      MI_FITNESS_API_KEY: binding.api_key,
      MI_FITNESS_USER_ID: binding.xiaomi_user_id,
      MI_FITNESS_BRIDGE_URL: BRIDGE_URL,
      XIAOMI_SYNC_DAYS: String(days),
    },
    maxBuffer: 2 * 1024 * 1024,
    timeout: 120_000,
  })
  const lines = String(stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const last = lines[lines.length - 1]
  if (!last) throw Object.assign(new Error('Xiaomi sync returned no output'), { status: 502 })
  return JSON.parse(last) as Record<string, unknown>
}

const errorDetail = (err: unknown): Record<string, unknown> | null => {
  const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean; signal?: string }
  const text = [e.stdout, e.stderr].filter(Boolean).join('\n')
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        return JSON.parse(line) as Record<string, unknown>
      } catch {
        // keep scanning
      }
    }
  }
  if (e.killed || e.signal === 'SIGTERM') return { error: 'Xiaomi sync timed out' }
  return e.message ? { error: e.message } : null
}

const bindingStatus = (b: XiaomiBinding | undefined): Record<string, unknown> => ({
  bound: Boolean(b),
  enabled: b?.enabled ?? false,
  xiaomi_user_id: b?.xiaomi_user_id ?? null,
  xiaomi_user_id_masked: b?.xiaomi_user_id ? maskUserId(b.xiaomi_user_id) : null,
  bound_at: b?.bound_at ?? null,
  backfilled: b?.backfilled ?? false,
  last_sync: b?.last_sync ?? null,
  last_error: b?.last_error ?? null,
})

export const createXiaomiHealthRouter = ({
  authMiddleware,
  scriptPath = DEFAULT_SCRIPT,
  scriptRunner,
}: XiaomiHealthRouteDeps): TypedRouter => {
  const router = typedRouter()

  const statusHandler = (
    req: { user?: string },
    res: { json: (b: Record<string, unknown>) => unknown },
  ): void => {
    const bindings = loadBindings()
    const b = req.user ? bindings[req.user] : undefined
    const bridgeAvailable = Boolean(scriptRunner) || existsSync(scriptPath)
    res.json({
      available: bridgeAvailable,
      bridge_url_configured: Boolean(BRIDGE_URL),
      ...bindingStatus(b),
      success: true,
    })
  }

  router.get<Record<string, never>, Record<string, unknown>>(
    '/health/xiaomi/status',
    authMiddleware,
    statusHandler,
  )
  router.get<Record<string, never>, Record<string, unknown>>(
    '/health/xiaomi/binding',
    authMiddleware,
    statusHandler,
  )

  router.post<Record<string, never>, Record<string, unknown>>(
    '/health/xiaomi/binding/qr/start',
    authMiddleware,
    async (_req, res) => {
      try {
        const started = await bridgeCall('/api/auth/qr/start?region=cn', { method: 'POST' })
        const qrToken = String(started.qr_token || '')
        if (!qrToken) throw Object.assign(new Error('小米桥未返回二维码 token'), { status: 502 })
        const qrPath = String(started.qr_image || `/api/auth/qr/${qrToken}.png`)
        const pngBase64 = await bridgePngBase64(qrPath)
        res.json({
          success: true,
          qr_token: qrToken,
          qr_png_base64: pngBase64,
          login_url: started.login_url || '',
          expires_in: started.expires_in || 300,
          instruction: started.instruction || '用小米运动健康/小米账号 App 扫码并确认',
        })
      } catch (err) {
        const status = (err as { status?: number }).status || 502
        const message = err instanceof Error ? err.message : '无法生成小米登录二维码'
        res.status(status).json({ error: message, success: false })
      }
    },
  )

  router.get<Record<string, never>, Record<string, unknown>>(
    '/health/xiaomi/binding/qr/poll',
    authMiddleware,
    // oxlint-disable-next-line eslint/complexity -- binding polling validates several state branches inline
    async (req, res) => {
      const username = req.user || ''
      const token =
        typeof (req.query as Record<string, unknown>).token === 'string'
          ? ((req.query as Record<string, unknown>).token as string)
          : ''
      if (!token) {
        res.status(400).json({ error: 'missing token', success: false })
        return
      }
      const bindings = loadBindings()
      try {
        const polled = await bridgeCall(`/api/auth/qr/poll?token=${encodeURIComponent(token)}`)
        const status = String(polled.status || 'waiting')
        if (status === 'confirmed') {
          const apiKey = typeof polled.api_key === 'string' ? polled.api_key : ''
          const xiaomiUserId = String(polled.user_id || '')
          if (apiKey && xiaomiUserId) {
            bindings[username] = {
              xiaomi_user_id: xiaomiUserId,
              api_key: apiKey,
              enabled: true,
              bound_at: new Date().toISOString(),
              backfilled: false,
              last_sync: bindings[username]?.last_sync ?? null,
              last_error: null,
            }
            saveBindings(bindings)
            res.json({
              success: true,
              status: 'confirmed',
              ...bindingStatus(bindings[username]),
            })
            return
          }
          const existing = bindings[username]
          if (existing) {
            res.json({ success: true, status: 'confirmed', ...bindingStatus(existing) })
            return
          }
          res.json({
            success: false,
            status: 'confirmed',
            error: String(polled.note || '小米登录未返回凭据，请重试扫码'),
          })
          return
        }
        res.json({ success: true, status })
      } catch (err) {
        const status = (err as { status?: number }).status || 502
        const message = err instanceof Error ? err.message : '查询扫码状态失败'
        res.status(status).json({ error: message, success: false })
      }
    },
  )

  router.post<Record<string, never>, Record<string, unknown>>(
    '/health/xiaomi/binding/unbind',
    authMiddleware,
    async (req, res) => {
      const username = req.user || ''
      const bindings = loadBindings()
      const existing = bindings[username]
      if (existing) {
        delete bindings[username]
        saveBindings(bindings)
        try {
          if (existing.api_key.length >= 12) {
            await bridgeCall(`/api/auth/keys/${encodeURIComponent(existing.api_key.slice(0, 16))}`, {
              method: 'DELETE',
            })
          }
        } catch {
          // binding is already removed locally; bridge key revocation is best effort
        }
      }
      res.json({ success: true, bound: false, enabled: false })
    },
  )

  router.post<Record<string, never>, Record<string, unknown>>(
    '/health/xiaomi/switch',
    authMiddleware,
    async (req, res) => {
      const username = req.user || ''
      const body = (req.body ?? {}) as Record<string, unknown>
      if (typeof body.enabled !== 'boolean') {
        res.status(400).json({ error: 'enabled must be a boolean', success: false })
        return
      }
      const bindings = loadBindings()
      const existing = bindings[username]
      if (!existing) {
        res.status(400).json({ error: '请先连接小米账号，再打开同步开关', success: false })
        return
      }
      existing.enabled = body.enabled
      saveBindings(bindings)
      res.json({ success: true, ...bindingStatus(existing) })
    },
  )

  router.post<Record<string, never>, Record<string, unknown>>(
    '/health/xiaomi/sync',
    authMiddleware,
    // oxlint-disable-next-line eslint/complexity -- staged sync route validates token, range and bindings inline
    async (req, res) => {
      const username = req.user || ''
      const authHeader = req.headers.authorization || ''
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
      if (!token) {
        res.status(401).json({ error: 'missing bearer token', success: false })
        return
      }
      const body = (req.body ?? {}) as Record<string, unknown>
      const rawDays = body.days
      const days =
        typeof rawDays === 'number' && Number.isFinite(rawDays)
          ? Math.max(1, Math.min(30, Math.round(rawDays)))
          : 7
      const manual = body.manual === true

      const bindings = loadBindings()
      const binding = bindings[username]
      if (!binding) {
        res.json({
          success: true,
          skipped: true,
          reason: 'not_bound',
          message: '尚未连接小米账号，请先在数据采集页扫码连接',
          ...bindingStatus(undefined),
        })
        return
      }
      if (!binding.enabled && !manual) {
        res.json({
          success: true,
          skipped: true,
          reason: 'disabled',
          message: '已关闭打开软件自动同步小米健康',
          ...bindingStatus(binding),
        })
        return
      }

      try {
        // First successful sync after binding pulls 30 days once; later syncs keep the requested window.
        const firstBackfill = binding.backfilled !== true
        const effectiveDays = firstBackfill ? Math.max(days, 30) : days
        const runner =
          scriptRunner ?? ((t: string, b: XiaomiBinding, d: number) => runScript(t, b, d, scriptPath))
        const summary = await runner(token, binding, effectiveDays)
        const ok = summary.success !== false
        if (ok) {
          binding.last_sync = summary
          binding.last_error = null
          if (firstBackfill) binding.backfilled = true
        } else {
          binding.last_error = String(summary.error || '同步失败')
        }
        bindings[username] = binding
        saveBindings(bindings)
        res
          .status(ok ? 200 : 502)
          .json({ ...summary, success: ok, first_backfill: firstBackfill, ...bindingStatus(binding) })
      } catch (err) {
        const detail = errorDetail(err)
        const message =
          (detail?.error as string | undefined) || (err instanceof Error ? err.message : 'Xiaomi sync failed')
        binding.last_error = message
        bindings[username] = binding
        saveBindings(bindings)
        res.status(502).json({ ...(detail ?? {}), error: message, success: false, ...bindingStatus(binding) })
      }
    },
  )

  return router
}
