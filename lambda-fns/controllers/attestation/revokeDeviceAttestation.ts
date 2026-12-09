import psql from '../../psql'
import { assertValidUuid } from '../../utilities/assertValidUuid'

// Additive revocation mutation: a secret set/reset invalidates the device
// attestation, so the app calls this with the identity it is abandoning before
// clearing its local record. Deletes every recorded attestation for the uuid
// (both platforms). Idempotent by design: revoking an identity with no
// recorded attestation still returns true — the caller's goal is "this uuid is
// not attested afterwards", which holds either way.
export default async function main (uuid: string): Promise<boolean> {
  await psql.connect()

  assertValidUuid(uuid, 'uuid')

  await psql.query(
    `DELETE FROM "DeviceAttestations" WHERE "uuid" = $1`,
    [uuid.toLowerCase()]
  )

  return true
}
