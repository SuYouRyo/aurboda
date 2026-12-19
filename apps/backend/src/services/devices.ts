/**
 * Device identity: registration, authorisation and revocation.
 *
 * Design (stage 2, 拾序 client):
 *  - A device belongs to exactly one user and is identified by a client-chosen
 *    opaque device id (stable per install). Registration is idempotent: the same
 *    (username, device_id) pair updates its label rather than creating a second row.
 *  - A device carries a *grant* per data domain. The client may collect a domain
 *    only while that domain is granted; revoking drops the grant and the client
 *    must stop. Revoking the device revokes all its grants.
 *  - Revocation is soft (revoked_at), so history stays auditable; a revoked
 *    device cannot be re-authorised without a fresh registration.
 *
 * Table lives in the central DB: identities span devices and must be visible
 * before any per-user database is opened.
 */

import type { Queryable } from '../db/pool.ts'

export const DEVICE_DOMAINS = ['health', 'location', 'app_usage'] as const
export type DeviceDomain = (typeof DEVICE_DOMAINS)[number]

export const CREATE_DEVICES_TABLE = `
  CREATE TABLE IF NOT EXISTS devices (
    username     VARCHAR(255) NOT NULL,
    device_id    VARCHAR(255) NOT NULL,
    label        VARCHAR(255),
    platform     VARCHAR(64),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at   TIMESTAMPTZ,
    PRIMARY KEY (username, device_id)
  )
`

export const CREATE_DEVICE_GRANTS_TABLE = `
  CREATE TABLE IF NOT EXISTS device_domain_grants (
    username   VARCHAR(255) NOT NULL,
    device_id  VARCHAR(255) NOT NULL,
    domain     VARCHAR(32) NOT NULL,
    granted    BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (username, device_id, domain)
  )
`

export const CREATE_DEVICES_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_devices_username ON devices (username)',
]

export interface DeviceRow {
  username: string
  device_id: string
  label: string | null
  platform: string | null
  created_at: Date
  last_seen_at: Date
  revoked_at: Date | null
  grants: Record<DeviceDomain, boolean>
}

export type DeviceOutcome =
  | { ok: true; device: DeviceRow }
  | { ok: false; reason: 'not_found' | 'revoked' | 'invalid_domain' }

const emptyGrants = (): Record<DeviceDomain, boolean> => ({
  app_usage: false,
  health: false,
  location: false,
})

export interface DeviceApi {
  /** Register or refresh a device. Idempotent on (username, device_id). */
  registerDevice: (
    username: string,
    deviceId: string,
    opts?: { label?: string | null; platform?: string | null },
  ) => Promise<DeviceOutcome>
  /** Grant (granted=true) or revoke (granted=false) one data domain for a device. */
  setDeviceGrant: (
    username: string,
    deviceId: string,
    domain: string,
    granted: boolean,
  ) => Promise<DeviceOutcome>
  /** Soft-revoke a device: all its grants stop counting. */
  revokeDevice: (username: string, deviceId: string) => Promise<boolean>
  /** List a user's devices, newest activity first. */
  listDevices: (username: string) => Promise<DeviceRow[]>
  /** Read one device, or null when it does not exist. */
  getDevice: (username: string, deviceId: string) => Promise<DeviceRow | null>
  /** True only when the device is registered, not revoked, and the domain is granted. */
  isDeviceGranted: (username: string, deviceId: string, domain: DeviceDomain) => Promise<boolean>
  /** Touch last_seen_at; best-effort, never throws into a request path. */
  touchDevice: (username: string, deviceId: string) => Promise<void>
}

