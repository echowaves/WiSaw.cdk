import psql from '../../psql'

import { assertValidUuid } from '../../utilities/assertValidUuid'

export default async function main( friendshipUuid: string, uuid: string) {
  // here validate values before inserting into DB
  assertValidUuid(friendshipUuid, 'friendshipUuid')
  // uuid is the acting identity: every mutation takes it (2026-12-12 bug fix, user
  // decision) so the attestation gate has an identity to bind. Delete semantics are
  // unchanged — membership ownership enforcement is a separate concern.
  assertValidUuid(uuid, 'uuid')

  await psql.connect()

  await psql.query(`      
    DELETE from "Friendships"
      WHERE "friendshipUuid" = $1
  `, [friendshipUuid])

  await psql.clean()

  return "OK"
}
