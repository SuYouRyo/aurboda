import {
  type AddNamedLocationBody,
  addNamedLocationBodySchema,
  type AddNamedLocationResponse,
  type DetectedLocationsQuery,
  detectedLocationsQuerySchema,
  type DetectedLocationsResponse,
  type LocationsQuery,
  locationsQuerySchema,
  type LocationsResponse,
  type LocationSummaryQuery,
  locationSummaryQuerySchema,
  type LocationSummaryResponse,
  type NamedLocationsResponse,
  type OvernightStaysQuery,
  overnightStaysQuerySchema,
  type OvernightStaysResponse,
  type PlacesSummaryQuery,
  placesSummaryQuerySchema,
  type PlacesSummaryResponse,
  type RawLocationsQuery,
  rawLocationsQuerySchema,
  type RawLocationsResponse,
  type PromoteDetectedLocationBody,
  promoteDetectedLocationBodySchema,
  type UpdateNamedLocationBody,
  updateNamedLocationBodySchema,
} from '@aurboda/api-spec'

import {
  getDetectedLocations as getStoredDetectedLocations,
  getLocationStays,
  insertLocationStay,
} from '../db/index.ts'
import {
  deleteNamedLocation,
  getDetectedLocations,
  getNamedLocations,
  getRawLocationPoints,
  insertNamedLocation,
  type NamedLocationsChanged,
  updateNamedLocation,
} from '../services/locations.ts'
import {
  getLocationSummary,
  getPlacesSummary,
  queryLocations,
  queryOvernightStays,
} from '../services/queries/index.ts'
import { type AnyMiddleware, type TypedRouter, typedRouter } from '../typed-router.ts'
import { validateBody, validateQuery } from '../validation.ts'

export interface DerivedStayInput {
  client_id: number
  algorithm_version: string
  latitude: number
  longitude: number
  start_time: Date
  end_time: Date
  place_kind: string
}

const parseStayRange = (
  body: Record<string, unknown>,
): { latitude: number; longitude: number; start: Date; end: Date } | null => {
  const latitude = Number(body.latitude)
  const longitude = Number(body.longitude)
  const start = new Date(String(body.start_time ?? ''))
  const end = new Date(String(body.end_time ?? ''))
  const coordsOk =
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  const datesOk =
    !Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && end.getTime() >= start.getTime()
  return coordsOk && datesOk ? { end, latitude, longitude, start } : null
}

const parseDerivedStayInput = (body: Record<string, unknown>): DerivedStayInput | null => {
  const clientId = Number(body.client_id)
  const range = parseStayRange(body)
  if (!Number.isFinite(clientId) || !range) return null
  const algorithmVersion =
    typeof body.algorithm_version === 'string' && body.algorithm_version.trim()
      ? body.algorithm_version.trim().slice(0, 32)
      : 'stay-v1'
  const placeKind =
    typeof body.place_kind === 'string' && body.place_kind.trim()
      ? body.place_kind.trim().slice(0, 32)
      : 'UNKNOWN'
  return {
    algorithm_version: algorithmVersion,
    client_id: clientId,
    end_time: range.end,
    latitude: range.latitude,
    longitude: range.longitude,
    place_kind: placeKind,
    start_time: range.start,
  }
}

