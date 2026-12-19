#!/usr/bin/env node
/**
 * mi-fitness → Aurboda sleep activity importer.
 * Reads sleep sessions synthesized from the mi-fitness MCP query_sleep tool
 * (start_at/end_at + aggregate stage minutes) and POSTs each as a `sleep`
 * activity to Aurboda /activities.
 *
 * Verified mapping (2026-11-29, real mi-fitness data):
 *   Sleep is NOT a metric in Aurboda — it is an activity session with a
 *   `data.stages` timeline. stage codes: 1 Awake, 4 Light, 5 Deep, 6 REM.
 *   mi-fitness exposes aggregate deep/light/awake minutes (no REM in this batch);
 *   we synthesize a contiguous stage timeline that fills the whole window.
 *
 * Usage: AURBODA_URL=... TOKEN_FILE=... node mifit-sleep-import.mjs <sleep.json>
 * Input file is a bare array of { activity_type, start_time, end_time, title, data }.
 * No secrets are stored in this file; the bearer token is read from TOKEN_FILE.
 */
import { readFileSync } from 'node:fs'

const url = process.env.AURBODA_URL || 'http://127.0.0.1:3900'
const token = readFileSync(process.env.TOKEN_FILE || '/tmp/aurboda-fituser.token', 'utf8').trim()
const inPath = process.argv[2]
if (!inPath) {
  console.error('usage: node mifit-sleep-import.mjs <sleep.json>')
  process.exit(2)
}

const sessions = JSON.parse(readFileSync(inPath, 'utf8'))
if (!Array.isArray(sessions)) {
  console.error('input must be a sleep session array')
  process.exit(2)
}

const results = []
for (const s of sessions) {
  const r = await fetch(`${url}/activities`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(s),
  })
  let body
  try {
    body = await r.json()
  } catch {
    body = await r.text()
  }
  results.push({ start: s.start_time, status: r.status, ok: r.ok, body })
}
console.log(JSON.stringify(results, null, 2))
if (results.some((x) => !x.ok)) process.exit(1)
