import psql from '../../psql'
import { assertValidUuid } from '../../utilities/assertValidUuid'

import { _hash } from '../secrets/_hash'

import { assertValidDeviceIdString, normalizePlatform } from './_attestation'

// Per-device revocation: the app calls this with the identity it is abandoning (a register
// under a different uuid, or a reset) and the device's own deviceIdString. Deletes only the
// presenting device's row — a stranger who knows the public uuid but not that device's
// deviceIdString deletes nothing (REVOKE-2). Idempotent by design: no matching row still
// returns true — the caller's goal is "this device is not attested afterwards", which holds
// either way.
export default async function main (uuid: string, platform: string, deviceIdString: string): Promise<boolean> {
  await psql.connect()

  assertValidUuid(uuid, 'uuid')
  const normalizedPlatform = normalizePlatform(platform)
  assertValidDeviceIdString(deviceIdString)
  const deviceIdStringHash = _hash(deviceIdString)

  await psql.query(
    `DELETE FROM "DeviceAttestations" WHERE "uuid" = $1 AND "platform" = $2 AND "deviceIdStringHash" = $3`,
    [uuid.toLowerCase(), normalizedPlatform, deviceIdStringHash]
  )

  return true
}
