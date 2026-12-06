import { randomBytes } from 'crypto'

import psql from '../../psql'
import { assertValidUuid } from '../../utilities/assertValidUuid'

import {
  ATTESTATION_CHALLENGE_TTL_MS,
  normalizePlatform,
  pruneExpiredAttestationChallenges
} from './_attestation'

// Additive launch-attestation mutation: mints a single-use nonce the app must
// redeem with recordDeviceAttestation. Never required by any existing mutation
// — calling this is always optional for the client.
export default async function main (uuid: string, platform: string): Promise<string> {
  await psql.connect()

  assertValidUuid(uuid, 'uuid')
  const normalizedPlatform = normalizePlatform(platform)

  const nonce = randomBytes(32).toString('base64url')
  const now = Date.now()

  await psql.query(
    `INSERT INTO "AttestationChallenges" ("nonce", "uuid", "platform", "createdAt", "expiresAt")
     VALUES ($1, $2, $3, $4, $5)`,
    [nonce, uuid.toLowerCase(), normalizedPlatform, now, now + ATTESTATION_CHALLENGE_TTL_MS]
  )

  // Best-effort retention; failure here never breaks challenge issuance.
  await pruneExpiredAttestationChallenges()

  return nonce
}