export const createDeviceApi = (getClient: () => Promise<Queryable>): DeviceApi => {
  const readGrants = async (client: Queryable, username: string, deviceId: string) => {
    const grants = emptyGrants()
    const { rows } = await client.query<{ domain: string; granted: boolean }>(
      'SELECT domain, granted FROM device_domain_grants WHERE username = $1 AND device_id = $2',
      [username, deviceId],
    )
    for (const row of rows) {
      if ((DEVICE_DOMAINS as readonly string[]).includes(row.domain)) {
        grants[row.domain as DeviceDomain] = row.granted
      }
    }
    return grants
  }

  const toDevice = async (client: Queryable, row: Record<string, unknown>): Promise<DeviceRow> => ({
    created_at: row.created_at as Date,
    device_id: row.device_id as string,
    grants: await readGrants(client, row.username as string, row.device_id as string),
    label: (row.label as string | null) ?? null,
    last_seen_at: row.last_seen_at as Date,
    platform: (row.platform as string | null) ?? null,
    revoked_at: (row.revoked_at as Date | null) ?? null,
    username: row.username as string,
  })

  const registerDevice: DeviceApi['registerDevice'] = async (username, deviceId, opts) => {
    const client = await getClient()
    const { rows } = await client.query(
      `INSERT INTO devices (username, device_id, label, platform)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (username, device_id) DO UPDATE
         SET label = COALESCE(EXCLUDED.label, devices.label),
             platform = COALESCE(EXCLUDED.platform, devices.platform),
             last_seen_at = NOW()
       RETURNING *`,
      [username, deviceId, opts?.label ?? null, opts?.platform ?? null],
    )
    const device = await toDevice(client, rows[0])
    if (device.revoked_at) return { ok: false, reason: 'revoked' }
    return { device, ok: true }
  }

  const setDeviceGrant: DeviceApi['setDeviceGrant'] = async (username, deviceId, domain, granted) => {
    if (!(DEVICE_DOMAINS as readonly string[]).includes(domain)) {
      return { ok: false, reason: 'invalid_domain' }
    }
    const client = await getClient()
    const { rows: dev } = await client.query('SELECT * FROM devices WHERE username = $1 AND device_id = $2', [
      username,
      deviceId,
    ])
    if (dev.length === 0) return { ok: false, reason: 'not_found' }
    const deviceRow = dev[0]
    if (deviceRow.revoked_at) return { ok: false, reason: 'revoked' }

    await client.query(
      `INSERT INTO device_domain_grants (username, device_id, domain, granted)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (username, device_id, domain) DO UPDATE
         SET granted = EXCLUDED.granted, updated_at = NOW()`,
      [username, deviceId, domain, granted],
    )
    return { device: await toDevice(client, deviceRow), ok: true }
  }

  const revokeDevice: DeviceApi['revokeDevice'] = async (username, deviceId) => {
    const client = await getClient()
    const { rowCount } = await client.query(
      'UPDATE devices SET revoked_at = NOW() WHERE username = $1 AND device_id = $2 AND revoked_at IS NULL',
      [username, deviceId],
    )
    return (rowCount ?? 0) > 0
  }

  const listDevices: DeviceApi['listDevices'] = async (username) => {
    const client = await getClient()
    const { rows } = await client.query(
      'SELECT * FROM devices WHERE username = $1 ORDER BY last_seen_at DESC',
      [username],
    )
    const out: DeviceRow[] = []
    for (const row of rows) out.push(await toDevice(client, row))
    return out
  }

  const getDevice: DeviceApi['getDevice'] = async (username, deviceId) => {
    const client = await getClient()
    const { rows } = await client.query('SELECT * FROM devices WHERE username = $1 AND device_id = $2', [
      username,
      deviceId,
    ])
    return rows.length === 0 ? null : toDevice(client, rows[0])
  }

  const isDeviceGranted: DeviceApi['isDeviceGranted'] = async (username, deviceId, domain) => {
    const client = await getClient()
    const { rows } = await client.query(
      `SELECT 1 FROM devices d
       JOIN device_domain_grants g
         ON g.username = d.username AND g.device_id = d.device_id AND g.domain = $3
       WHERE d.username = $1 AND d.device_id = $2 AND d.revoked_at IS NULL AND g.granted = TRUE`,
      [username, deviceId, domain],
    )
    return rows.length > 0
  }

  const touchDevice: DeviceApi['touchDevice'] = async (username, deviceId) => {
    try {
      const client = await getClient()
      await client.query('UPDATE devices SET last_seen_at = NOW() WHERE username = $1 AND device_id = $2', [
        username,
        deviceId,
      ])
    } catch {
      // Best effort: a failed touch must never fail the data request itself.
    }
  }

  return {
    getDevice,
    isDeviceGranted,
    listDevices,
    registerDevice,
    revokeDevice,
    setDeviceGrant,
    touchDevice,
  }
}