export const createLocationsRouter = (
  authMiddleware: AnyMiddleware,
  onNamedLocationsChanged?: NamedLocationsChanged,
): TypedRouter => {
  const router = typedRouter()

  router.get<Record<string, never>, LocationsResponse, unknown, LocationsQuery>(
    '/',
    authMiddleware,
    validateQuery(locationsQuerySchema),
    async (req, res) => {
      const { start, end, last_known_hours } = req.query
      const user = req.user!

      const places = await queryLocations(user, new Date(start), new Date(end), {
        lastKnownHours: last_known_hours,
      })
      res.json({ data: places, success: true })
    },
  )

  router.get<Record<string, never>, OvernightStaysResponse, unknown, OvernightStaysQuery>(
    '/overnight-stays',
    authMiddleware,
    validateQuery(overnightStaysQuerySchema),
    async (req, res) => {
      const { arrival_before, departure_after, end, location_name, start, tz } = req.query
      const result = await queryOvernightStays(req.user!, {
        arrivalBefore: arrival_before,
        departureAfter: departure_after,
        end: new Date(end),
        locationName: location_name,
        start: new Date(start),
        tz,
      })
      res.json({ data: result.data, success: true, total_nights: result.total_nights })
    },
  )

  router.get<Record<string, never>, LocationSummaryResponse, unknown, LocationSummaryQuery>(
    '/summary',
    authMiddleware,
    validateQuery(locationSummaryQuerySchema),
    async (req, res) => {
      const { end, group_by, location_name, start, tz } = req.query
      const summary = await getLocationSummary(req.user!, {
        end: new Date(end),
        groupBy: group_by,
        locationName: location_name,
        start: new Date(start),
        tz,
      })
      res.json({ data: summary, success: true })
    },
  )

  router.get<Record<string, never>, PlacesSummaryResponse, unknown, PlacesSummaryQuery>(
    '/places-summary',
    authMiddleware,
    validateQuery(placesSummaryQuerySchema),
    async (req, res) => {
      const { end, home_location, start, tz } = req.query
      const summary = await getPlacesSummary(req.user!, {
        end: new Date(end),
        homeName: home_location,
        start: new Date(start),
        tz,
      })
      res.json({ data: summary, success: true })
    },
  )

  router.get<Record<string, never>, RawLocationsResponse, unknown, RawLocationsQuery>(
    '/raw',
    authMiddleware,
    validateQuery(rawLocationsQuerySchema),
    async (req, res) => {
      const { end, limit, source, start } = req.query
      const points = await getRawLocationPoints(req.user!, new Date(start), new Date(end), { limit, source })
      res.json({
        data: points.map((p) => ({ lat: p.lat, lon: p.lon, time: p.time.toISOString() })),
        success: true,
      })
    },
  )

  router.get<Record<string, never>, NamedLocationsResponse>('/named', authMiddleware, async (req, res) => {
    const locations = await getNamedLocations(req.user!)
    res.json({ data: locations, success: true })
  })

  router.post<Record<string, never>, AddNamedLocationResponse, AddNamedLocationBody>(
    '/named',
    authMiddleware,
    validateBody(addNamedLocationBodySchema),
    async (req, res) => {
      const { auto_create_activity, lat, lon, name, radius } = req.body
      const user = req.user!

      const location = await insertNamedLocation(user, {
        auto_create_activity,
        lat,
        lon,
        name,
        radius,
      })
      onNamedLocationsChanged?.(user)
      res.json({ data: location, success: true })
    },
  )

  router.patch<{ id: string }, AddNamedLocationResponse, UpdateNamedLocationBody>(
    '/named/:id',
    authMiddleware,
    validateBody(updateNamedLocationBodySchema),
    async (req, res) => {
      const { id } = req.params
      const { auto_create_activity, lat, lon, name, radius } = req.body
      const user = req.user!

      // lat and lon must be updated together
      if ((lat !== undefined) !== (lon !== undefined)) {
        return res.status(400).json({ error: 'lat and lon must be updated together', success: false })
      }

      const location = await updateNamedLocation(user, id, {
        auto_create_activity,
        lat,
        lon,
        name,
        radius,
      })
      if (!location) {
        return res.status(404).json({ error: 'Named location not found', success: false })
      }
      onNamedLocationsChanged?.(user)
      res.json({ data: location, success: true })
    },
  )

  router.delete<{ id: string }, { success: boolean; error?: string }>(
    '/named/:id',
    authMiddleware,
    async (req, res) => {
      const { id } = req.params
      const user = req.user!
      const deleted = await deleteNamedLocation(user, id)
      if (!deleted) {
        return res.status(404).json({ error: 'Named location not found', success: false })
      }
      onNamedLocationsChanged?.(user)
      res.json({ success: true })
    },
  )

  router.get<Record<string, never>, DetectedLocationsResponse, unknown, DetectedLocationsQuery>(
    '/detected',
    authMiddleware,
    validateQuery(detectedLocationsQuerySchema),
    async (req, res) => {
      const { start, end, min_duration } = req.query
      const user = req.user!

      const detected = await getDetectedLocations(user, {
        end: new Date(end),
        minDurationMinutes: min_duration ? parseInt(min_duration, 10) : undefined,
        start: new Date(start),
      })
      const serialized = detected.map((d) => ({
        first_visit: d.firstVisit,
        last_visit: d.lastVisit,
        lat: d.lat,
        lon: d.lon,
        suggested_radius: d.suggestedRadius,
        total_minutes: d.totalMinutes,
        visit_count: d.visitCount,
      }))
      res.json({ data: serialized, success: true })
    },
  )

  router.get<Record<string, never>, DetectedLocationsResponse>(
    '/detected/stored',
    authMiddleware,
    async (req, res) => {
      const user = req.user!
      const detected = await getStoredDetectedLocations(user)
      const serialized = detected.map((d) => ({
        ...d,
        first_visit: d.first_visit.toISOString(),
        last_visit: d.last_visit.toISOString(),
      }))
      res.json({ data: serialized, success: true })
    },
  )

  router.post<Record<string, never>, AddNamedLocationResponse, PromoteDetectedLocationBody>(
    '/detected/promote',
    authMiddleware,
    validateBody(promoteDetectedLocationBodySchema),
    async (req, res) => {
      const { lat, lon, name, radius } = req.body
      const user = req.user!

      const location = await insertNamedLocation(user, { lat, lon, name, radius })
      onNamedLocationsChanged?.(user)
      res.json({ data: location, success: true })
    },
  )

  // Client-derived stay points (LocationPlaceDerived on Android). Upsert is
  // idempotent by (client_id, algorithm_version).
  router.get<Record<string, never>, Record<string, unknown>>(
    '/derived-stays',
    authMiddleware,
    async (req, res, next) => {
      try {
        const startRaw = typeof req.query.start === 'string' ? req.query.start : undefined
        const endRaw = typeof req.query.end === 'string' ? req.query.end : undefined
        const start = startRaw ? new Date(startRaw) : undefined
        const end = endRaw ? new Date(endRaw) : undefined
        if ((start && Number.isNaN(start.getTime())) || (end && Number.isNaN(end.getTime()))) {
          res.status(400).json({ error: 'invalid start/end', success: false })
          return
        }
        const rows = await getLocationStays(req.user!, start, end)
        res.json({
          data: rows.map((r) => ({
            ...r,
            created_at: r.created_at.toISOString(),
            end_time: r.end_time.toISOString(),
            start_time: r.start_time.toISOString(),
          })),
          success: true,
        })
      } catch (err) {
        next(err)
      }
    },
  )

  router.post<Record<string, never>, Record<string, unknown>>(
    '/derived-stays',
    authMiddleware,
    async (req, res, next) => {
      try {
        const input = parseDerivedStayInput((req.body ?? {}) as Record<string, unknown>)
        if (!input) {
          res.status(400).json({ error: 'invalid stay payload', success: false })
          return
        }
        const row = await insertLocationStay(req.user ?? '', input)
        res.json({
          data: {
            ...row,
            created_at: row.created_at.toISOString(),
            end_time: row.end_time.toISOString(),
            start_time: row.start_time.toISOString(),
          },
          success: true,
        })
      } catch (err) {
        next(err)
      }
    },
  )

  return router
}
