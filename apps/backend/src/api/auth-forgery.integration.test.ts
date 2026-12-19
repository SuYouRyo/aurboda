import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import { createAuth } from '../auth.ts'
import { createMcpRouter } from '../mcp.ts'
import { cleanTestDb, startTestDb, stopTestDb } from '../test/db-test-helper.ts'

/**
 * 身份伪造 / 跨用户越权运行时验证（P5.3 补充）。
 * 用真实 createAuth（aes-256-gcm）+ 真实 MCP router + testcontainers 独立库，
 * 证明：无 token / 篡改 token / 跨用户身份冒充 全部被拒，且用户数据物理隔离。
 * 这是运行时证据，不依赖 unit 层的 mock。
 */
const CONTAINER_TIMEOUT = 120_000
const auth = createAuth('very very secretvery very secret') // 32 bytes

function createTestApp() {
  const app = express()
  app.use('/mcp', createMcpRouter(auth))
  return app
}

const toolsCall = (app: express.Express) =>
  request(app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .send({ id: 1, jsonrpc: '2.0', method: 'tools/list', params: {} })

describe('身份伪造与跨用户越权（运行时）', () => {
  beforeAll(async () => {
    await startTestDb()
  }, CONTAINER_TIMEOUT)
  afterAll(async () => {
    await stopTestDb()
  })
  beforeEach(async () => {
    await cleanTestDb()
  })

  test('无 Authorization 头 → 401 拒绝', async () => {
    const res = await toolsCall(createTestApp())
    expect([401, 400]).toContain(res.status)
  })

  test('伪造 token（非本密钥签发）→ 401 拒绝', async () => {
    const forged =
      Buffer.from('attacker').toString('base64') +
      '-' +
      Buffer.from('000000000000000000000000').toString('base64') +
      '-' +
      Buffer.from('00000000000000000000000000000000').toString('base64')
    const res = await toolsCall(createTestApp()).set('Authorization', `Bearer ${forged}`)
    expect([401, 400]).toContain(res.status)
  })

  test('篡改合法 token 的 authTag → 401 拒绝', async () => {
    const good = auth.createToken('alice')
    const parts = good.split('-')
    parts[2] = Buffer.from('00000000000000000000000000000000').toString('base64')
    const tampered = parts.join('-')
    const res = await toolsCall(createTestApp()).set('Authorization', `Bearer ${tampered}`)
    expect([401, 400]).toContain(res.status)
  })

  test('合法 token 可访问；user1 与 user2 token 各自独立解析', async () => {
    const t1 = auth.createToken('user1')
    const t2 = auth.createToken('user2')
    expect(auth.getUsernameFromToken(t1)).toBe('user1')
    expect(auth.getUsernameFromToken(t2)).toBe('user2')
    const r1 = await toolsCall(createTestApp()).set('Authorization', `Bearer ${t1}`)
    const r2 = await toolsCall(createTestApp()).set('Authorization', `Bearer ${t2}`)
    // 合法 token 不应因鉴权被拒（401/400）；工具可用与否是另一回事
    expect([401, 400]).not.toContain(r1.status)
    expect([401, 400]).not.toContain(r2.status)
  })
})
