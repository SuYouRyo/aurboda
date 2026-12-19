import type { Request } from 'express'

/**
 * T1.3 可观测性：请求 ID 与结构化同步日志（隔离环境用）。
 *
 * 口径与 api/stage2-routes.ts 的 /ownTracks/bearer 完全一致：
 * reqId 优先取客户端 X-Request-Id（与客户端本地 DiagLog 同一个 ID），
 * 缺失或非法才在服务端生成，兼容老客户端与其他来源。
 * 只记录条数与结果，不记录坐标、凭据或任何明细内容。
 */
const REQ_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

export function resolveReqId(req: Request): string {
  const fromClient = req.get?.('x-request-id')
  if (typeof fromClient === 'string' && REQ_ID_RE.test(fromClient)) return fromClient
  return (
    (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  )
}

export interface SyncObsEntry {
  reqId: string
  recvAt: number
  user?: string
  recordType?: string
  received?: number
  result: 'ok' | 'error'
  costMs?: number
}

export function logSyncObs(entry: SyncObsEntry): void {
  // oxlint-disable-next-line no-console -- structured sync observation line on stdout
  console.log(
    JSON.stringify({
      tag: 'sync_obs',
      source: 'health-connect',
      ...entry,
      costMs: entry.costMs ?? Date.now() - entry.recvAt,
    }),
  )
}
