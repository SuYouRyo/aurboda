import { Client } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'

import { getTestConnectionUri, startTestDb, stopTestDb } from '../test/db-test-helper.ts'
import {
  createDeviceApi,
  CREATE_DEVICE_GRANTS_TABLE,
  CREATE_DEVICES_INDEXES,
  CREATE_DEVICES_TABLE,
  type DeviceApi,
} from './devices.ts'

const CONTAINER_TIMEOUT = 120_000

/**
 * Stage 2 acceptance: device registration / domain grants / revocation.
 * Real PostgreSQL in a throwaway container; never production.
 */
describe('Devices integration', () => {
  let client: Client
  let api: DeviceApi

  beforeAll(async () => {
    await startTestDb()
    client = new Client({ connectionString: getTestConnectionUri() })
    await client.connect()
    await client.query(CREATE_DEVICES_TABLE)
    await client.query(CREATE_DEVICE_GRANTS_TABLE)
    for (const stmt of CREATE_DEVICES_INDEXES) await client.query(stmt)
    api = createDeviceApi(async () => client)
  }, CONTAINER_TIMEOUT)

  afterAll(async () => {
    await client?.end().catch(() => {})
    await stopTestDb()
  })

  beforeEach(async () => {
    await client.query('DELETE FROM device_domain_grants')
    await client.query('DELETE FROM devices')
  })

  test('register creates a device with no grants by default', async () => {
    const out = await api.registerDevice('alice', 'dev-1', { label: 'Pixel', platform: 'android' })
    expect(out.ok).toBe(true)
    if (!out.ok) return
    expect(out.device.label).toBe('Pixel')
    expect(out.device.grants).toEqual({ app_usage: false, health: false, location: false })
    expect(out.device.revoked_at).toBeNull()
  })

  test('register is idempotent on (username, device_id)', async () => {
    await api.registerDevice('alice', 'dev-1', { label: 'First' })
    const second = await api.registerDevice('alice', 'dev-1', { label: 'Second' })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.device.label).toBe('Second')
    const { rows } = await client.query('SELECT count(*)::int AS n FROM devices')
    expect(rows[0].n).toBe(1)
  })

  test('the same device id under two users is two independent devices', async () => {
    await api.registerDevice('alice', 'dev-X')
    await api.registerDevice('bob', 'dev-X')
    expect(await api.isDeviceGranted('alice', 'dev-X', 'location')).toBe(false)
    const { rows } = await client.query('SELECT count(*)::int AS n FROM devices')
    expect(rows[0].n).toBe(2)
  })

  test('grant then revoke a single domain toggles isGranted', async () => {
    await api.registerDevice('alice', 'dev-1')
    const granted = await api.setDeviceGrant('alice', 'dev-1', 'location', true)
    expect(granted.ok).toBe(true)
    expect(await api.isDeviceGranted('alice', 'dev-1', 'location')).toBe(true)

    await api.setDeviceGrant('alice', 'dev-1', 'location', false)
    expect(await api.isDeviceGranted('alice', 'dev-1', 'location')).toBe(false)
  })

  test('granting one domain does not grant the others', async () => {
    await api.registerDevice('alice', 'dev-1')
    await api.setDeviceGrant('alice', 'dev-1', 'health', true)
    expect(await api.isDeviceGranted('alice', 'dev-1', 'health')).toBe(true)
    expect(await api.isDeviceGranted('alice', 'dev-1', 'location')).toBe(false)
    expect(await api.isDeviceGranted('alice', 'dev-1', 'app_usage')).toBe(false)
  })

  test('an unknown domain is rejected', async () => {
    await api.registerDevice('alice', 'dev-1')
    const out = await api.setDeviceGrant('alice', 'dev-1', 'telepathy', true)
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('invalid_domain')
  })

  test('granting a device that was never registered is refused', async () => {
    const out = await api.setDeviceGrant('alice', 'ghost', 'location', true)
    expect(out.ok).toBe(false)
    if (out.ok) return
    expect(out.reason).toBe('not_found')
  })

  test('revoking a device stops every grant from counting', async () => {
    await api.registerDevice('alice', 'dev-1')
    await api.setDeviceGrant('alice', 'dev-1', 'location', true)
    await api.setDeviceGrant('alice', 'dev-1', 'health', true)
    expect(await api.isDeviceGranted('alice', 'dev-1', 'location')).toBe(true)

    expect(await api.revokeDevice('alice', 'dev-1')).toBe(true)

    expect(await api.isDeviceGranted('alice', 'dev-1', 'location')).toBe(false)
    expect(await api.isDeviceGranted('alice', 'dev-1', 'health')).toBe(false)

    // A revoked device cannot be re-granted.
    const regrant = await api.setDeviceGrant('alice', 'dev-1', 'location', true)
    expect(regrant.ok).toBe(false)
    if (regrant.ok) return
    expect(regrant.reason).toBe('revoked')
  })

  test('revoking one device leaves the user\'s other devices alone', async () => {
    await api.registerDevice('alice', 'phone')
    await api.registerDevice('alice', 'tablet')
    await api.setDeviceGrant('alice', 'phone', 'location', true)
    await api.setDeviceGrant('alice', 'tablet', 'location', true)

    await api.revokeDevice('alice', 'phone')

    expect(await api.isDeviceGranted('alice', 'phone', 'location')).toBe(false)
    expect(await api.isDeviceGranted('alice', 'tablet', 'location')).toBe(true)
  })

  test('revoke is idempotent', async () => {
    await api.registerDevice('alice', 'dev-1')
    expect(await api.revokeDevice('alice', 'dev-1')).toBe(true)
    expect(await api.revokeDevice('alice', 'dev-1')).toBe(false)
  })

  test('list returns only the user\'s devices with their grants', async () => {
    await api.registerDevice('alice', 'a1')
    await api.registerDevice('alice', 'a2')
    await api.registerDevice('bob', 'b1')
    await api.setDeviceGrant('alice', 'a1', 'location', true)

    const devices = await api.listDevices('alice')
    expect(devices.map((d) => d.device_id).sort()).toEqual(['a1', 'a2'])
    const a1 = devices.find((d) => d.device_id === 'a1')!
    expect(a1.grants.location).toBe(true)
  })

  test('touch only updates last_seen_at and never throws for a missing device', async () => {
    const out = await api.registerDevice('alice', 'dev-1')
    if (!out.ok) return
    const before = out.device.last_seen_at.getTime()
    await new Promise((r) => setTimeout(r, 5))
    await api.touchDevice('alice', 'dev-1')
    const after = await api.getDevice('alice', 'dev-1')
    expect(after!.last_seen_at.getTime()).toBeGreaterThanOrEqual(before)
    // Missing device: must resolve, not reject.
    await expect(api.touchDevice('alice', 'nope')).resolves.toBeUndefined()
  })
})
