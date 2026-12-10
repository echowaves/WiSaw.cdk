import dayjs, { type Dayjs } from 'dayjs'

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

// Writes a join grant for a device joining an existing identity: a short-lived single-use
// vouch that lets the joining device's silent null-credential launch attestation pass gate
// case 2 until its first successful record. A malformed or absent deviceUUID never fails
// the registration — the grant is simply skipped (the device must then present the
// registered credentials when it attests).
async function writeJoinGrant (uuid: string, deviceUUID: unknown): Promise<void> {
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

export default async function main(
  uuid: string,
  nickName: string,
  secret: string,
  deviceUUID?: string | null,
) {
  await psql.connect()

  const existingSecret = (
    await psql.query(
      `SELECT *
              FROM "Secrets"
              WHERE "nickName" = $1
  `, [nickName.toLowerCase()]
    )
  ).rows

  // no records with this nickName found -- create new secret record
  if (existingSecret.length === 0) {
    const createdAt = dayjs().toISOString()
    const updatedAt = createdAt

    // here validate values before inserting into DB
    assertValidUuid(uuid, 'uuid')

    // regex for testing nickName
    const nickNameValid = /^[\u00BF-\u1FFF\u2C00-\uD7FF\w_-]{5,255}$/.test(
      nickName.toLowerCase(),
    )
    const secretValid =
      secret.length >= minNickNameLength && secret.length <= maxNickNameLength

    if (!nickNameValid || !secretValid) {
      throw new Error(`Invalid nickName and or Secret`)
    }

    const newSecret = (
      await psql.query(`
                    INSERT INTO "Secrets"
                    (
                        "uuid",
                        "nickName",
                        "secret",
                        "createdAt",
                        "updatedAt"
                    ) values (
                      $1,
                      $2,   
                      $3,
                      $4,
                      $4
                    )
                    returning *
                    `, [uuid, nickName.toLowerCase(), _hash(secret), createdAt])
    ).rows
    await psql.clean()

    return plainToClass(Secret, newSecret[0])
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
