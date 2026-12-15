import psql from '../../psql'

import { assertValidUuid } from '../../utilities/assertValidUuid'
import { _hash } from '../secrets/_hash'

// Per-mutation attestation gate (epic-attestation-gate, spike 1 design record — Option B,
// accepted by the user 2026-12-12): a gated mutation is authorized iff a LIVE
// DeviceAttestations row binds the presented deviceUUID (hashed — the table's natural key)
// to the mutation's acting uuid. The row exists only because a real device passed native
// platform attestation (Apple App Attest / Google Play Integrity) for that pair, so the
// check is exactly the shipped resetSecret gate's row query, generalized to every gated
// resolver through one shared guard (complexity-8 discipline — no per-controller copies).
//
// Exempt (user decisions 2026-12-12, recorded in the backend plan's Change Log):
//   - revokeDeviceAttestation — the escape hatch: must work when attestation itself is broken.
//   - getAttestationChallenge / recordDeviceAttestation — bootstrap circularity: gating them
//     would brick first-attestation (the 2026-12-11 outage shape).
//   - _notifyPhotoUploadComplete — server-internal trigger; no uuid argument exists at all.
//   - registerSecret / verifyIdentity — identity-acquisition paths: the join grant / vouch is
//     how a device GETS its row or vouch; nickName+secret credentials are their barrier.
export const UNGATED_MUTATIONS: ReadonlySet<string> = new Set([
  'revokeDeviceAttestation',
  'getAttestationChallenge',
  'recordDeviceAttestation',
  '_notifyPhotoUploadComplete',
  'registerSecret',
  'verifyIdentity'
])

export const MUTATION_ATTESTATION_ERROR = 'Device attestation required'

// Server-side traces of gate rejections (OKR-1's production log audit is measured
// against these; traceWrap alone logs only under TRACE_LOG_ENABLED). Both helpers are
// extracted to keep the guard's complexity inside the repo's max-8 budget. Field-agnostic
// essentials only: the acting uuid and, when a proof string is present but malformed,
// its SHA-256 hash — never a raw non-empty deviceUUID (plan bound).
function logProoflessRejection (uuid: string, deviceUUID: string | null | undefined): void {
  let deviceUUIDHash: string | null = null
  if (typeof deviceUUID === 'string' && deviceUUID !== '') {
    // Logging is best-effort: a broken _hash must never replace the rejection's
    // distinguishable error (INV-3's single-error contract).
    try { deviceUUIDHash = _hash(deviceUUID) } catch { /* leave null */ }
  }
  console.error('Mutation attestation rejection (proofless request)', {
    uuid: typeof uuid === 'string' ? uuid : String(uuid),
    deviceUUIDHash
  })
}

function logShapeRejection (uuid: string, error: unknown): void {
  // An assertValidUuid message echoes the offending raw value — for deviceUUID that is
  // a forbidden proof — so for format errors log only the field it named; any OTHER
  // error is an internal regression carrying no proof value, so keep its message.
  const message = error instanceof Error ? error.message : String(error)
  const formatFailure = message.startsWith('Wrong UUID format for ')
  const failedField = formatFailure ? message.slice('Wrong UUID format for '.length).split(':')[0] : 'unknown'
  console.error('Mutation attestation rejection (malformed uuid/deviceUUID)', {
    uuid,
    failedField,
    ...(formatFailure ? {} : { originalError: message })
  })
}

export function isMutationGated (fieldName: string): boolean {
  return !UNGATED_MUTATIONS.has(fieldName)
}

// The guard. Shape failures on either uuid are proof failures too: a request that cannot
// present a well-formed (uuid, deviceUUID) pair is rejected with the SAME distinguishable
// error as a missing row, so clients key off one message (INV-3) and no partial probe
// leaks which half was malformed.
export async function assertMutationAttested (
  uuid: string,
  deviceUUID: string | null | undefined
): Promise<void> {
  if (typeof uuid !== 'string' || typeof deviceUUID !== 'string' || deviceUUID === '') {
    logProoflessRejection(uuid, deviceUUID)
    throw new Error(MUTATION_ATTESTATION_ERROR)
  }

  let normalizedUuid: string
  let deviceUUIDHash: string
  try {
    assertValidUuid(uuid, 'uuid')
    assertValidUuid(deviceUUID, 'deviceUUID')
    normalizedUuid = uuid.toLowerCase()
    deviceUUIDHash = _hash(deviceUUID)
  } catch (error) {
    // Log the ORIGINAL failure before remapping to the unified message, so an
    // unexpected internal failure (e.g. an _hash regression) is not silently
    // indistinguishable from a proof failure.
    logShapeRejection(uuid, error)
    throw new Error(MUTATION_ATTESTATION_ERROR)
  }

  await psql.connect()
  try {
    const attested = await psql.query(
      'SELECT 1 FROM "DeviceAttestations" WHERE "uuid" = $1 AND "deviceUUIDHash" = $2 LIMIT 1',
      [normalizedUuid, deviceUUIDHash]
    )
    if (attested.rows.length === 0) {
      console.warn('Mutation attestation rejection (no live attestation row)', {
        uuid: normalizedUuid,
        deviceUUIDHash
      })
      throw new Error(MUTATION_ATTESTATION_ERROR)
    }
  } finally {
    await psql.clean()
  }
}
