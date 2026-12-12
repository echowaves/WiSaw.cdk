import dayjs from 'dayjs'

import { plainToClass } from "class-transformer"

import psql from "../../psql"

import Secret from "../../models/secret"

import { _hash } from "./_hash"
import { assertValidUuid } from '../../utilities/assertValidUuid'
import { DEVICE_JOIN_GRANT_TTL_MS, assertCredentialsMatch } from '../attestation/_attestation'

const maxNickNameLength = 100
const minNickNameLength = 5

/*

use cases:

uuid       nickName       secret            outcome
              0                               no records with this nickName found -- create new secret record
                                              the new record with existing uuid should fail to create, then the new uuid needs to be regened and new request sent
              x             0                 nickName found, but secret does not match -- throw exception (try different combination of nickName/secret)
              x             x                 nickName and secret match -- account already exists, return uuid

*/

// Writes a join grant for a device joining OR creating an identity (exported: secrets/verify.ts
// reuses this exact vouch for the pre-attestation-identity migration path): a short-lived
// single-use vouch that lets that device's silent null-credential launch attestation pass gate
// case 2 until its first successful record. A malformed or absent deviceUUID never fails the
// registration — the grant is simply skipped (the device must then present the
// registered credentials when it attests).
export async function writeJoinGrant (uuid: string, deviceUUID: unknown): Promise<void> {
  if (typeof deviceUUID !== 'string') return
  try {
    assertValidUuid(deviceUUID, 'deviceUUID')
  } catch {
    return
  }
  await psql.query(
    'INSERT INTO "DeviceJoinGrants" ("uuid", "deviceUUIDHash", "expiresAt") VALUES ($1, $2, $3)',
    [uuid.toLowerCase(), _hash(deviceUUID), Date.now() + DEVICE_JOIN_GRANT_TTL_MS]
  )
}

// HARD-4/5/6, create branch only: a uuid that already carries DeviceAttestations rows
// belongs to a device-bound identity — the caller must present a deviceUUID that holds
// its OWN attestation row under that uuid (the legitimate owner enrolling their own
// identity at launch, registering credentials afterwards). Anyone else is refused before
// any Secrets insert, closing the gate-bypass where minted credentials on someone
// else's attested uuid satisfy the joining gate's case 2. HARD-6 keeps backward
// compatibility: a uuid with no attestation rows registers exactly as before. The
// probes are lower-cased to match the gate's D1 case-insensitive contract — note the
// planted-credential chain via an UNATTESTED uuid stays open by design (HARD-6 froze
// it) and is recorded as an accepted residual in _bmad-output/deferred-work.md.
async function assertCreateAllowedOnUuid (uuid: string, deviceUUID: unknown): Promise<void> {
  const loweredUuid = uuid.toLowerCase()
  const attested = await psql.query(
    'SELECT 1 FROM "DeviceAttestations" WHERE LOWER("uuid") = $1 LIMIT 1',
    [loweredUuid]
  )
  if (attested.rows.length === 0) return
  if (typeof deviceUUID !== 'string') {
    throw new Error('This uuid is already attested on a device — registration requires that device')
  }
  // Best-effort shape check, same posture as writeJoinGrant: a malformed deviceUUID
  // can never match a stored hash, so it means "not attested here".
  try {
    assertValidUuid(deviceUUID, 'deviceUUID')
  } catch {
    throw new Error('This uuid is already attested on a device — registration requires that device')
  }
  const own = await psql.query(
    'SELECT 1 FROM "DeviceAttestations" WHERE "deviceUUIDHash" = $1 AND LOWER("uuid") = $2 LIMIT 1',
    [_hash(deviceUUID), loweredUuid]
  )
  if (own.rows.length === 0) {
    throw new Error('This uuid is already attested on a device — registration requires that device')
  }
}

// The uuid is the Secrets primary key: a device that is STILL ATTACHED carries its
// identity under this uuid, so attaching a DIFFERENT nick without detaching first
// would die on a raw PK violation. Catch it here with an actionable message —
// detach first is the only supported way to switch nicks on a device. An anonymous
// (attested but never registered) uuid has no Secrets row and passes untouched.
async function assertUuidNotAlreadyBound (uuid: string): Promise<void> {
  const bound = await psql.query(
    'SELECT 1 FROM "Secrets" WHERE "uuid" = $1 LIMIT 1',
    [uuid]
  )
  if (bound.rows.length > 0) {
    throw new Error('This device already carries an identity — detach it before attaching another nickname')
  }
}

// Create-branch body, extracted from main so each function stays inside the
// repo's CCN-8 / NLOC-50 bar (was NLOC 57 before the HARD-4 probe landed here).
async function _createSecretRow (
  uuid: string,
  nickName: string,
  secret: string,
  deviceUUID: unknown
): Promise<Secret> {
  // here validate values before inserting into DB
  assertValidUuid(uuid, 'uuid')
  await assertUuidNotAlreadyBound(uuid)
  await assertCreateAllowedOnUuid(uuid, deviceUUID)

  const nickNameValid = /^[\u00BF-\u1FFF\u2C00-\uD7FF\w_-]{5,255}$/.test(
    nickName.toLowerCase()
  )
  const secretValid =
    secret.length >= minNickNameLength && secret.length <= maxNickNameLength

  if (!nickNameValid || !secretValid) {
    throw new Error('Invalid nickName and or Secret')
  }

  const createdAt = dayjs().toISOString()
  const newSecret = (
    await psql.query(
      'INSERT INTO "Secrets" ("uuid", "nickName", "secret", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $4) RETURNING *',
      [uuid, nickName.toLowerCase(), _hash(secret), createdAt]
    )
  ).rows

  return plainToClass(Secret, newSecret[0])
}

export default async function main (
  uuid: string,
  nickName: string,
  secret: string,
  deviceUUID?: string | null
) {
  await psql.connect()

  const existingSecret = (
    await psql.query(
      'SELECT * FROM "Secrets" WHERE "nickName" = $1',
      [nickName.toLowerCase()]
    )
  ).rows

  // no records with this nickName found -- create new secret record
  if (existingSecret.length === 0) {
    // BE-1: the connection is released on success AND on every throw path —
    // including the HARD-4 refusal, which throws before any insert.
    try {
      const created = await _createSecretRow(uuid, nickName, secret, deviceUUID)
      // The creator IS the owner: same vouch as the join branch. The creator's
      // launch attestation presents null credentials, so without a grant an
      // identity created WITHOUT a pre-existing DeviceAttestations row could
      // never pass gate case 2 after this insert — the owner was locked out of
      // attestation (and of attestation-gated resetSecret) entirely. Case 1
      // takes over once the creator records for the first time. Same
      // best-effort posture as the join branch: a malformed/absent deviceUUID
      // skips the grant, never fails the registration.
      await writeJoinGrant(uuid, deviceUUID)
      return created
    } finally {
      await psql.clean()
    }
  }

  // nickName found, but secret does not match -- throw exception (try different
  // combination of nickName/password). Same shared credential assertion the
  // attestation joining gate uses — one home for the hashing rule and the error.
  assertCredentialsMatch(existingSecret[0], nickName.toLowerCase(), secret)

  // Join branch: the existing identity is returned. Vouch the presenting device with a
  // short-lived grant so its next-launch attestation (null credentials) can pass gate
  // case 2. Best-effort connection hygiene on this changed path.
  try {
    await writeJoinGrant(existingSecret[0].uuid, deviceUUID)
  } finally {
    await psql.clean()
  }

  return plainToClass(Secret, existingSecret[0])
}
