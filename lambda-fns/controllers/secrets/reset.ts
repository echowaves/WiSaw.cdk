import dayjs from 'dayjs'

import psql from '../../psql'

import { attestContext } from '../attestation/_attestation'
import { _hash } from './_hash'

// Length rules follow registerSecret exactly: the nickName charset/length regex is
// register's verbatim {5,255} (a tighter cap here would make nickNames 101-255 chars
// — creatable via registerSecret — permanently un-resettable), and the secret stays
// at register's 5..100. update.ts keeps its pre-existing 5..512 outlier untouched.
const minSecretLength = 5
const maxSecretLength = 100
const nickNamePattern = /^[\u00BF-\u1FFF\u2C00-\uD7FF\w_-]{5,255}$/

function assertResetInputs (nickName: string, newSecret: string): void {
  const nickNameValid =
    typeof nickName === 'string' && nickNamePattern.test(nickName.toLowerCase())
  const secretValid =
    typeof newSecret === 'string' &&
    newSecret.length >= minSecretLength &&
    newSecret.length <= maxSecretLength

  if (!nickNameValid || !secretValid) {
    throw new Error('Invalid nickName and or Secret')
  }
}

// No rename semantics (decision 2026-12-10): the reset proves WHICH identity the device
// carries by naming it — the argument must equal the row's registered nick, compared
// case-insensitively (registerSecret stores nicks lower-cased).
function assertNickMatches (nickName: string, storedNick: unknown): void {
  if (typeof storedNick !== 'string' || storedNick.toLowerCase() !== nickName.toLowerCase()) {
    throw new Error('nickName does not match this identity')
  }
}

// Attestation-gated forgotten-secret RESET (plan-reset-secret-with-secret-param,
// renegotiated to Boolean!): the caller proves the device is attested (a live
// DeviceAttestations row for (uuid, deviceUUIDHash)) and names the identity; the
// server then UPDATEs the Secrets row's secret to _hash(newSecret) and returns
// true — the new secret exists ONLY as this hash, never returned or persisted by
// the server. A secret can only be reset on a device carrying the identity's
// attestation. The OLD secret is neither required nor accepted — the live
// attestation IS the authorization. The attestation row survives a successful
// reset by design: the identity (uuid + nick) persists, same posture as
// updateSecret's rotation path. The row check deliberately does NOT reuse
// assertAttestationJoiningAllowed — different intent (authorization, not
// joining); the probe stays inline.
export default async function main (
  uuid: string,
  nickName: string,
  deviceUUID: string,
  platform: string,
  newSecret: string
): Promise<boolean> {
  assertResetInputs(nickName, newSecret)

  try {
    await psql.connect()

    // Shared argument shape-check preamble (uuid, platform, deviceUUID) — an
    // unsupported platform is a client bug, and failing here keeps the gate honest
    // about what an attested device looks like.
    const { normalizedUuid, deviceUUIDHash } = attestContext(uuid, platform, deviceUUID)

    const attested = await psql.query(
      'SELECT 1 FROM "DeviceAttestations" WHERE "uuid" = $1 AND "deviceUUIDHash" = $2 LIMIT 1',
      [normalizedUuid, deviceUUIDHash]
    )
    if (attested.rows.length === 0) {
      throw new Error('Secret reset requires an attested device')
    }

    // Secrets.uuid is a NATIVE uuid column: $1::uuid keeps the lookup case-insensitive
    // (the cast parses any input casing) where LOWER(uuid) would crash Postgres.
    const existing = (
      await psql.query(
        'SELECT "uuid", "nickName" FROM "Secrets" WHERE "uuid" = $1::uuid LIMIT 1',
        [normalizedUuid]
      )
    ).rows

    if (existing.length === 0) {
      throw new Error('No secret found for this uuid')
    }
    assertNickMatches(nickName, existing[0].nickName)

    const updatedAt = dayjs().toISOString()
    const updatedSecret = (
      await psql.query(
        'UPDATE "Secrets" SET "secret" = $1, "updatedAt" = $2 WHERE "uuid" = $3 AND "nickName" = $4 RETURNING *',
        [_hash(newSecret), updatedAt, existing[0].uuid, existing[0].nickName]
      )
    ).rows

    if (updatedSecret.length !== 1) {
      throw new Error('Failed to update secret')
    }

    return true
  } finally {
    // BE-1: the connection is released on success AND on every throw path.
    await psql.clean()
  }
}
