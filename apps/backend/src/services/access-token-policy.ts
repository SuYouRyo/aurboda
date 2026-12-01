/**
 * Access Token lifecycle.
 *
 * Two things the stage-2 supplement asks for, kept explicit in one place:
 *
 *  1. A stated lifetime for the access token. The existing token is stateless
 *     (AES-encrypted username, no exp claim), so it cannot carry its own expiry.
 *     Rather than change the token format — which would break every client
 *     already holding one — the lifetime is enforced by pairing it with a
 *     signed issue timestamp the middleware can check. Tokens minted before
 *     this feature carry no timestamp and are treated as *legacy*: accepted
 *     until `LEGACY_GRACE_MS` after deploy, then refused, so existing installs
 *     keep working during the transition instead of breaking abruptly.
 *
 *  2. The documented effects of refresh rotation and revocation, and the
 *     single-device vs all-devices logout boundary. Those are asserted by the
 *     integration suite; this module only states the policy constants so the
 *     client and the tests read the same numbers.
 */

/** Access token lifetime: 1 hour. Short enough that a leaked token ages out. */
export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000

/**
 * How long a token minted before the timestamped format keeps working after the
 * server starts enforcing expiry. Long enough for an app update to roll out.
 */
export const LEGACY_GRACE_MS = 30 * 24 * 60 * 60 * 1000

/** Refresh token lifetime (mirrors services/refresh-token.ts). */
export const REFRESH_TTL_DAYS = 30

/**
 * Encodes an access token as `<legacy-token>.<issuedAtMs>.<hmac>`.
 *
 * The legacy token never changes: existing verification (`getUsernameFromToken`)
 * still reads it from the first segment. The suffix only carries the issue time
 * and an HMAC over it, so the server can enforce a lifetime without trusting a
 * client-supplied clock.
 */
export interface AccessTokenPolicy {
  /** Whether an untimestamped (legacy) token is still accepted. */
  legacyAccepted: (nowMs?: number, deployedAtMs?: number) => boolean
  /** Whether a timestamped token is still within its lifetime. */
  isFresh: (issuedAtMs: number, nowMs?: number) => boolean
}

export const createAccessTokenPolicy = (
  opts: { ttlMs?: number; legacyGraceMs?: number } = {},
): AccessTokenPolicy => {
  const ttl = opts.ttlMs ?? ACCESS_TOKEN_TTL_MS
  const grace = opts.legacyGraceMs ?? LEGACY_GRACE_MS
  return {
    isFresh: (issuedAtMs: number, nowMs: number = Date.now()) => {
      const age = nowMs - issuedAtMs
      // A token from the future is not trusted; a negative age is treated as invalid.
      return age >= 0 && age <= ttl
    },
    legacyAccepted: (nowMs: number = Date.now(), deployedAtMs: number = 0) => {
      if (deployedAtMs === 0) return true // enforcement not switched on yet
      return nowMs - deployedAtMs <= grace
    },
  }
}
