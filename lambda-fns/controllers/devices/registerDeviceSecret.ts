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

  if (decodeDeviceSecret(secret) === null) {
    throw new Error(`Invalid device secret: expected ${DEVICE_SECRET_BYTES} bytes of base64`)
  }

  await psql.connect()

  await psql.query(`
                    INSERT INTO device_secrets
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
                          `, [uuid, secret, Date.now()])

  await psql.clean()

  return { uuid }
}
