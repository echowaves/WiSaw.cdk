import psql from '../../psql'

import {
  ATTESTATION_MAX_ROWS_PER_UUID_PLATFORM,
  ATTESTATION_NONCE_RE,
  AttestationInfraError,
  assertAttestationJoiningAllowed,
  assertAttestationKeyId,
  attestContext,
  decodeAttestationBytes,
  derivePlayRequestHash
} from './_attestation'
import { verifyAppleAttestation, verifyPlayIntegrityToken } from './_verifyAttestation'

interface ChallengeRow {
  uuid: string
  platform: string
  expiresAt: string | number
}

// Best-effort tail helper (Codacy clone finding: the trim, join-grant consume and
// nonce-refund tails were near-identical). A failure here is logged with the
// reason — never the proof or key material — and never fails the record: each
// tail is self-healing (the next record trims again), expiring (grants) or an
// already-lost nonce (refund).
async function bestEffort (
  label: string,
  run: () => Promise<void>,
  ctx?: Record<string, unknown>
): Promise<void> {
  try {
    await run()
  } catch (error) {
    console.error(label, {
      ...(ctx ?? {}),
      reason: error instanceof Error ? error.message : String(error)
    })
  }
}

async function consumeChallenge (
  uuid: string,
  platform: string,
  nonce: string,
  deviceUUIDHash: string
): Promise<ChallengeRow> {
  if (!ATTESTATION_NONCE_RE.test(nonce)) {
    throw new Error('Malformed attestation nonce')
  }

  // Atomic single-use consume: the WHERE on consumedAt IS NULL means a replayed
  // record call cannot redeem the same nonce a second time, even concurrently.
  // The uuid/platform/deviceUUIDHash binding is filtered in the same WHERE,
  // so a caller who intercepted a nonce but is not its device consumes nothing —
  // the intended device's challenge survives for its own retry (BIND-1).
  const result = await psql.query(
    `UPDATE "AttestationChallenges"
        SET "consumedAt" = $2
      WHERE "nonce" = $1 AND "consumedAt" IS NULL AND "uuid" = $3 AND "platform" = $4
        AND "deviceUUIDHash" = $5
      RETURNING "uuid", "platform", "expiresAt"`,
    [nonce, Date.now(), uuid, platform, deviceUUIDHash]
  )

  const row: ChallengeRow | undefined = result.rows[0]
  if (row === undefined) throw new Error('Unknown, expired, or already-used attestation nonce')
  if (row.uuid !== uuid || row.platform !== platform) {
    throw new Error('Attestation nonce was issued to a different device')
  }
  if (Number(row.expiresAt) < Date.now()) {
    throw new Error('Attestation nonce has expired')
  }
  return row
}

// Cap trim (CAP-1): keep the N most recent rows per (uuid, platform). Two statements,
// not one CTE — Postgres data-modifying CTEs see the pre-statement snapshot, so a single
// WITH cannot delete based on its own upsert's effect. A concurrent record can transiently
// overshoot N; the next record for that pair trims again (bounded, self-healing).
async function trimAttestationRows (uuid: string, platform: string): Promise<void> {
  await psql.query(
    `DELETE FROM "DeviceAttestations" WHERE "ctid" IN (
       SELECT "ctid" FROM "DeviceAttestations"
       WHERE "uuid" = $1 AND "platform" = $2
       ORDER BY "attestedAt" DESC, "ctid" DESC
       OFFSET $3
     )`,
    [uuid, platform, ATTESTATION_MAX_ROWS_PER_UUID_PLATFORM]
  )
}

