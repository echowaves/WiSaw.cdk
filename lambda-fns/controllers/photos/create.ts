import dayjs, { type Dayjs } from 'dayjs'
import { GeoPlacesClient, ReverseGeocodeCommand } from '@aws-sdk/client-geo-places'

import { plainToClass } from 'class-transformer'

import psql from '../../psql'
import { assertValidUuid } from '../../utilities/assertValidUuid'
import { buildCaptureRecord, canonicalCaptureBytes, decodeDeviceSecret, verifyCaptureHmac, type CaptureRecord } from '../../utilities/captureRecord'
import { mapGeocodeResult, defaultToEmpty, type GeocodeResult } from '../../utilities/geocodeResult'

import Photo from '../../models/photo'
import watch from './watch'

const client = new GeoPlacesClient({})

async function reverseGeocode (lat: number, lon: number): Promise<GeocodeResult | null> {
  try {
    const params = {
      QueryPosition: [lon, lat],
      Language: 'en' as const,
      MaxResults: 1,
         }
    const command = new ReverseGeocodeCommand(params)
    const response = await client.send(command)
    const item = response.ResultItems?.[0]
    if (item?.Address != null) {
      return mapGeocodeResult(item.Address)
         }
    return null
       } catch (error) {
    console.error('Reverse geocode failed:', error)
    return null
       }
    }

/** The signed capture record off the wire. Optional fields because a resolver must not trust them. */
interface CaptureArgs {
  nonce?: unknown
  capturedAt?: unknown
  photoHash?: unknown
  hmac?: unknown
}

interface NewPhotoRow {
  photoId: string
  uuid: string
  lat: number
  lon: number
  video: boolean
  createdAt: string
  updatedAt: string
  // The geocoder yields null for anything it could not resolve; the columns accept it.
  locality: string | null
  district: string | null
  region: string | null
  country: string | null
  countryCode: string | null
}

/**
 * The secret this device registered, as key bytes — or null when the device has none. Either way the
 * upload is rejected: an unregistered uuid claiming a well-known device id must never fall through
 * to "no signature required", which is why the client-claimed uuid carries no trust of its own.
 */
async function _lookupDeviceSecret (deviceId: string): Promise<Buffer | null> {
  const rows = (
    await psql.query('SELECT secret FROM "DeviceSecrets" WHERE uuid = $1', [deviceId])
  ).rows

  if (rows.length === 0) return null

  const secret = decodeDeviceSecret(rows[0].secret)
  // A row whose secret will not decode is an unusable anchor: reject, and name the real reason —
  // "unregistered" would send whoever debugs this looking in the wrong place.
  if (secret === null) throw new Error('Stored device secret is not a valid key')
  return secret
}

/**
 * Rebuilds the canonical bytes the app signed and verifies them against the registered secret.
 * Throws on a missing secret, malformed capture args, or a signature mismatch — so the only record
 * this returns is a verified one, which is what keeps "no verified record ⇒ no photo row" in one place.
 */
async function _verifyCapture (deviceId: string, photoId: string, video: boolean, capture: CaptureArgs): Promise<CaptureRecord> {
  const secret = await _lookupDeviceSecret(deviceId)
  if (secret === null) throw new Error('Unregistered device: no capture secret stored for this uuid')

  const record = buildCaptureRecord({
    photoId,
    nonce: capture.nonce,
    capturedAt: capture.capturedAt,
    photoHash: capture.photoHash,
    video
  })
  if (record === null) throw new Error('Malformed capture record')

  if (!verifyCaptureHmac({ secret, canonical: canonicalCaptureBytes(record), hmacB64: capture.hmac })) {
    throw new Error('Capture signature mismatch')
  }

  return record
}

/** Has this nonce already bought a photo? The unique key is the real gate; this read answers early. */
async function _nonceAlreadyRecorded (nonce: string): Promise<boolean> {
  const rows = await psql.query('SELECT 1 FROM "CaptureNonces" WHERE nonce = $1', [nonce])
  return rows.rows.length > 0
}

/**
 * A nonce we have already recorded buys nothing new. The one honest case is a client retrying a
 * create whose response it never received: the photo row exists and this device owns it, so hand it
 * back — which is also how a duplicate photoId gets served. A row owned by a different device is
 * not a retry, it is a replay attempt, and it is rejected without writing.
 */
