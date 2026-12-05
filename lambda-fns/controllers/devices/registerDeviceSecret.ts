import psql from '../../psql'

import { assertValidUuid } from '../../utilities/assertValidUuid'
import { decodeDeviceSecret, DEVICE_SECRET_BYTES } from '../../utilities/captureRecord'

/**
 * Registers — or refreshes — the per-device signing secret that createPhoto uses to verify a signed
 * capture record. The app calls this lazily at its first upload, so re-registering the same uuid is
 * normal: it upserts, and a re-minted secret replaces the old trust anchor.
 *
 * The secret is write-only. It is never returned and nothing about it is logged.
 */
export default async function main (uuid: string, secret: string): Promise<{ uuid: string }> {
  assertValidUuid(uuid, 'uuid')
  // The anchor key is case-folded on the way in and on the way out of createPhoto, so a device that
  // ever capitalizes its id cannot end up with an anchor it can never satisfy.
  const deviceId = uuid.toLowerCase()

  if (decodeDeviceSecret(secret) === null) {
    throw new Error(`Invalid device secret: expected ${DEVICE_SECRET_BYTES} bytes of base64`)
  }

  await psql.connect()

  await psql.query(`
                    INSERT INTO "DeviceSecrets"
                      (
                            uuid,
                            secret,
                            "createdAt"
                       ) values (
                          $1,
                          $2,
                          $3
                         )
                    ON CONFLICT (uuid) DO UPDATE
                      SET secret = EXCLUDED.secret,
                          "createdAt" = EXCLUDED."createdAt"
                          `, [deviceId, secret, Date.now()])

  await psql.clean()

  return { uuid }
}