async function verifyAndRecord (
  uuid: string,
  platform: 'ios' | 'android',
  nonce: string,
  attestationBytes: Buffer,
  keyId: string | null,
  deviceUUIDHash: string
): Promise<void> {
  const now = Date.now()
  // App Attest hands back the key's public key and environment; storing them now
  // (while this migration is unreleased) is what lets the later assertion-binding
  // epic verify assertions without forcing a re-attestation.
  let publicKey: string | null = null
  let environment: string | null = null

  if (platform === 'ios') {
    assertAttestationKeyId(keyId)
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

  // Upsert on the device's own row: a rotated uuid updates this device's attributes
  // (ROT-1) instead of superseding sibling devices — every requested attestation coexists.
  await psql.query(
    `INSERT INTO "DeviceAttestations" ("deviceUUIDHash", "uuid", "platform", "keyId", "publicKey", "environment", "attestedAt")
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT ("deviceUUIDHash")
     DO UPDATE SET "uuid" = EXCLUDED."uuid", "platform" = EXCLUDED."platform", "keyId" = EXCLUDED."keyId", "publicKey" = EXCLUDED."publicKey", "environment" = EXCLUDED."environment", "attestedAt" = EXCLUDED."attestedAt", "updatedAt" = CURRENT_TIMESTAMP`,
    [deviceUUIDHash, uuid, platform, keyId, publicKey, environment, now]
  )

  // The row is already written: a trim failure must not fail the record — surface
  // it in logs and let the next record for this pair trim again (self-healing).
  await bestEffort('Attestation row trim failed', async () => { await trimAttestationRows(uuid, platform) }, { platform })

  // The join grant is single-use: the row now stands on its own (gate case 1 covers
  // every later launch), so the pair's grants are consumed. Idempotent — a device
  // that never joined holds no grants, and a failure here must not fail the record;
  // an unconsumed grant merely expires on its TTL.
  await bestEffort('Join grant consume failed', async () => { await consumeJoinGrants(uuid, deviceUUIDHash) }, { platform })
}

async function consumeJoinGrants (uuid: string, deviceUUIDHash: string): Promise<void> {
  await psql.query(
    'DELETE FROM "DeviceJoinGrants" WHERE "uuid" = $1 AND "deviceUUIDHash" = $2',
    [uuid, deviceUUIDHash]
  )
}

async function record (
  uuid: string,
  platform: string,
  nonce: string,
  attestation: string,
  keyId: string | null,
  deviceUUID: string,
  nickName?: string | null,
  secret?: string | null
): Promise<boolean> {
  // Shape check before any DB work or nonce consumption (FMT-1), shared preamble
  // via attestContext — a malformed argument must not burn the device's nonce.
  const { normalizedUuid, platform: normalizedPlatform, deviceUUIDHash } =
    attestContext(uuid, platform, deviceUUID)
  const attestationBytes = decodeAttestationBytes(attestation)

  // keyId is validated BEFORE the challenge is consumed: a malformed keyId must not
  // burn the device's single-use nonce — the device retries with its challenge intact.
  if (normalizedPlatform === 'ios') {
    assertAttestationKeyId(keyId)
  }

  await consumeChallenge(normalizedUuid, normalizedPlatform, nonce, deviceUUIDHash)

  // The joining gate re-runs after the consume (GATE-5): an identity registered between
  // challenge and record now requires credentials. A reject keeps the nonce consumed —
  // proof-rejection semantics — so no redeemable nonce is left behind for a non-member.
  await assertAttestationJoiningAllowed(normalizedUuid, deviceUUIDHash, nickName, secret)

  try {
    await verifyAndRecord(normalizedUuid, normalizedPlatform, nonce, attestationBytes, keyId ?? null, deviceUUIDHash)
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
      await bestEffort('Attestation nonce refund failed', async () => {
        await psql.query(
          'UPDATE "AttestationChallenges" SET "consumedAt" = NULL WHERE "nonce" = $1',
          [nonce]
        )
      })
    }
    throw new Error('Device attestation could not be verified')
  }

  return true
}

// Additive launch-attestation mutation: verifies the platform proof against the
// challenge nonce and records the device. Additive only — no existing resolver
// or payload changes, and nothing else requires attestation in this change.
export default async function main (
  uuid: string,
  platform: string,
  nonce: string,
  attestation: string,
  keyId: string | null,
  deviceUUID: string,
  nickName?: string | null,
  secret?: string | null
): Promise<boolean> {
  try {
    await psql.connect()
    return await record(uuid, platform, nonce, attestation, keyId, deviceUUID, nickName, secret)
  } finally {
    // BE-1: the connection is released on success AND on every throw path.
    await psql.clean()
  }
}
