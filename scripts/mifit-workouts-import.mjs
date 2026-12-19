// mi-fitness -> Aurboda workout/activity importer.
// Usage: TOKEN_FILE=/path/to/token DATA_FILE=/path/to/data.json API=http://127.0.0.1:3900 node mifit-workouts-import.mjs
// Reads token from file (never hard-coded). Idempotent: skips activities whose start_time+title already exist.
import fs from 'node:fs'

const token = fs.readFileSync(process.env.TOKEN_FILE, 'utf8').trim()
const api = process.env.API || 'http://127.0.0.1:3900'
const data = JSON.parse(fs.readFileSync(process.env.DATA_FILE, 'utf8'))

// Fetch existing activities in the window to make reruns idempotent.
const starts = data.activities.map((a) => a.start_time).sort()
const windowStart = new Date(new Date(starts[0]).getTime() - 86400000).toISOString()
const windowEnd = new Date(new Date(starts[starts.length - 1]).getTime() + 86400000).toISOString()
const types = [...new Set(data.activities.map((a) => a.activity_type))]
const list = await fetch(
  `${api}/activities?start=${encodeURIComponent(windowStart)}&end=${encodeURIComponent(windowEnd)}&types=${types.join(',')}`,
  {
    headers: { Authorization: `Bearer ${token}` },
  },
)
if (!list.ok) {
  console.error('list failed', list.status, await list.text())
  process.exit(1)
}
// Normalize timestamps via Date.parse so "2026-11-10T02:49:14Z" and ".000Z" compare equal.
const norm = (t, title) => `${Date.parse(t)}|${title}`
const existing = new Set((await list.json()).data.map((a) => norm(a.start_time, a.title)))

let inserted = 0,
  skipped = 0,
  failed = 0
for (const a of data.activities) {
  const key = norm(a.start_time, a.title)
  if (existing.has(key)) {
    skipped++
    continue
  }
  const res = await fetch(`${api}/activities`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(a),
  })
  if (res.ok) {
    inserted++
    console.log('inserted', a.activity_type, a.start_time)
  } else {
    failed++
    console.error('FAILED', a.activity_type, a.start_time, res.status, await res.text())
  }
}
console.log(JSON.stringify({ inserted, skipped, failed }))
process.exit(failed ? 1 : 0)
