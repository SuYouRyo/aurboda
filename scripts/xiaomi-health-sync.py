#!/usr/bin/env python3
"""One-shot Xiaomi Health (mi-fitness) cloud sync for 拾序 Aevia.

Invoked on demand by the authenticated `/health/xiaomi/sync` route when the
user opens the app / taps sync. It:
  1. asks the local mi-fitness API bridge to sync the bound Xiaomi account's
     cloud data into the shared mi-fitness SQLite cache (using the bound user's
     X-API-Key, so data is isolated per Xiaomi account),
  2. reads that user's rows from the mi-fitness SQLite cache for the recent
     window,
  3. imports daily activity metrics, daily point metrics (heart rate, resting
     heart rate, SpO2, stress) and sleep sessions into the Aurboda backend for
     the requesting Aevia user (Bearer token comes from env, never argv).

No background process or scheduler is started here. One invocation = one
foreground sync.

Env:
  AURBODA_TOKEN         (required) Bearer token of the requesting Aevia user
  AURBODA_URL           default http://127.0.0.1:3900
  MI_FITNESS_API_KEY    (required) mi-fitness API key bound to the Xiaomi account
  MI_FITNESS_USER_ID    (required) Xiaomi user id bound to that key
  MI_FITNESS_BRIDGE_URL default http://127.0.0.1:8321
  XIAOMI_SYNC_DAYS      default 7 (1..30)
  MI_FITNESS_DB         default /root/.local/share/mi-fitness-mcp/mi_fitness.db
"""
from __future__ import annotations

import contextlib
import datetime as dt
import fcntl
import json
import os
import sqlite3
import sys
import urllib.error
import urllib.request
from zoneinfo import ZoneInfo

BASE = os.environ.get("AURBODA_URL", "http://127.0.0.1:3900").rstrip("/")
TOKEN = os.environ.get("AURBODA_TOKEN", "").strip()
DB_PATH = os.environ.get("MI_FITNESS_DB", "/root/.local/share/mi-fitness-mcp/mi_fitness.db")
BRIDGE_URL = os.environ.get("MI_FITNESS_BRIDGE_URL", "http://127.0.0.1:8321").rstrip("/")
MI_API_KEY = os.environ.get("MI_FITNESS_API_KEY", "").strip()
MI_USER_ID = os.environ.get("MI_FITNESS_USER_ID", "").strip()
LOCK_PATH = os.environ.get("XIAOMI_SYNC_LOCK", "/tmp/aevia-xiaomi-health-sync.lock")
TZ = ZoneInfo("Asia/Shanghai")


def fail(message: str, **extra) -> None:
    payload = {"success": False, "error": message, **extra}
    print(json.dumps(payload, ensure_ascii=False))
    sys.exit(1)