async function _replayedPhoto (photoId: string, uuid: string): Promise<any> {
  // "active" matters: deletePhoto is a soft delete and has no caller check, so a retry can race a
  // deletion. Handing back an inactive row would tell the client its upload succeeded for a photo no
  // feed will ever show; failing here is the honest answer.
  const existing = (
    await psql.query('SELECT * FROM "Photos" WHERE "id" = $1 AND "uuid" = $2 AND "active" = true', [photoId, uuid])
  ).rows

  // Cleaned through the same wrapper the rejection path uses: a cleanup failure must not replace the
  // reason this call was refused with a connection error.
  await _discardConnection()

  if (existing.length === 0) throw new Error('Capture record already used')
  return plainToClass(Photo, existing[0])
}

/**
 * Which relation a 23505 came from. Postgres reports the offending object in `constraint`, `table`, or
 * only in the message depending on driver and version, so all three are consulted, case-insensitively:
 * these tables are PascalCase while older code (and some drivers) report lowercase. Naming a relation
 * that does not exist here is silent — the branch never fires and the client gets a raw database error.
 */
function _uniqueViolationOn (error: any, relation: string): boolean {
  if (error?.code !== '23505') return false
  const where = `${String(error?.constraint ?? '')} ${String(error?.table ?? '')} ${String(error?.message ?? '')}`
  return where.toLowerCase().includes(relation.toLowerCase())
}

/**
 * Photo row and its nonce in ONE statement, so neither can be committed without the other: both
 * inserts are data-modifying CTEs of a single query, which Postgres runs as one implicit
 * transaction — a unique violation on either rolls back both, and so does a Lambda dying mid-write.
 * BEGIN/COMMIT is deliberately not used. Not because another Lambda could leak into our transaction —
 * serverless-postgres keeps one pg.Client per instance and Node Lambdas run one invocation at a time —
 * but because an early return would leave this warm container idle-in-transaction for the NEXT
 * invocation to inherit, Postgres does not report such a session as idle so psql.clean() can never
 * reclaim it, and the wrapper's reconnect-and-retry would replay a statement outside the dead
 * transaction. One implicit transaction has none of those failure modes.
 */
async function _insertPhotoWithNonce (row: NewPhotoRow, nonce: string): Promise<any | null> {
  const rows = (
    await psql.query(`
      WITH new_photo AS (
        INSERT INTO "Photos"
          (
                "id",
                "uuid",
                "location",
                "video",
                "createdAt",
                "updatedAt",
                "locality",
                "district",
                "region",
                "country",
                "countryCode"
           ) values (
              $1,
              $2,
          ST_MakePoint($4, $3),
              $5,
              $6,
              $7,
              $8,
              $9,
              $10,
              $11,
              $12
             )
        returning *
      ),
      nonce_recorded AS (
        INSERT INTO "CaptureNonces" (nonce, "createdAt")
             values ($13, $14)
        returning nonce
      )
      SELECT p.*
        FROM new_photo p
       WHERE EXISTS (SELECT 1 FROM nonce_recorded)
                          `, [row.photoId, row.uuid, row.lat, row.lon, row.video, row.createdAt, row.updatedAt, row.locality, row.district, row.region, row.country, row.countryCode, nonce, Date.now()])
  ).rows

  return rows[0] ?? null
}

/** Release pooled backends without letting a cleanup failure mask the original error. */
async function _discardConnection (): Promise<void> {
  try {
    await psql.clean()
  } catch (cleanupError) {
    console.error('connection cleanup failed', cleanupError)
  }
}

/**
 * A refusal that reaches this controller is never the expected post-deploy case: app builds older
 * than the capture change omit the capture args, fail AppSync argument validation, and never get
 * here. What does arrive and get refused is a record signed with a superseded secret, a forged or
 * altered record, a replay, or a wiring bug that dropped an argument — and without a reason in the
 * logs there is no way to tell those apart, which is also what the recorded Option B trigger
 * depends on seeing. Reason text only: never the secret, never the hmac.
 */
function _logOutcome (written: boolean, photoId: string, uuid: string, error: any): void {
  const reason = String(error?.message ?? error)
  if (written) {
    console.error('createPhoto failed after its row was written', { photoId, uuid, reason })
    return
  }
  console.warn('capture rejected', { photoId, uuid, reason })
}

