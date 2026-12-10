import psql from '../../psql'
import { assertValidUuid } from '../../utilities/assertValidUuid'

import { _hash } from '../secrets/_hash'

import { normalizePlatform } from './_attestation'

// Per-device revocation: the app calls this with the identity it is abandoning (a register
// under a different uuid, or a reset) and the device's own deviceUUID. Deletes only the
// presenting device's row — a stranger who knows the public uuid but not that device's
// deviceUUID deletes nothing (REVOKE-2). Idempotent by design: no matching row still
// returns true — the caller's goal is "this device is not attested afterwards", which holds
// either way.
export default async function main (uuid: string, platform: string, deviceUUID: string): Promise<boolean> {
  try {
    await psql.connect()
    assertValidUuid(uuid, 'uuid')
    const normalizedPlatform = normalizePlatform(platform)
    // Shape check before any DB work: the same assertValidUuid the identity uuid uses.
    assertValidUuid(deviceUUID, 'deviceUUID')
    const deviceUUIDHash = _hash(deviceUUID)

    await psql.query(
      `DELETE FROM "DeviceAttestations" WHERE "uuid" = $1 AND "platform" = $2 AND "deviceUUIDHash" = $3`,
      [uuid.toLowerCase(), normalizedPlatform, deviceUUIDHash]
    )

    return true
  } finally {
    // BE-1: the connection is released on success AND on every throw path.
    await psql.clean()
  }
}
