import psql from '../../psql'
import { assertValidUuid } from '../../utilities/assertValidUuid'

import {
  ATTESTATION_KEY_ID_RE,
  ATTESTATION_NONCE_RE,
  decodeAttestationBytes,
  derivePlayRequestHash,
  normalizePlatform
} from './_attestation'
import { AttestationInfraError, verifyAppleAttestation, verifyPlayIntegrityToken } from './_verifyAttestation'

interface ChallengeRow {
  uuid: string
  platform: string
  expiresAt: string | number
}

async function consumeChallenge (uuid: string, platform: string, nonce: string): Promise<ChallengeRow> {
  if (!ATTESTATION_NONCE_RE.test(nonce)) {
    throw new Error('Malformed attestation nonce')
  }

  // Atomic single-use consume: the WHERE on consumedAt IS NULL means a replayed
  // record call cannot redeem the same nonce a second time, even concurrently.
  // The uuid/platform binding is filtered in the same WHERE, so a caller who
  // intercepted a nonce but is not its device consumes nothing — the intended
  // device's challenge survives for its own retry.
  const result = await psql.query(
    `UPDATE "AttestationChallenges"
        SET "consumedAt" = $2
      WHERE "nonce" = $1 AND "consumedAt" IS NULL AND "uuid" = $3 AND "platform" = $4
      RETURNING "uuid", "platform", "expiresAt"`,
    [nonce, Date.now(), uuid.toLowerCase(), platform]
  )

  const row: ChallengeRow | undefined = result.rows[0]
  if (row === undefined) throw new Error('Unknown, expired, or already-used attestation nonce')
  if (row.uuid !== uuid.toLowerCase() || row.platform !== platform) {
    throw new Error('Attestation nonce was issued to a different device')
  }
  if (Number(row.expiresAt) < Date.now()) {
    throw new Error('Attestation nonce has expired')
  }
  return row
}

async function verifyAndRecord (
  uuid: string,
  platform: 'ios' | 'android',
  nonce: string,
  attestationBytes: Buffer,
  keyId: string | null
): Promise<void> {
  const now = Date.now()
  // App Attest hands back the key's public key and environment; storing them now
  // (while this migration is unreleased) is what lets the later assertion-binding
  // epic verify assertions without forcing a re-attestation.
  let publicKey: string | null = null
  let environment: string | null = null

  if (platform === 'ios') {
    if (keyId === null || keyId === '') throw new Error('iOS attestation requires a keyId')
    if (!ATTESTATION_KEY_ID_RE.test(keyId)) throw new Error('Invalid attestation keyId format')
    const apple = await verifyAppleAttestation(attestationBytes, nonce, keyId)
    publicKey = apple.publicKey
    environment = apple.environment
  } else {
    const verdict = await verifyPlayIntegrityToken(
      attestationBytes.toString('utf8'),
      derivePlayRequestHash(nonce)
    )
    console.log('Play Integrity verdict recorded', {
      app: verdict.appRecognitionVerdict,
      device: verdict.deviceRecognitionVerdict
    })
  }

  // Supersede on (uuid, platform): reinstall or key loss simply re-attests.
  await psql.query(
    `INSERT INTO "DeviceAttestations" ("uuid", "platform", "keyId", "publicKey", "environment", "attestedAt")
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT ("uuid", "platform")
     DO UPDATE SET "keyId" = EXCLUDED."keyId", "publicKey" = EXCLUDED."publicKey", "environment" = EXCLUDED."environment", "attestedAt" = EXCLUDED."attestedAt", "updatedAt" = CURRENT_TIMESTAMP`,
    [uuid.toLowerCase(), platform, keyId, publicKey, environment, now]
  )
}

// Additive launch-attestation mutation: verifies the platform proof against the
// challenge nonce and records the device. Additive only — no existing resolver
// or payload changes, and nothing else requires attestation in this change.
export default async function main (
  uuid: string,
  platform: string,
  nonce: string,
  attestation: string,
  keyId: string | null
): Promise<boolean> {
  await psql.connect()

  assertValidUuid(uuid, 'uuid')
  const normalizedPlatform = normalizePlatform(platform)
  const attestationBytes = decodeAttestationBytes(attestation)

  // keyId is validated BEFORE the challenge is consumed: a malformed keyId must not
  // burn the device's single-use nonce — the device retries with its challenge intact.
  if (normalizedPlatform === 'ios') {
    if (keyId === null || keyId === '') throw new Error('iOS attestation requires a keyId')
    if (!ATTESTATION_KEY_ID_RE.test(keyId)) throw new Error('Invalid attestation keyId format')
  }

  await consumeChallenge(uuid, normalizedPlatform, nonce)

  try {
    await verifyAndRecord(uuid, normalizedPlatform, nonce, attestationBytes, keyId ?? null)
  } catch (error) {
    // Never log the proof or key material — reason text only.
    console.error('Device attestation verification failed', {
      platform: normalizedPlatform,
      reason: error instanceof Error ? error.message : String(error)
    })
    // An infrastructure failure (provider down, misconfigured env, network
    // error) is not the device's fault: refund the consumed nonce so the
    // challenge survives for a retry. Proof rejections keep it consumed.
    if (error instanceof AttestationInfraError) {
      try {
        await psql.query(
          `UPDATE "AttestationChallenges" SET "consumedAt" = NULL WHERE "nonce" = $1`,
          [nonce]
        )
      } catch (refundError) {
        console.error('Attestation nonce refund failed', {
          reason: refundError instanceof Error ? refundError.message : String(refundError)
        })
      }
    }
    throw new Error('Device attestation could not be verified')
  }

  return true
}
