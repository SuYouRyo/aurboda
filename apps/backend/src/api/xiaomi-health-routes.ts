/**
 * One-shot Xiaomi Health (mi-fitness) cloud sync for 拾序 Aevia.
 *
 * The app calls POST /health/xiaomi/sync when the user opens the app (foreground
 * only) or taps the manual sync button. The server runs the configured
 * mi-fitness bridge CLI once, then imports the recent cached data into the
 * requesting user's Aurboda account. No schedule, worker or background job is
 * created here.
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { promisify } from 'node:util'

import type { AnyMiddleware, TypedRouter } from '../typed-router.ts'
import { typedRouter } from '../typed-router.ts'

const execFileAsync = promisify(execFile)

export interface XiaomiHealthRouteDeps {
  authMiddleware: AnyMiddleware
  /** Override for unit tests; defaults to the production script path. */
  scriptPath?: string
  scriptRunner?: (token: string, days: number) => Promise<Record<string, unknown>>
}

const DEFAULT_SCRIPT = process.env.XIAOMI_HEALTH_SYNC_SCRIPT || '/root/aurboda-deploy/scripts/xiaomi-health-sync.py'
const LAST_SYNC_FILE = process.env.XIAOMI_SYNC_LAST || '/tmp/aevia-xiaomi-health-last.json'

const runScript = async (token: string, days: number, scriptPath: string): Promise<Record<string, unknown>> => {
  const { stdout } = await execFileAsync('python3', [scriptPath], {
    env: {
      ...process.env,
      AURBODA_TOKEN: token,
      AURBODA_URL: process.env.XIAOMI_IMPORT_BASE_URL || 'http://127.0.0.1:3900',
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
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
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

export const createXiaomiHealthRouter = ({
  authMiddleware,
  scriptPath = DEFAULT_SCRIPT,
  scriptRunner,
}: XiaomiHealthRouteDeps): TypedRouter => {
  const router = typedRouter()

  router.get<Record<string, never>, Record<string, unknown>>(
    '/health/xiaomi/status',
    authMiddleware,
    (_req, res) => {
      let lastSync: Record<string, unknown> | null = null
      try {
        if (existsSync(LAST_SYNC_FILE)) {
          lastSync = JSON.parse(readFileSync(LAST_SYNC_FILE, 'utf8')) as Record<string, unknown>
        }
      } catch {
        lastSync = null
      }
      res.json({
        available: Boolean(scriptRunner) || existsSync(scriptPath),
        last_sync: lastSync,
        success: true,
      })
    },
  )

  router.post<Record<string, never>, Record<string, unknown>>(
    '/health/xiaomi/sync',
    authMiddleware,
    async (req, res) => {
      const authHeader = req.headers.authorization || ''
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
      if (!token) {
        res.status(401).json({ error: 'missing bearer token', success: false })
        return
      }
      const rawDays = (req.body as Record<string, unknown> | undefined)?.days
      const days = typeof rawDays === 'number' && Number.isFinite(rawDays) ? Math.max(1, Math.min(30, Math.round(rawDays))) : 7

      try {
        const runner = scriptRunner ?? ((t: string, d: number) => runScript(t, d, scriptPath))
        const summary = await runner(token, days)
        const ok = summary.success !== false
        res.status(ok ? 200 : 502).json({ ...summary, success: ok })
      } catch (err) {
        const detail = errorDetail(err)
        const message = (detail?.error as string | undefined) || (err instanceof Error ? err.message : 'Xiaomi sync failed')
        res.status(502).json({ ...(detail ?? {}), error: message, success: false })
      }
    },
  )

  return router
}