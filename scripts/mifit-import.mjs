#!/usr/bin/env node
/**
 * mi-fitness → Aurboda metric importer.
 * Reads a mi-fitness daily-summary JSON array (as exported by the mi-fitness MCP
 * get_daily_summary tool) and POSTs mapped metrics to Aurboda /metrics/bulk.
 *
 * Verified mapping (2026-11-29, real mi-fitness data):
 *   steps / distance_m / active_kcal are cumulative/derived in Aurboda and must
 *   use the default source ("aurboda") — Aurboda refuses source "mi-fitness" for them.
 *   spo2 / stress_level / resting_heart_rate are point metrics and accept source "mi-fitness".
 *
 * Usage: AURBODA_URL=... TOKEN_FILE=... node mifit-import.mjs <daily-summary.json>
 * The input file is the `data.summaries` array (or a bare array) from mi-fitness
 * get_daily_summary, optionally augmented with spo2/stress/rhr per day.
 * No secrets are stored in this file; the bearer token is read from TOKEN_FILE.
 */
import { readFileSync } from 'node:fs'

const url = process.env.AURBODA_URL || 'http://127.0.0.1:3900'
const token = readFileSync(process.env.TOKEN_FILE || '/tmp/aurboda-fituser.token', 'utf8').trim()
const inPath = process.argv[2]
if (!inPath) {
  console.error('usage: node mifit-import.mjs <daily-summary.json>')
  process.exit(2)
}

const parsed = JSON.parse(readFileSync(inPath, 'utf8'))
const summaries = Array.isArray(parsed) ? parsed : (parsed.summaries ?? parsed.data?.summaries)
if (!Array.isArray(summaries)) {
  console.error('input must be a daily-summary array')
  process.exit(2)
}

// Cumulative metrics: omit per-item source so the body-level source applies.
// Aurboda restricts these to source aurboda / health_connect_aggregate.
const cumulative = [
  ['steps', 'steps', 'count'],
  ['distance_m', 'distance', 'm'],
  ['active_kcal', 'calories_active', 'kcal'],
]
// Point metrics accept the mi-fitness source.
const point = [
  ['spo2', 'spo2', '%'],
  ['stress', 'stress_level', 'score'],
  ['rhr', 'resting_heart_rate', 'bpm'],
  ['heart_rate', 'heart_rate', 'bpm'], // daily avg, verified Round 9
]

const cumItems = []
const pointItems = []
for (const d of summaries) {
  const t = `${d.date}T04:00:00Z` // 12:00 Asia/Shanghai == 04:00 UTC
  for (const [k, metric, unit] of cumulative) {
    if (d[k] != null) cumItems.push({ metric, time: t, unit, value: d[k] })
  }
  for (const [k, metric, unit] of point) {
    if (d[k] != null) pointItems.push({ metric, source: 'mi-fitness', time: t, unit, value: d[k] })
  }
}

async function post(source, data) {
  if (!data.length) return { skipped: true, count: 0 }
  const r = await fetch(`${url}/metrics/bulk`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, data }),
  })
  return { status: r.status, body: await r.json() }
}

const results = []
results.push({
  group: 'cumulative',
  source: 'aurboda',
  count: cumItems.length,
  ...(await post('aurboda', cumItems)),
})
results.push({
  group: 'point',
  source: 'mi-fitness',
  count: pointItems.length,
  ...(await post('mi-fitness', pointItems)),
})
console.log(JSON.stringify(results, null, 2))
