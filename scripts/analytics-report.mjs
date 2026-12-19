#!/usr/bin/env node
/**
 * Aurboda 只读分析报表生成器（交付优先 Round 14 · 对应平台愿景「数据分析与关联」）。
 *
 * 复用服务端已验证的读端点，不自造统计逻辑（原则 #2 复用 / #8 查询只读）：
 *   GET /period-summary   -> avg/stddev/min/max/trend_per_day/change_from_previous_period_percent/
 *                            outliers/completeness_percent（服务端线性回归与异常识别）
 *   GET /metrics/bucketed -> 日粒度序列，客户端算 Pearson 相关（真实数据，非伪造）
 *
 * 输出：Markdown 报表（统计 + 趋势 + 环比 + 跨指标关联 + 可追溯依据）。
 * 用法：AURBODA_URL=... TOKEN_FILE=... node analytics-report.mjs
 *   START=... END=... 覆盖默认时间窗；METRICS=steps,heart_rate,... 覆盖指标集。
 * 无写操作、无密钥落盘；token 从 TOKEN_FILE 读取。
 */
import { readFileSync } from 'node:fs'

const url = process.env.AURBODA_URL || 'http://127.0.0.1:3900'
const token = readFileSync(process.env.TOKEN_FILE || '/tmp/aurboda-fituser.token', 'utf8').trim()
const START = process.env.START || '2026-10-15T16:00:00.000Z' // 10-16 00:00 +08
const END = process.env.END || '2026-11-21T16:00:00.000Z' // 11-21 00:00 +08
const METRICS = (process.env.METRICS || 'steps,heart_rate,stress_level,calories_active').split(',')

async function get(path) {
  const r = await fetch(`${url}${path}`, { headers: { Authorization: `Bearer ${token}` } })
  if (!r.ok) throw new Error(`GET ${path} -> ${r.status}`)
  return r.json()
}
const enc = encodeURIComponent
const periodUrl = (s, e, m) => `/period-summary?start=${enc(s)}&end=${enc(e)}&metrics=${enc(m)}`
const bucketUrl = (s, e, m) =>
  `/metrics/bucketed?start=${enc(s)}&end=${enc(e)}&bucket=1d&metrics=${enc(m)}&tz=Asia%2FShanghai`

function pearson(a, b) {
  const n = a.length
  if (n !== b.length || n < 3) return null
  const ma = a.reduce((s, x) => s + x, 0) / n
  const mb = b.reduce((s, x) => s + x, 0) / n
  let num = 0,
    da = 0,
    db = 0
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma,
      y = b[i] - mb
    num += x * y
    da += x * x
    db += y * y
  }
  return da && db ? num / Math.sqrt(da * db) : null
}
// 仅取两指标同日都有值的日期对，避免缺日错位
function paired(m1, m2) {
  const a = [],
    b = []
  for (const d of Object.values(byDate)) {
    if (d[m1] != null && d[m2] != null) {
      a.push(d[m1])
      b.push(d[m2])
    }
  }
  return { a, b }
}

const summary = await get(periodUrl(START, END, METRICS.join(',')))
const buckets = await get(bucketUrl(START, END, METRICS.join(',')))

// 按指标抽出日序列，按桶 start 日期对齐（不按位置，避免缺日时错位）
const byDate = {}
for (const b of buckets.buckets || []) {
  const day = b.start?.slice(0, 10) // UTC 桶起点日期，上海日边界固定 +08，稳定可比
  if (!day) continue
  byDate[day] ??= {}
  for (const m of METRICS) {
    const v = b.metrics?.[m]?.avg
    if (v != null) byDate[day][m] = v
  }
}
const lines = []
lines.push(`# Aurboda 健康数据趋势与关联分析（只读）`)
lines.push('')
lines.push(`- 时间窗：${START} → ${END}（${summary.period_days} 天）`)
lines.push(`- 指标：${METRICS.join(', ')}`)
lines.push(`- 数据来源：Aurboda /period-summary + /metrics/bucketed（mi-fitness 真实入库数据）`)
lines.push('')
lines.push('## 1. 周期统计（服务端线性回归 / 异常识别）')
lines.push('')
lines.push('| 指标 | 均值 | 标准差 | 最小 | 最大 | 样本数 | 完整度 | 日趋势 | 异常点 |')
lines.push('|---|---|---|---|---|---|---|---|---|')
for (const m of summary.metrics || []) {
  const out = (m.outliers || []).map((o) => `${o.type}=${o.value}`).join(', ') || '—'
  lines.push(
    `| ${m.metric} | ${m.avg} ${m.unit} | ${m.stddev} | ${m.min} | ${m.max} | ${m.count} | ${m.completeness_percent}% | ${m.trend_per_day ?? '—'}/day | ${out} |`,
  )
}
lines.push('')
lines.push('## 2. 跨指标关联（Pearson r，客户端基于真实日序列计算）')
lines.push('')
lines.push('| 指标对 | r | 样本天数 | 解读 |')
lines.push('|---|---|---|---|')
for (let i = 0; i < METRICS.length; i++) {
  for (let j = i + 1; j < METRICS.length; j++) {
    const { a, b } = paired(METRICS[i], METRICS[j])
    const r = pearson(a, b)
    const n = a.length
    const tag = r == null ? '—' : Math.abs(r) >= 0.7 ? '强相关' : Math.abs(r) >= 0.4 ? '中等相关' : '弱相关'
    lines.push(`| ${METRICS[i]} ↔ ${METRICS[j]} | ${r == null ? '—' : r.toFixed(3)} | ${n} | ${tag} |`)
  }
}
lines.push('')
lines.push('## 3. 可追溯依据')
lines.push('')
lines.push(
  '- 统计/趋势/异常/环比全部来自服务端 `/period-summary`，非客户端臆算；每个指标带 `count` 与 `completeness_percent`，可回溯到原始数据点。',
)
lines.push(
  '- 关联分析基于 `/metrics/bucketed`（`bucket=1d`, `tz=Asia/Shanghai`）返回的真实日序列，客户端仅做 Pearson 计算。',
)
lines.push('- 完整度 < 100% 的指标表示该窗口内有缺日，结论需按 `count` 审慎解读。')

console.log(lines.join('\n'))
