// Unified health timeline: merges Aurboda's already-verified read endpoints into
// one per-day view. READ-ONLY — never writes/syncs data (goal rule #8).
//   GET /metrics/bucketed  -> steps/spo2/stress/resting_heart_rate
//   GET /sleep-debt        -> slept_minutes / debt (uses Aurboda's wake-date attribution)
//   GET /activities        -> sleep/running/esports sessions
// Usage: TOKEN_FILE=/path/to/token API=http://127.0.0.1:3900 \
//        START=2026-11-01 END=2026-11-20 TZ=Asia/Shanghai node timeline-view.mjs
import fs from 'node:fs'

const token = fs.readFileSync(process.env.TOKEN_FILE, 'utf8').trim()
const api = process.env.API || 'http://127.0.0.1:3900'
const start = process.env.START || '2026-11-01'
const end = process.env.END || '2026-11-20'
const tz = process.env.TZ || 'Asia/Shanghai'
const H = { Authorization: `Bearer ${token}` }

const get = async (path) => {
  const r = await fetch(`${api}${path}`, { headers: H })
  if (!r.ok) throw new Error(`${path} -> ${r.status} ${await r.text()}`)
  return r.json()
}
const shDate = (utcIso) => new Date(utcIso).toLocaleDateString('en-CA', { timeZone: tz })
// bucketed buckets are laid from `start` local date; start = local midnight of START in UTC.
const bucketStart = new Date(`${start}T00:00:00+08:00`).toISOString()
const bucketEnd = new Date(`${end}T23:59:59+08:00`).toISOString()

const [buck, debt, acts] = await Promise.all([
  get(
    `/metrics/bucketed?start=${encodeURIComponent(bucketStart)}&end=${encodeURIComponent(bucketEnd)}&bucket=1d&metrics=steps,spo2,stress_level,resting_heart_rate&tz=${encodeURIComponent(tz)}`,
  ),
  get(`/sleep-debt?start=${start}&end=${end}&tz=${encodeURIComponent(tz)}`),
  get(`/activities?start=${encodeURIComponent(bucketStart)}&end=${encodeURIComponent(bucketEnd)}`),
])
if (!buck.success || !debt.success) throw new Error('upstream read failed')

const avg = (m, ms) => (m in ms ? (ms[m].avg ?? null) : null)
const lines = new Map()
const row = (date) => {
  if (!lines.has(date)) lines.set(date, { date, metrics: {}, sleep: null, activities: [] })
  return lines.get(date)
}

for (const b of buck.buckets || []) {
  const d = shDate(b.start)
  const r = row(d)
  r.metrics = {
    steps: avg('steps', b.metrics),
    spo2: avg('spo2', b.metrics),
    stress_level: avg('stress_level', b.metrics),
    resting_heart_rate: avg('resting_heart_rate', b.metrics),
  }
}
for (const day of debt.data?.days || []) {
  row(day.date).sleep = {
    slept_minutes: day.slept_minutes,
    debt_minutes: day.debt_minutes,
    severity: day.severity,
  }
}
for (const a of acts.data || []) {
  const d = shDate(a.start_time)
  // Sleep attribution is taken from /sleep-debt (wake-date), so skip sleep here
  // to avoid a double/offset lane; keep only workout-type sessions.
  if (a.activity_type === 'sleep') continue
  row(d).activities.push({
    type: a.activity_type,
    title: a.title,
    duration: a.duration ?? null,
    data: a.data || {},
  })
}

const out = [...lines.values()].sort((x, y) => x.date.localeCompare(y.date))
console.log(JSON.stringify({ range: { start, end, tz }, days: out }, null, 2))
