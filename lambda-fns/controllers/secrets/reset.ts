import psql from '../../psql'
import { assertValidUuid } from '../../utilities/assertValidUuid'

import { _hash } from './_hash'

import { normalizePlatform } from '../attestation/_attestation'

// Attestation-gated secret reset: a gate + confirmation, not a mutation. It succeeds only
// when the caller's deviceUUID has a DeviceAttestations row for that uuid — i.e. the device
// is properly attested and already carries this identity. Nothing is dropped server-side:
// the app performs the local identity abandon and revokes its own row via the existing
// revokeDeviceAttestation. The row check deliberately does NOT reuse
// assertAttestationJoiningAllowed — different intent (authorization, not joining); the
// one-line query inline is fine for two call sites.
export default async function main (uuid: string, deviceUUID: string, platform: string): Promise<boolean> {
  try {
    await psql.connect()

    assertValidUuid(uuid, 'uuid')
    assertValidUuid(deviceUUID, 'deviceUUID')
    // Shape-check the platform too: an unsupported platform is a client bug, and
    // failing here keeps the gate honest about what an attested device looks like.
    normalizePlatform(platform)

    const attested = await psql.query(
      'SELECT 1 FROM "DeviceAttestations" WHERE "uuid" = $1 AND "deviceUUIDHash" = $2 LIMIT 1',
      [uuid.toLowerCase(), _hash(deviceUUID)]
    )
    if (attested.rows.length === 0) {
      throw new Error('Secret reset requires an attested device')
    }

    return true
  } finally {
    // BE-1: the connection is released on success AND on every throw path.
    await psql.clean()
  }
}