export default async function main (
  photoId: string,
  uuid: string,
  lat: number,
  lon: number,
  video: boolean,
  capture: CaptureArgs = {},
) {
  const outcome = { written: false }
  try {
    return await _createVerified(outcome, photoId, uuid, lat, lon, video, capture)
  } catch (error: any) {
    _logOutcome(outcome.written, photoId, uuid, error)
    // Rejections used to leave the pooled client alone; clean() is what sheds excess backends when the
    // database is under utilization pressure, and it must run on the dominant path too.
    await _discardConnection()
    throw error
  }
}

async function _createVerified (
  outcome: { written: boolean },
  photoId: string,
  uuid: string,
  lat: number,
  lon: number,
  video: boolean,
  capture: CaptureArgs
): Promise<any> {
  assertValidUuid(photoId, 'photoId')
  assertValidUuid(uuid, 'uuid')

  await psql.connect()

  // Device-bound capture: no verified record, no photo row. Everything that writes comes after this.
  // Only the anchor lookup is case-folded; Photos.uuid keeps whatever the client sent.
  const record = await _verifyCapture(uuid.toLowerCase(), photoId, video, capture)

  if (await _nonceAlreadyRecorded(record.nonce)) {
    return await _replayedPhoto(photoId, uuid)
  }

  // Check abuse reports — but if photo already exists (idempotent), skip abuse check and return existing
  const abuseCount = (
    await psql.query(`
      SELECT COUNT(*)
              FROM "AbuseReports"
              INNER JOIN "Photos" on "AbuseReports"."photoId" = "Photos"."id"
              WHERE "Photos"."uuid" = $1
     `, [uuid])
     ).rows[0].count

  if (abuseCount > 3) {
    // Photo already exists for THIS device? Return it (idempotent — skip abuse check). The uuid
    // filter is what keeps a banned device from reading back somebody else's row by id.
    const existing = (
      await psql.query(`SELECT * FROM "Photos" WHERE "id" = $1 AND "uuid" = $2 AND "active" = true`, [photoId, uuid])
     ).rows

    if (existing.length > 0) {
      await psql.clean()
      return plainToClass(Photo, existing[0])
    }

    throw 'You are banned'
  }

  const createdAt = dayjs().toISOString()
  const updatedAt = createdAt

  // Reverse geocode to get locality data
  const geo = await reverseGeocode(lat, lon)
  const geoFields = defaultToEmpty(geo ?? mapGeocodeResult({} as any))
  const locality = geoFields.locality
  const district = geoFields.district
  const region = geoFields.region
  const country = geoFields.country
  const countryCode = geoFields.countryCode

  let photo

  try {
    photo = await _insertPhotoWithNonce({
      photoId,
      uuid,
      lat,
      lon,
      video,
      createdAt,
      updatedAt,
      locality,
      district,
      region,
      country,
      countryCode
    }, record.nonce)

    if (photo === null) {
      // Defensive: the statement committed yet returned no row. A duplicate nonce does not arrive
      // here — it raises 23505 and is caught below — so this should be unreachable. Refuse rather
      // than report success with no photo, and let _replayedPhoto decide if a retry can be served.
      return await _replayedPhoto(photoId, uuid)
    }

    outcome.written = true
    await psql.clean()

    // Forensic trail for the capture we accepted — which record, and the file hash inside it. Never
    // the secret and never the hmac: those are the trust anchor, and a log line is not where they go.
    // The hash goes out truncated: buildCaptureRecord already caps its size, and sixteen base64 chars
    // still tell one accepted capture from another without letting a caller size our logs.
    console.log('capture verified', { photoId, uuid, nonce: record.nonce, photoHash: record.photoHash.slice(0, 16) })

    await watch(photo.id, uuid)

    return plainToClass(Photo, photo)
  } catch (error: any) {
    // The nonce raced a concurrent copy of this upload; the single statement rolled back, so neither
    // a photo row nor a nonce was written. Same verdict as the pre-check above.
    if (_uniqueViolationOn(error, 'CaptureNonces')) {
      return await _replayedPhoto(photoId, uuid)
    }

    // UNIQUE violation on the photo id: created concurrently, or an earlier attempt whose response
    // the client never got. _replayedPhoto returns the row only when this uuid owns it and it is still
    // active, so a row belonging to another device is refused instead of handed over.
    if (_uniqueViolationOn(error, 'Photos')) {
      return await _replayedPhoto(photoId, uuid)
    }

    throw error
  }
}
