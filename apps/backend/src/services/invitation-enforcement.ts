/**
 * Stage 2 supplement wiring: make `invite_only` enforce stateful keys.
 *
 * The gate keeps the legacy stateless token working (already-sent invite links)
 * and adds the stateful key on top. A key that carries the `invk_` prefix is
 * checked against `invitation_keys`; anything else falls through to the old
 * `validateInvitationToken`. Consumption happens only after the account row is
 * created, so a failed signup does not burn the key.
 */

import type { CentralDb } from './central-db.ts'
import type { InvitationKeyApi } from './invitation-keys.ts'
import type { InvitationAuth } from './invitation.ts'

import { isStatefulKey } from './invitation-keys.ts'

export interface EnforcedInvitationDeps {
  centralDb: Pick<CentralDb, 'getSignupMode'>
  invitationAuth: Pick<InvitationAuth, 'validateInvitationToken'>
  invitationKeys?: Pick<InvitationKeyApi, 'checkInvitationKey' | 'consumeInvitationKey'>
}

export type GateResult =
  | { ok: true; consume?: (username: string) => Promise<void> }
  | { ok: false; reason: string }

const reasonText: Record<string, string> = {
  expired: 'Invitation has expired',
  revoked: 'Invitation has been revoked',
  unknown: 'Invalid invitation',
  used: 'Invitation has already been used',
}

/**
 * Decide whether an invitation admits a signup. The returned `consume` callback
 * is run by the caller *after* the account exists, with that account's name.
 */
export const checkInvitation = async (
  deps: EnforcedInvitationDeps,
  invitation: string | undefined | null,
): Promise<GateResult> => {
  const mode = await deps.centralDb.getSignupMode()
  if (mode === 'closed') return { ok: false, reason: 'Signup is currently closed' }
  if (mode !== 'invite_only') return { ok: true }

  if (!invitation) return { ok: false, reason: 'An invitation is required to sign up' }

  if (isStatefulKey(invitation)) {
    // Stateful path: the key must exist and be unused, unrevoked, unexpired.
    if (!deps.invitationKeys) return { ok: false, reason: 'Invalid invitation' }
    const check = await deps.invitationKeys.checkInvitationKey(invitation)
    if (!check.ok) return { ok: false, reason: reasonText[check.reason] ?? 'Invalid invitation' }
    return {
      consume: async (username: string) => {
        const consumed = await deps.invitationKeys!.consumeInvitationKey(invitation, username)
        if (!consumed.ok) throw new Error(reasonText[consumed.reason] ?? 'Invalid invitation')
      },
      ok: true,
    }
  }

  // Legacy path: unchanged behaviour for keys issued before this feature.
  const validation = deps.invitationAuth.validateInvitationToken(invitation)
  if (!validation.valid) {
    return { ok: false, reason: validation.expired ? 'Invitation has expired' : 'Invalid invitation' }
  }
  return { ok: true }
}