def http_json(method: str, path: str, body: dict | None = None, timeout: int = 30, headers: dict | None = None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    h = {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"}
    if headers:
        h.update(headers)
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw) if raw else {}
        except Exception:
            parsed = {"raw": raw[:500]}
        return err.code, parsed


def bridge_sync(start_date: dt.date, end_date: dt.date) -> str:
    """Sync the bound Xiaomi account via the local mi-fitness API bridge."""
    body = {
        "start_date": start_date.isoformat(),
        "end_date": end_date.isoformat(),
        "background": False,
    }
    req = urllib.request.Request(
        BRIDGE_URL + "/api/sync",
        data=json.dumps(body).encode("utf-8"),
        method="POST",
        headers={"X-API-Key": MI_API_KEY, "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            raw = resp.read().decode("utf-8", "replace")
            parsed = json.loads(raw) if raw else {}
            if isinstance(parsed, dict) and parsed.get("status") == "error":
                fail("mi-fitness cloud sync failed", detail=str(parsed.get("error", ""))[:300])
            return "ok"
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        try:
            detail = json.loads(raw).get("detail", raw)
        except Exception:
            detail = raw
        fail(f"mi-fitness cloud sync failed ({err.code})", detail=str(detail)[:300])
    except urllib.error.URLError as err:
        fail("mi-fitness bridge unreachable", detail=str(err)[:200])
    return "ok"


def iso_with_tz(value: str) -> dt.datetime:
    parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=TZ)
    return parsed.astimezone(TZ)


def utc_z(value: dt.datetime) -> str:
    return value.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def build_sleep_payload(row) -> dict | None:
    start_at, end_at, stages_raw, score, is_nap = row
    try:
        start = iso_with_tz(start_at)
        end = iso_with_tz(end_at)
    except Exception:
        return None
    if end <= start:
        return None
    stage_code = {"awake": 1, "light": 4, "deep": 5, "rem": 6}
    stages = []
    try:
        raw_stages = json.loads(stages_raw) if stages_raw else []
    except Exception:
        raw_stages = []
    if isinstance(raw_stages, list):
        cursor = start
        for item in raw_stages:
            if not isinstance(item, dict):
                continue
            name = str(item.get("stage", "")).lower()
            minutes = item.get("minutes")
            if name not in stage_code or not isinstance(minutes, (int, float)) or minutes <= 0:
                continue
            seg_end = min(end, cursor + dt.timedelta(minutes=float(minutes)))
            if seg_end <= cursor:
                continue
            stages.append({"startTime": utc_z(cursor), "endTime": utc_z(seg_end), "stage": stage_code[name]})
            cursor = seg_end
        if stages and cursor < end:
            stages[-1]["endTime"] = utc_z(end)
    data = {}
    if stages:
        data["stages"] = stages
    if score is not None:
        data["sleep_score"] = score
    if is_nap:
        data["is_nap"] = True
    return {
        "activity_type": "nap" if is_nap else "sleep",
        "start_time": utc_z(start),
        "end_time": utc_z(end),
        "title": "小米健康睡眠",
        "data": data,
    }


def main() -> None:
    if not TOKEN:
        fail("missing auth token")
    if not MI_API_KEY or not MI_USER_ID:
        fail("小米账号尚未绑定，请先在数据采集页连接小米账号")

    try:
        days = int(os.environ.get("XIAOMI_SYNC_DAYS", "7"))
    except ValueError:
        days = 7
    days = max(1, min(30, days))

    today = dt.datetime.now(TZ).date()
    start_date = today - dt.timedelta(days=days - 1)
    end_date = today

    lock_file = open(LOCK_PATH, "a+")
    with contextlib.suppress(Exception):
        fcntl.flock(lock_file, fcntl.LOCK_EX)

    if not os.path.exists(DB_PATH):
        fail("mi-fitness database not found; server bridge is not configured")

    cli_summary = bridge_sync(start_date, end_date)

    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=15)
    conn.row_factory = sqlite3.Row
    cur = conn.cursor()
    start_iso = start_date.isoformat()
    end_iso = end_date.isoformat()
    uid = MI_USER_ID

    cum_items: list[dict] = []
    point_items: list[dict] = []

    rows = cur.execute(
        "SELECT date, steps, distance_m, active_kcal FROM daily_activity "
        "WHERE user_id = ? AND date >= ? AND date <= ? ORDER BY date",
        (uid, start_iso, end_iso),
    ).fetchall()
    daily_dates = []
    for row in rows:
        t = f"{row['date']}T04:00:00Z"
        daily_dates.append(row["date"])
        if row["steps"] is not None:
            cum_items.append({"metric": "steps", "time": t, "unit": "count", "value": row["steps"]})
        if row["distance_m"] is not None:
            cum_items.append({"metric": "distance", "time": t, "unit": "m", "value": row["distance_m"]})
        if row["active_kcal"] is not None:
            cum_items.append({"metric": "calories_active", "time": t, "unit": "kcal", "value": row["active_kcal"]})

    spo2_rows = cur.execute(
        "SELECT substr(timestamp,1,10) d, AVG(spo2_pct) v FROM spo2_samples "
        "WHERE user_id = ? AND substr(timestamp,1,10) >= ? AND substr(timestamp,1,10) <= ? GROUP BY d",
        (uid, start_iso, end_iso),
    ).fetchall()
    spo2_map = {r["d"]: r["v"] for r in spo2_rows}

    stress_rows = cur.execute(
        "SELECT substr(timestamp,1,10) d, AVG(stress_score) v FROM stress_samples "
        "WHERE user_id = ? AND substr(timestamp,1,10) >= ? AND substr(timestamp,1,10) <= ? GROUP BY d",
        (uid, start_iso, end_iso),
    ).fetchall()
    stress_map = {r["d"]: r["v"] for r in stress_rows}

    hr_rows = cur.execute(
        "SELECT substr(timestamp,1,10) d, sample_type, AVG(bpm) v FROM heart_rate_samples "
        "WHERE user_id = ? AND substr(timestamp,1,10) >= ? AND substr(timestamp,1,10) <= ? GROUP BY d, sample_type",
        (uid, start_iso, end_iso),
    ).fetchall()
    hr_map: dict[str, dict[str, float]] = {}
    for r in hr_rows:
        hr_map.setdefault(r["d"], {})[r["sample_type"]] = r["v"]

    body_rows = cur.execute(
        "SELECT timestamp, weight_kg, body_fat_pct, muscle_mass_kg, water_pct, bone_mass_kg, basal_metabolism_kcal "
        "FROM body_measurements WHERE user_id = ? AND substr(timestamp,1,10) >= ? AND substr(timestamp,1,10) <= ? ORDER BY timestamp",
        (uid, start_iso, end_iso),
    ).fetchall()
    body_metrics = 0
    for br in body_rows:
        try:
            bt = utc_z(iso_with_tz(br["timestamp"]))
        except Exception:
            continue
        def add_body(metric, value, unit):
            nonlocal_body_metrics[0] += 1
            point_items.append({"metric": metric, "source": "mi-fitness", "time": bt, "unit": unit, "value": value})
        nonlocal_body_metrics = [0]
        if br["weight_kg"] is not None:
            add_body("weight", br["weight_kg"], "kg")
        if br["body_fat_pct"] is not None:
            add_body("body_fat", br["body_fat_pct"], "%")
        if br["muscle_mass_kg"] is not None:
            add_body("lean_body_mass", br["muscle_mass_kg"], "kg")
        if br["bone_mass_kg"] is not None:
            add_body("bone_mass", br["bone_mass_kg"], "kg")
        if br["weight_kg"] is not None and br["water_pct"] is not None:
            add_body("body_water_mass", round(br["weight_kg"] * br["water_pct"] / 100.0, 2), "kg")
        if br["basal_metabolism_kcal"] is not None:
            add_body("basal_metabolic_rate", br["basal_metabolism_kcal"], "kcal")
        body_metrics += nonlocal_body_metrics[0]

    all_days = sorted(set(daily_dates) | set(spo2_map) | set(stress_map) | set(hr_map))
    for d in all_days:
        t = f"{d}T04:00:00Z"
        if d in spo2_map:
            point_items.append({"metric": "spo2", "source": "mi-fitness", "time": t, "unit": "%", "value": round(spo2_map[d], 1)})
        if d in stress_map:
            point_items.append({"metric": "stress_level", "source": "mi-fitness", "time": t, "unit": "score", "value": round(stress_map[d], 1)})
        types = hr_map.get(d, {})
        if "resting" in types:
            point_items.append({"metric": "resting_heart_rate", "source": "mi-fitness", "time": t, "unit": "bpm", "value": round(types["resting"])})
        if "passive" in types:
            point_items.append({"metric": "heart_rate", "source": "mi-fitness", "time": t, "unit": "bpm", "value": round(types["passive"])})

    imported_metrics = 0
    if cum_items:
        status, body = http_json("POST", "/metrics/bulk", {"source": "aurboda", "data": cum_items})
        if status < 200 or status >= 300:
            fail(f"metrics import failed ({status})", detail=body)
        imported_metrics += len(cum_items)
    if point_items:
        status, body = http_json("POST", "/metrics/bulk", {"source": "mi-fitness", "data": point_items})
        if status < 200 or status >= 300:
            fail(f"point metrics import failed ({status})", detail=body)
        imported_metrics += len(point_items)

    sleep_rows = cur.execute(
        "SELECT start_at, end_at, stages, sleep_score, is_nap FROM sleep_sessions "
        "WHERE user_id = ? AND substr(start_at,1,10) >= ? AND substr(start_at,1,10) <= ? ORDER BY start_at",
        (uid, start_iso, end_iso),
    ).fetchall()

    existing_activities: list[dict] = []
    try:
        q_start = utc_z(dt.datetime.combine(start_date - dt.timedelta(days=1), dt.time.min, TZ))
        q_end = utc_z(dt.datetime.combine(end_date + dt.timedelta(days=2), dt.time.min, TZ))
        status, body = http_json("GET", f"/activities?start={q_start}&end={q_end}")
        if 200 <= status < 300:
            for act in body.get("data", []) if isinstance(body, dict) else []:
                if not act.get("start_time"):
                    continue
                try:
                    existing_activities.append({
                        "start": iso_with_tz(act["start_time"]).timestamp(),
                        "type": act.get("activity_type") or "",
                        "title": act.get("title") or "",
                    })
                except Exception:
                    pass
    except Exception:
        existing_activities = []

    sleep_imported = 0
    sleep_skipped = 0
    for row in sleep_rows:
        payload = build_sleep_payload(row)
        if not payload:
            continue
        start_ts = iso_with_tz(payload["start_time"]).timestamp()
        if any(abs(start_ts - e["start"]) <= 120 and e["type"] in ("sleep", "nap") for e in existing_activities):
            sleep_skipped += 1
            continue
        status, body = http_json("POST", "/activities", payload)
        if 200 <= status < 300:
            sleep_imported += 1
            existing_activities.append({"start": start_ts, "type": payload["activity_type"], "title": payload["title"]})
        else:
            fail(f"sleep import failed ({status})", detail=body)

    # Workouts -> /activities. Map mi-fitness workout types onto Aurboda's built-in exercise types.
    workout_map = {
        "running": "running",
        "walking": "walking",
        "cycling": "biking",
        "outdoor_cycling": "biking",
        "indoor_cycling": "biking_stationary",
        "swimming": "swimming_pool",
        "strength": "strength_training",
        "strength_training": "strength_training",
        "yoga": "yoga",
        "hiking": "hiking",
        "jump_rope": "jump_rope",
        "elliptical": "elliptical",
        "rowing": "rowing_machine",
        "stair_climbing": "stair_climbing",
        "hiit": "high_intensity_interval_training",
        "dance": "dancing",
        "dancing": "dancing",
        "other": "other_workout",
        "esports": "other_workout",
    }
    workout_rows = cur.execute(
        "SELECT activity_type, start_at, end_at, duration_minutes, distance_m, calories_kcal, "
        "avg_heart_rate_bpm, max_heart_rate_bpm, total_steps FROM workouts "
        "WHERE user_id = ? AND substr(start_at,1,10) >= ? AND substr(start_at,1,10) <= ? ORDER BY start_at",
        (uid, start_iso, end_iso),
    ).fetchall()
    workouts_imported = 0
    workouts_skipped = 0
    workouts_failed = 0
    workout_errors: list[str] = []
    for wr in workout_rows:
        try:
            start = iso_with_tz(wr["start_at"])
            end = iso_with_tz(wr["end_at"]) if wr["end_at"] else None
        except Exception:
            continue
        if end is not None and end <= start:
            continue
        start_ts = start.timestamp()
        if any(abs(start_ts - e["start"]) <= 120 for e in existing_activities):
            workouts_skipped += 1
            continue
        raw_type = str(wr["activity_type"] or "other").lower()
        mapped = workout_map.get(raw_type, "other_workout")
        wdata = {"source": "mi-fitness", "mi_activity_type": raw_type}
        for key, out_key in (
            ("duration_minutes", "duration_minutes"),
            ("distance_m", "distance_m"),
            ("calories_kcal", "calories_kcal"),
            ("avg_heart_rate_bpm", "avg_heart_rate_bpm"),
            ("max_heart_rate_bpm", "max_heart_rate_bpm"),
            ("total_steps", "total_steps"),
        ):
            val = wr[key]
            if val is not None:
                wdata[out_key] = val
        payload = {
            "activity_type": mapped,
            "start_time": utc_z(start),
            "title": f"小米运动：{raw_type}",
            "data": wdata,
        }
        if end is not None:
            payload["end_time"] = utc_z(end)
        status, body = http_json("POST", "/activities", payload)
        if 200 <= status < 300:
            workouts_imported += 1
            existing_activities.append({"start": start_ts, "type": mapped, "title": payload["title"]})
        elif status == 400:
            # Already-existing same instant or unknown type: count as failed but keep the rest of sync.
            workouts_failed += 1
            workout_errors.append(str(body)[:160])
        else:
            workouts_failed += 1
            workout_errors.append(f"HTTP {status}")

    # Abnormal heart beat events -> catalog health activity type.
    abnormal_rows = cur.execute(
        "SELECT event_id, start_at, end_at, duration_seconds FROM abnormal_heart_beat_events "
        "WHERE user_id = ? AND substr(start_at,1,10) >= ? AND substr(start_at,1,10) <= ? ORDER BY start_at",
        (uid, start_iso, end_iso),
    ).fetchall()
    abnormal_imported = 0
    for ar in abnormal_rows:
        try:
            start = iso_with_tz(ar["start_at"])
            end = iso_with_tz(ar["end_at"]) if ar["end_at"] else None
        except Exception:
            continue
        start_ts = start.timestamp()
        if any(abs(start_ts - e["start"]) <= 120 and e["type"] == "rapid_pounding_or_fluttering_heartbeat" for e in existing_activities):
            continue
        payload = {
            "activity_type": "rapid_pounding_or_fluttering_heartbeat",
            "start_time": utc_z(start),
            "title": "小米健康：异常心率",
            "data": {
                "source": "mi-fitness",
                "event_id": ar["event_id"],
                "duration_seconds": ar["duration_seconds"],
            },
        }
        if end is not None:
            payload["end_time"] = utc_z(end)
        status, body = http_json("POST", "/activities", payload)
        if 200 <= status < 300:
            abnormal_imported += 1
            existing_activities.append({"start": start_ts, "type": "rapid_pounding_or_fluttering_heartbeat", "title": payload["title"]})

    summary = {
        "success": True,
        "synced_at": dt.datetime.now(TZ).isoformat(timespec="seconds"),
        "range_days": days,
        "start_date": start_iso,
        "end_date": end_iso,
        "xiaomi_user_id": uid,
        "metrics_imported": imported_metrics,
        "metric_points": {
            "daily_activity_days": len(daily_dates),
            "steps": sum(1 for x in cum_items if x["metric"] == "steps"),
            "heart_rate": sum(1 for x in point_items if x["metric"] == "heart_rate"),
            "resting_heart_rate": sum(1 for x in point_items if x["metric"] == "resting_heart_rate"),
            "spo2": sum(1 for x in point_items if x["metric"] == "spo2"),
            "stress_level": sum(1 for x in point_items if x["metric"] == "stress_level"),
            "body_measurements": body_metrics,
        },
        "sleep_imported": sleep_imported,
        "sleep_skipped": sleep_skipped,
        "workouts_imported": workouts_imported,
        "workouts_skipped": workouts_skipped,
        "workouts_failed": workouts_failed,
        "workout_errors": workout_errors[:3],
        "abnormal_heart_beat_imported": abnormal_imported,
        "bridge": cli_summary,
    }
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001
        fail(f"unexpected error: {exc}")