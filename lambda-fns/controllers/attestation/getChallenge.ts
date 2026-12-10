import { randomBytes } from 'crypto'

import psql from '../../psql'
import { assertValidUuid } from '../../utilities/assertValidUuid'

import { _hash } from '../secrets/_hash'

import {
  ATTESTATION_CHALLENGE_TTL_MS,
  ATTESTATION_MAX_LIVE_CHALLENGES,
  assertAttestationJoiningAllowed,
  normalizePlatform,
  pruneExpiredAttestationChallenges
} from './_attestation'

// Additive launch-attestation mutation: mints a single-use nonce the app must
// redeem with recordDeviceAttestation. Never required by any existing mutation
// — calling this is always optional for the client. The nonce row records the
// presenting deviceUUID's hash, so redemption is bound to the same device.
export default async function main (
  uuid: string,
  platform: string,
  deviceUUID: string,
  nickName?: string | null,
  secret?: string | null
): Promise<string> {
  try {
    await psql.connect()
    assertValidUuid(uuid, 'uuid')
    const normalizedPlatform = normalizePlatform(platform)
    // Shape check before any DB work (FMT-1): a malformed deviceUUID must not
    // burn a challenge row — the same assertValidUuid the identity uuid uses.
    assertValidUuid(deviceUUID, 'deviceUUID')
    const deviceUUIDHash = _hash(deviceUUID)

    // The joining gate runs before any write: a device that may not join this
    // identity gets no challenge row and burns nothing.
    await assertAttestationJoiningAllowed(uuid.toLowerCase(), deviceUUIDHash, nickName, secret)

    const live = await psql.query(
      `SELECT COUNT(*)::int AS "count" FROM "AttestationChallenges"
        WHERE "uuid" = $1 AND "platform" = $2 AND "consumedAt" IS NULL AND "expiresAt" > $3
          AND "deviceUUIDHash" = $4`,
      [uuid.toLowerCase(), normalizedPlatform, Date.now(), deviceUUIDHash]
    )
    if (Number(live.rows[0]?.count ?? 0) >= ATTESTATION_MAX_LIVE_CHALLENGES) {
      throw new Error('Too many live attestation challenges for this device')
    }

    const nonce = randomBytes(32).toString('base64url')
    const now = Date.now()

    await psql.query(
      `INSERT INTO "AttestationChallenges" ("nonce", "uuid", "platform", "deviceUUIDHash", "createdAt", "expiresAt")
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [nonce, uuid.toLowerCase(), normalizedPlatform, deviceUUIDHash, now, now + ATTESTATION_CHALLENGE_TTL_MS]
    )

    // Best-effort retention; failure here never breaks challenge issuance.
    await pruneExpiredAttestationChallenges()

    return nonce
  } finally {
    // BE-1: the connection is released on success AND on every throw path.
    await psql.clean()
  }
}
