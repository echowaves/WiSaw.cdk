import psql from '../../psql'

import { assertValidUuid } from '../../utilities/assertValidUuid'
import { assertCredentialsMatch } from '../attestation/_attestation'
import { writeJoinGrant } from './register'

// Migration path for identities registered BEFORE launch attestation existed
// (incident record: _bmad-output/incident-2026-12-11-launch-attestation-prod-outage.md).
// The joining gate's case 2 rejects such identities' null-credential launch
// attestation forever: the Secrets row exists, but no DeviceAttestations row can
// (the feature did not exist to write one) and no grant was ever issued. This
// mutation lets a device prove it carries the identity by presenting the
// registered nickName+secret — the exact proof registerSecret's join branch
// requires — and then vouches the presenting device with a short-lived join
// grant, so its silent launch attestation passes case 2 until its first
// successful record (gate case 1 takes over from there).
//
// Nothing about the identity changes and nothing sensitive is returned: the
// secret is not rotated (updateSecret remains the only rotation path) and no
// attestation row is written here. The proof level is identical to the join
// branch — under the API-key-only auth model, credential knowledge proves
// nothing about uuid ownership (deferred-work.md, 2026-12-10 plant-then-attest
// residual); the grant expires after DEVICE_JOIN_GRANT_TTL_MS and is consumed
// by the first successful record.
export default async function main (
  uuid: string,
  nickName: string,
  secret: string,
  deviceUUID: string
): Promise<boolean> {
  // Shape checks before any DB work — a malformed argument writes nothing and
  // never opens a connection.
  assertValidUuid(uuid, 'uuid')
  assertValidUuid(deviceUUID, 'deviceUUID')

  try {
    await psql.connect()

    // Secrets.uuid is a NATIVE uuid column: $1::uuid keeps the lookup
    // case-insensitive (the cast parses any input casing) where LOWER(uuid)
    // would crash Postgres — the same contract as resetSecret's lookup.
    const existing = (
      await psql.query(
        'SELECT "uuid", "nickName", "secret" FROM "Secrets" WHERE "uuid" = $1::uuid LIMIT 1',
        [uuid.toLowerCase()]
      )
    ).rows

    if (existing.length === 0) {
      throw new Error('No secret found for this uuid')
    }
    // The single home for credential comparison — same oracle surface as gate
    // case 2 and registerSecret's join branch (nick compared lower-cased,
    // secret as its SHA-256 hash; one error message either way).
    assertCredentialsMatch(existing[0], nickName, secret)

    // The vouch itself. Best-effort posture as in both register branches:
    // writeJoinGrant skips a malformed/absent deviceUUID rather than failing —
    // unreachable here (assertValidUuid passed above), kept for symmetry.
    await writeJoinGrant(uuid, deviceUUID)

    return true
  } finally {
    // BE-1: the connection is released on success AND on every throw path.
    await psql.clean()
  }
}
