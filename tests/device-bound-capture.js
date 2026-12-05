/* eslint-env node */
/* global require, describe, it, before, after, afterEach, Buffer, console */

// Device-bound photo capture (Option A). The app mints a per-device secret and signs a canonical
// capture record at capture time (../WiSaw/src/utils/deviceCredential.js). createPhoto must rebuild
// those exact bytes, verify the HMAC against the secret that device registered, and refuse to write
// a photo row for an unregistered device, a bad signature, or a nonce it has already recorded.
//
// Two halves are pinned here: the byte-level contract (canonical form + RFC 2104 construction, using
// the app's own hand-rolled HMAC so we are not just restating our implementation), and the
// write/no-write behaviour in the controller.

require('ts-node/register/transpile-only')

const Module = require('module')
const path = require('path')
const crypto = require('crypto')
const { expect } = require('chai')
const { describe, it, before, after, afterEach } = require('mocha')

// lambda-fns/psql.ts imports the RDS CA bundle as a module; Node cannot parse .pem. Same stub as
// tests/photo-delete-soft.js — must be in place before anything pulls in psql.
const pemPath = path.resolve(__dirname, '../lambda-fns/certs/global-bundle.pem')
if (require.cache[pemPath] === undefined) {
  const stub = new Module(pemPath, null)
  stub.filename = pemPath
  stub.loaded = true
  stub.exports = 'FAKE-CA-FOR-TESTS'
  require.cache[pemPath] = stub
}

const { GeoPlacesClient } = require('@aws-sdk/client-geo-places')

// createPhoto builds a GeoPlaces client at import time and reverse-geocodes before writing. Answer
// empty so the success path stays offline and deterministic; restored in after().
const realGeoSend = GeoPlacesClient.prototype.send
const watchModule = require('../lambda-fns/controllers/photos/watch.ts')
// Same reason: watch() writes Watchers rows and recounts watchers — not what these tests are about.
const realWatchDefault = watchModule.default

const createPhoto = require('../lambda-fns/controllers/photos/create.ts').default
const registerDeviceSecret = require('../lambda-fns/controllers/devices/registerDeviceSecret.ts').default
const psql = require('../lambda-fns/psql.ts').default
const { canonicalCaptureBytes, verifyCaptureHmac, buildCaptureRecord } = require('../lambda-fns/utilities/captureRecord.ts')

const PHOTO_ID = '3f2a7c1d-9b4e-4a56-8d2f-1c3b5a7e9d01'
const DEVICE_UUID = '8f2a1111-2222-4333-8444-555566667777'
const OTHER_PHOTO = '1d0e9c8b-7a6f-4554-9321-0fedcba98765'
const OTHER_DEVICE = '7a1b2222-3333-4444-9555-666677778888'
const NONCE = 'b1e0c9d4-5a6f-4b7c-8d9e-0f1a2b3c4d5e'
const CAPTURED_AT = 1733000000000
const PHOTO_HASH = Buffer.alloc(32, 3).toString('base64')
const SECRET_B64 = Buffer.alloc(32, 7).toString('base64')
const OTHER_SECRET_B64 = Buffer.alloc(32, 9).toString('base64')

// ---------------------------------------------------------------------------
// The app's side of the contract, transcribed from src/utils/deviceCredential.js: canonical bytes
// built by string template (not by our util) and HMAC-SHA256 assembled from ipad/opad by hand.
// ---------------------------------------------------------------------------
function appCanonical ({ photoId, nonce, capturedAt, photoHash, type }) {
  return '{"photoId":' + JSON.stringify(photoId) +
    ',"nonce":' + JSON.stringify(nonce) +
    ',"capturedAt":' + capturedAt +
    ',"photoHash":' + JSON.stringify(photoHash) +
    ',"type":' + JSON.stringify(type) + '}'
}

function appHmacBase64 (secretB64, message) {
  const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest()
  let key = Buffer.from(secretB64, 'base64')
  if (key.length > 64) key = sha256(key)
  const block = Buffer.alloc(64)
  key.copy(block)
  const ipad = Buffer.alloc(64)
  const opad = Buffer.alloc(64)
  for (let i = 0; i < 64; i++) {
    ipad[i] = block[i] ^ 0x36
    opad[i] = block[i] ^ 0x5c
  }
  const inner = sha256(Buffer.concat([ipad, Buffer.from(message, 'utf8')]))
  return sha256(Buffer.concat([opad, inner])).toString('base64')
}

/** Signs the way the app does, for a record with photoId/nonce/capturedAt/photoHash/video folded in. */
function sign ({ photoId = PHOTO_ID, nonce = NONCE, capturedAt = CAPTURED_AT, photoHash = PHOTO_HASH, video = false } = {}, secret = SECRET_B64) {
  const canonical = appCanonical({ photoId, nonce, capturedAt, photoHash, type: video === true ? 'video' : 'image' })
  return {
    nonce,
    capturedAt,
    photoHash,
    hmac: appHmacBase64(secret, canonical)
  }
}

function photoRow (overrides = {}) {
  return Object.assign({
    id: PHOTO_ID,
    uuid: DEVICE_UUID,
    location: null,
    commentsCount: 0,
    watchersCount: 0,
    createdAt: '2026-12-04T00:00:00.000Z',
    updatedAt: '2026-12-04T00:00:00.000Z',
    active: true,
    video: false,
    width: null,
    height: null,
    duration: null,
    locality: null,
    district: null,
    region: null,
    country: null,
    countryCode: null,
    lastComment: null
  }, overrides)
}

/** Photo row and its nonce in one statement — the shape createPhoto must use. */
const isAtomicInsert = (statement) =>
  /INSERT INTO "Photos"/i.test(statement) && /INTO "CaptureNonces"/i.test(statement)

/** Fails when the promise resolves; otherwise asserts on the rejection message. No plugin needed. */
async function expectRejection (promise, pattern) {
  let caught = null
  try {
    await promise
  } catch (error) {
    caught = error
  }
  if (caught === null) throw new Error(`expected a rejection${pattern === undefined ? '' : ` matching ${String(pattern)}`}`)
  if (pattern !== undefined) expect(String(caught?.message ?? caught)).to.match(pattern)
  return caught
}

before(() => {
  GeoPlacesClient.prototype.send = async function () {
    return { ResultItems: [] }
  }
})

after(() => {
  GeoPlacesClient.prototype.send = realGeoSend
  watchModule.default = realWatchDefault
})

describe('capture record — canonical bytes', () => {
  it('pins the exact signed bytes (fixed key order, no whitespace)', () => {
    const canonical = canonicalCaptureBytes({
      photoId: 'p1',
      nonce: 'n1',
      capturedAt: 1733000000000,
      photoHash: 'hash',
      type: 'image'
    })
    expect(canonical).to.equal(
      '{"photoId":"p1","nonce":"n1","capturedAt":1733000000000,"photoHash":"hash","type":"image"}'
    )
  })

  it('ignores the caller key order — the signed bytes are the contract, not the object literal', () => {
    const one = canonicalCaptureBytes({ type: 'video', photoId: PHOTO_ID, capturedAt: CAPTURED_AT, nonce: NONCE, photoHash: PHOTO_HASH })
    const two = canonicalCaptureBytes({ photoId: PHOTO_ID, nonce: NONCE, capturedAt: CAPTURED_AT, photoHash: PHOTO_HASH, type: 'video' })
    expect(one).to.equal(two)
    expect(one).to.equal(appCanonical({ photoId: PHOTO_ID, nonce: NONCE, capturedAt: CAPTURED_AT, photoHash: PHOTO_HASH, type: 'video' }))
  })

  it('keeps capturedAt a JSON number, not a string', () => {
    const canonical = canonicalCaptureBytes({ photoId: PHOTO_ID, nonce: NONCE, capturedAt: CAPTURED_AT, photoHash: PHOTO_HASH, type: 'image' })
    expect(canonical).to.include('"capturedAt":' + CAPTURED_AT)
  })
})

describe('capture record — HMAC verification', () => {
  it('accepts what the app construction produced', () => {
    const canonical = appCanonical({ photoId: PHOTO_ID, nonce: NONCE, capturedAt: CAPTURED_AT, photoHash: PHOTO_HASH, type: 'image' })
    const ok = verifyCaptureHmac({
      secret: Buffer.from(SECRET_B64, 'base64'),
      canonical,
      hmacB64: appHmacBase64(SECRET_B64, canonical)
    })
    expect(ok).to.equal(true)
  })

  it('matches RFC 4231 test case 2', () => {
    const expected = Buffer.from('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843', 'hex').toString('base64')
    expect(verifyCaptureHmac({
      secret: Buffer.from('Jefe', 'utf8'),
      canonical: 'what do ya want for nothing?',
      hmacB64: expected
    })).to.equal(true)
  })

  it('rejects a tampered field, a wrong secret, and non-base64 hmacs', () => {
    const record = { photoId: PHOTO_ID, nonce: NONCE, capturedAt: CAPTURED_AT, photoHash: PHOTO_HASH, type: 'image' }
    const canonical = appCanonical(record)
    const good = appHmacBase64(SECRET_B64, canonical)
    const secret = Buffer.from(SECRET_B64, 'base64')

    const tampered = appCanonical({ ...record, nonce: 'f0000000-0000-4000-8000-000000000000' })
    expect(verifyCaptureHmac({ secret, canonical: tampered, hmacB64: good })).to.equal(false)

    const otherKey = appHmacBase64(OTHER_SECRET_B64, canonical)
    expect(verifyCaptureHmac({ secret, canonical, hmacB64: otherKey })).to.equal(false)

    expect(verifyCaptureHmac({ secret, canonical, hmacB64: 'not base64!!' })).to.equal(false)
    expect(verifyCaptureHmac({ secret, canonical, hmacB64: good.slice(0, 20) })).to.equal(false)
    expect(verifyCaptureHmac({ secret, canonical, hmacB64: undefined })).to.equal(false)
  })
})

describe('capture record — hash bounds', () => {
  const withHash = (photoHash) =>
    buildCaptureRecord({ photoId: PHOTO_ID, nonce: NONCE, capturedAt: CAPTURED_AT, photoHash, video: false })

  it('accepts a SHA-256 digest and anything up to SHA-512', () => {
    for (const bytes of [32, 64]) {
      const photoHash = Buffer.alloc(bytes, 5).toString('base64')
      const record = withHash(photoHash)
      expect(record, `a ${bytes}-byte digest must be accepted`).to.not.equal(null)
      expect(record.photoHash).to.equal(photoHash)
    }
  })

  it('refuses a hash that is not a plausible digest — too short, or sized by the caller', () => {
    expect(withHash(Buffer.alloc(31, 5).toString('base64'))).to.equal(null)
    expect(withHash(Buffer.alloc(65, 5).toString('base64'))).to.equal(null)
    expect(withHash(Buffer.alloc(200 * 1024, 8).toString('base64'))).to.equal(null)
    expect(withHash('not base64!!')).to.equal(null)
  })
})

describe('createPhoto — device-bound verification', () => {
  let restores = []
  let watchCalls = []

  const patch = (obj, name, value) => {
    const orig = obj[name]
    obj[name] = value
    restores.push(() => { obj[name] = orig })
  }

  /** Stub psql; answers by regex. Every statement is recorded so "no write" is provable. */
  function stubPsql (opts = {}) {
    const sql = []
    patch(psql, 'connect', async () => {})
    patch(psql, 'clean', async () => {})
    patch(psql, 'query', async (statement, params) => {
      sql.push({ statement, params })
      if (/FROM "DeviceSecrets"/i.test(statement)) {
        return { rows: opts.secret === null ? [] : [{ secret: opts.secret ?? SECRET_B64 }] }
      }
      if (/FROM "CaptureNonces"/i.test(statement)) {
        return { rows: opts.nonceSeen === true ? [{ '?column?': 1 }] : [] }
      }
      if (/INSERT INTO "Photos"/i.test(statement)) {
        if (opts.insertError !== undefined && opts.insertError !== null) throw opts.insertError
        return { rows: [photoRow(opts.storedPhoto ?? {})] }
      }
      if (/FROM "Photos"/i.test(statement)) {
        if (opts.existingPhoto === undefined) return { rows: [] }
        // Honour the ownership filter, so a test can tell "a row with that id exists" apart from
        // "that row belongs to the caller".
        if (/"uuid" = \$2/i.test(statement) && opts.existingPhoto.uuid !== params[1]) return { rows: [] }
        // Honour the soft-delete filter too, so "deleted row is not a fresh success" is provable.
        if (/"active" = true/i.test(statement) && opts.existingPhoto.active === false) return { rows: [] }
        return { rows: [opts.existingPhoto] }
      }
      if (/COUNT\(\*\)/i.test(statement)) return { rows: [{ count: opts.abuseCount ?? '0' }] }
      return { rows: [] }
    })

    watchCalls = []
    patch(watchModule, 'default', async (photoId, uuid) => {
      watchCalls.push({ photoId, uuid })
      return 1
    })
    return sql
  }

  const wroteAnything = (sql) =>
    sql.some(({ statement }) => /INSERT INTO "Photos"/i.test(statement) || /INTO "CaptureNonces"/i.test(statement))

  afterEach(() => {
    for (const restore of restores) restore()
    restores = []
  })

  it('writes the photo row and its nonce in ONE statement', async () => {
    const sql = stubPsql()
    const photo = await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign())

    expect(photo.id).to.equal(PHOTO_ID)
    const inserts = sql.filter(({ statement }) => /INSERT/i.test(statement))
    expect(inserts.map(({ statement }) => statement)).to.have.lengthOf(1)
    expect(isAtomicInsert(inserts[0].statement)).to.equal(true)

    // One transaction, no BEGIN/COMMIT: this connection cannot pin a transaction across statements.
    expect(sql.some(({ statement }) => /^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(statement))).to.equal(false)

    const params = inserts[0].params
    expect(params).to.include(PHOTO_ID)
    expect(params).to.include(DEVICE_UUID)
    expect(params).to.include(NONCE)
    expect(params[params.length - 1]).to.be.a('number') // nonce createdAt: epoch ms
    expect(watchCalls).to.deep.equal([{ photoId: PHOTO_ID, uuid: DEVICE_UUID }])
  })

  it('rejects an unregistered device and writes nothing', async () => {
    const sql = stubPsql({ secret: null })
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /Unregistered device/)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('rejects a stored secret that cannot be used as a key, and writes nothing', async () => {
    const sql = stubPsql({ secret: 'junk' })
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /not a valid key/)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('rejects a secret the app did not register (wrong key) and writes nothing', async () => {
    const sql = stubPsql({ secret: OTHER_SECRET_B64 })
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /signature mismatch/)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('rejects a tampered capture record and writes nothing', async () => {
    const sql = stubPsql()
    const honest = sign()
    await expectRejection(
      createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, { ...honest, capturedAt: honest.capturedAt + 60000 }),
      /signature mismatch/
    )
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('rejects missing capture args and a malformed uuid, and writes nothing', async () => {
    const sql = stubPsql()
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, {}))
    await expectRejection(createPhoto(PHOTO_ID, 'not-a-uuid', 34.05, -118.25, false, sign()), /Wrong UUID format/)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('rejects a replay of a recorded nonce when no photo matches the device', async () => {
    const sql = stubPsql({ nonceSeen: true })
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /already used/)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('hands back the existing photo when a lost response made the client retry the same record', async () => {
    const sql = stubPsql({ nonceSeen: true, existingPhoto: photoRow() })
    const photo = await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign())
    expect(photo.id).to.equal(PHOTO_ID)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('treats a nonce unique violation from a concurrent copy as the same replay', async () => {
    // The name Postgres actually generates for the CaptureNonces primary key — an earlier fixture used
    // the snake_case table name and so passed while production code classified nothing.
    const conflict = Object.assign(new Error('duplicate key value violates unique constraint "CaptureNonces_pkey"'), {
      code: '23505',
      constraint: 'CaptureNonces_pkey'
    })
    const sql = stubPsql({ insertError: conflict, existingPhoto: photoRow() })
    const photo = await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign())
    expect(photo.id).to.equal(PHOTO_ID)
    // The failing statement is the only write attempted, and it rolled back as one unit.
    expect(sql.filter(({ statement }) => /INSERT/i.test(statement))).to.have.lengthOf(1)
  })

  it('keeps the refusal reason when releasing the connection fails', async () => {
    stubPsql({ nonceSeen: true })
    patch(psql, 'clean', async () => { throw new Error('backend shutdown') })
    const errors = []
    patch(console, 'error', (...args) => { errors.push(args) })
    // The reason someone needs is the capture verdict; a cleanup failure is reported alongside it, never
    // in place of it.
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /already used/)
    expect(errors.some((args) => args[0] === 'connection cleanup failed')).to.equal(true)
  })

  it('classifies a nonce conflict however Postgres reports it', async () => {
    // node-postgres fills `constraint`, other paths surface only `table` or only the message. A shape we
    // fail to recognise is not a wrong log line — the client receives a raw database error instead of
    // the idempotent replay, and it looks exactly like a forged capture.
    const shapes = [
      { constraint: 'CaptureNonces_pkey' },
      { table: 'CaptureNonces' },
      { messageOnly: true }
    ]
    for (const shape of shapes) {
      const message = 'duplicate key value violates unique constraint "CaptureNonces_pkey"'
      const conflict = Object.assign(new Error(message), { code: '23505' })
      if (shape.constraint !== undefined) conflict.constraint = shape.constraint
      if (shape.table !== undefined) conflict.table = shape.table
      const sql = stubPsql({ insertError: conflict, existingPhoto: photoRow() })
      const photo = await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign())
      expect(photo.id, `shape ${JSON.stringify(shape)} must replay`).to.equal(PHOTO_ID)
      expect(wroteAnything(sql)).to.equal(true) // the one statement that conflicted
    }
  })

  it('leaves the nonce insert unconditional — ON CONFLICT would reopen replay', async () => {
    const sql = stubPsql()
    await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign())
    const insert = sql.find(({ statement }) => /INSERT INTO "Photos"/i.test(statement)).statement
    const nonceCte = /nonce_recorded AS \(([\s\S]*?)\n      \)/.exec(insert)
    expect(nonceCte, 'the nonce CTE must stay identifiable').to.not.equal(null)
    // A recorded nonce must abort the whole statement. Swallowing the conflict would commit a photo that
    // no fresh nonce backs, which is precisely what "one nonce, one photo" forbids.
    expect(nonceCte[1]).to.not.match(/ON CONFLICT/i)
  })

  it('does not call a post-commit failure a refusal', async () => {
    stubPsql()
    const warns = []
    const errors = []
    patch(console, 'warn', (...args) => { warns.push(args) })
    patch(console, 'error', (...args) => { errors.push(args) })
    patch(watchModule, 'default', async () => { throw new Error('watchers write failed') })

    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /watchers write failed/)
    // The row and its nonce are committed at this point; reporting it as a rejection would send whoever
    // reads the logs looking for a forgery instead of looking at the Watchers insert.
    expect(warns.filter((args) => args[0] === 'capture rejected')).to.have.lengthOf(0)
    expect(errors.some((args) => args[0] === 'createPhoto failed after its row was written')).to.equal(true)
  })

  it('still returns the existing photo on a duplicate photoId (idempotent upload)', async () => {
    const conflict = Object.assign(new Error('duplicate key value violates unique constraint "Photos_pkey"'), {
      code: '23505',
      constraint: 'Photos_pkey'
    })
    const sql = stubPsql({ insertError: conflict, existingPhoto: photoRow() })
    const photo = await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign())
    expect(photo.id).to.equal(PHOTO_ID)
    // Served from the row that already exists — no second write, and the recovery read is the one
    // that checks ownership and liveness.
    expect(sql.filter(({ statement }) => /INSERT/i.test(statement))).to.have.lengthOf(1)
  })

  it('refuses a duplicate photoId owned by another device instead of handing over its row', async () => {
    const conflict = Object.assign(new Error('duplicate key value violates unique constraint "Photos_pkey"'), {
      code: '23505',
      constraint: 'Photos_pkey'
    })
    const sql = stubPsql({ insertError: conflict, existingPhoto: photoRow({ uuid: OTHER_DEVICE }) })
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /already used/)
    // The statement that conflicted is the only write attempted — and it rolled back as one unit, so
    // neither a photo row nor a nonce survived.
    expect(sql.filter(({ statement }) => /INSERT/i.test(statement))).to.have.lengthOf(1)
  })

  it('lets a banned device re-fetch its own photo', async () => {
    const sql = stubPsql({ abuseCount: '9', existingPhoto: photoRow() })
    const photo = await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign())
    expect(photo.id).to.equal(PHOTO_ID)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('refuses a banned device another device\'s photo row', async () => {
    const sql = stubPsql({ abuseCount: '9', existingPhoto: photoRow({ uuid: OTHER_DEVICE }) })
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /You are banned/)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('verifies a video record with type "video"', async () => {
    const sql = stubPsql()
    const photo = await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, true, sign({ video: true }))
    expect(photo.id).to.equal(PHOTO_ID)
    expect(isAtomicInsert(sql.filter(({ statement }) => /INSERT/i.test(statement))[0].statement)).to.equal(true)
  })

  it('rejects a video record signed as an image', async () => {
    const sql = stubPsql()
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, true, sign({ video: false })), /signature mismatch/)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('rejects a capture whose photoHash is sized by the caller, and writes nothing', async () => {
    const sql = stubPsql()
    const huge = Buffer.alloc(200 * 1024, 8).toString('base64')
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign({ photoHash: huge })), /Malformed capture record/)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('keeps the accept log line bounded at the largest hash we allow', async () => {
    stubPsql()
    const logs = []
    patch(console, 'log', (...args) => { logs.push(args) })

    const biggest = Buffer.alloc(64, 11).toString('base64')
    const signed = sign({ photoHash: biggest })
    const photo = await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, signed)

    expect(photo.id).to.equal(PHOTO_ID)
    const entry = logs.find((args) => args[0] === 'capture verified')
    const line = JSON.stringify(entry ?? [])
    expect(entry, 'the accept path must log the capture it verified').to.not.equal(undefined)
    expect(entry[1].photoHash).to.have.lengthOf(16)
    expect(line).to.not.include(biggest)
    // Criterion 7: no log line may carry the trust anchor or its signature.
    expect(line).to.not.include(SECRET_B64)
    expect(line).to.not.include(signed.hmac)
    expect(line.length).to.be.below(400)
  })

  it('refuses a replay whose photo row was soft-deleted instead of calling it a fresh success', async () => {
    const sql = stubPsql({ nonceSeen: true, existingPhoto: photoRow({ active: false }) })
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /already used/)
    expect(wroteAnything(sql)).to.equal(false)
    const read = sql.find(({ statement }) => /FROM "Photos"/i.test(statement))
    expect(read.statement, 'the replay read must exclude soft-deleted rows').to.match(/"active"\s*=\s*true/i)
  })

  it('anchors the lookup on a case-folded device id', async () => {
    const sql = stubPsql()
    await createPhoto(PHOTO_ID, DEVICE_UUID.toUpperCase(), 34.05, -118.25, false, sign())
    const lookup = sql.find(({ statement }) => /FROM "DeviceSecrets"/i.test(statement))
    expect(lookup.params[0], 'casing drift must not orphan a registered anchor').to.equal(DEVICE_UUID)
    // Photos.uuid is the idempotency key and keeps whatever the client sent.
    const insert = sql.find(({ statement }) => /INSERT INTO "Photos"/i.test(statement))
    expect(insert.params).to.include(DEVICE_UUID.toUpperCase())
  })

  it('says why it refused, and never in the shape of a secret', async () => {
    const sql = stubPsql({ secret: null })
    const warns = []
    patch(console, 'warn', (...args) => { warns.push(args) })
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /Unregistered device/)

    const entry = warns.find((args) => args[0] === 'capture rejected')
    expect(entry, 'a refusal has to be visible in the logs').to.not.equal(undefined)
    expect(entry[1]).to.deep.include({ photoId: PHOTO_ID, uuid: DEVICE_UUID })
    expect(entry[1].reason).to.match(/Unregistered device/)
    const line = JSON.stringify(entry)
    expect(line).to.not.include(SECRET_B64)
    expect(line).to.not.include(sign().hmac)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('releases pooled backends on a refusal, not only on success', async () => {
    const sql = stubPsql({ secret: null })
    let cleans = 0
    patch(psql, 'clean', async () => { cleans++ })
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign()), /Unregistered device/)
    // clean() is what sheds excess backends under utilization pressure, and refusals are the dominant
    // post-deploy path — skipping it there is how a rollout turns into connection exhaustion.
    expect(cleans).to.be.above(0)
    expect(wroteAnything(sql)).to.equal(false)
  })

  it('verifies the record before any abuse read or billed geocode', async () => {
    let geoCalls = 0
    patch(GeoPlacesClient.prototype, 'send', async function () {
      geoCalls++
      return { ResultItems: [] }
    })
    const sql = stubPsql()
    await expectRejection(
      createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, Object.assign(sign(), { hmac: Buffer.alloc(32, 4).toString('base64') })),
      /signature mismatch/
    )
    expect(sql[0].statement, 'the anchor lookup must be the first thing that runs').to.match(/FROM "DeviceSecrets"/)
    expect(sql.some(({ statement }) => /COUNT\(\*\)/i.test(statement))).to.equal(false)
    expect(geoCalls, 'an unverified caller must not spend money').to.equal(0)
  })

  it('rejects a record whose photoId or file hash does not match this upload', async () => {
    const a = stubPsql()
    await expectRejection(createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign({ photoId: OTHER_PHOTO })), /signature mismatch/)

    // Signed over one file's hash, uploaded as another: the hash is forensic metadata inside the
    // signature, so swapping it invalidates the record even though nothing re-hashes the bytes.
    const b = stubPsql()
    await expectRejection(
      createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, Object.assign(sign(), { photoHash: Buffer.alloc(32, 5).toString('base64') })),
      /signature mismatch/
    )
    expect(wroteAnything(a)).to.equal(false)
    expect(wroteAnything(b)).to.equal(false)
  })

  it('returns the full Photo shape rather than a silently partial row', async () => {
    stubPsql()
    const photo = await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign())
    expect(Object.keys(photo).sort()).to.deep.equal(Object.keys(photoRow()).sort())
  })

  it('never sends the secret or the hmac anywhere but the signature check', async () => {
    const sql = stubPsql()
    await createPhoto(PHOTO_ID, DEVICE_UUID, 34.05, -118.25, false, sign())
    const joined = sql.map(({ statement, params }) => statement + JSON.stringify(params ?? [])).join('\n')
    expect(joined).to.not.include(SECRET_B64)
    expect(joined).to.not.include(OTHER_DEVICE)
  })
})

describe('registerDeviceSecret', () => {
  let restores = []
  const patch = (obj, name, value) => {
    const orig = obj[name]
    obj[name] = value
    restores.push(() => { obj[name] = orig })
  }

  function stubPsql () {
    const sql = []
    patch(psql, 'connect', async () => {})
    patch(psql, 'clean', async () => {})
    patch(psql, 'query', async (statement, params) => {
      sql.push({ statement, params })
      return { rows: [] }
    })
    return sql
  }

  afterEach(() => {
    for (const restore of restores) restore()
    restores = []
  })

  it('upserts the secret by uuid and returns only the uuid', async () => {
    const sql = stubPsql()
    const result = await registerDeviceSecret(DEVICE_UUID, SECRET_B64)

    expect(result).to.deep.equal({ uuid: DEVICE_UUID })
    expect(sql).to.have.lengthOf(1)
    expect(sql[0].statement).to.match(/INSERT INTO "DeviceSecrets"/i)
    expect(sql[0].statement).to.match(/ON CONFLICT \(uuid\) DO UPDATE/i)
    expect(sql[0].params.slice(0, 2)).to.deep.equal([DEVICE_UUID, SECRET_B64])
    expect(sql[0].params[2]).to.be.a('number')
  })

  it('stores the anchor under a case-folded device id', async () => {
    const sql = stubPsql()
    await registerDeviceSecret(DEVICE_UUID.toUpperCase(), SECRET_B64)
    expect(sql).to.have.lengthOf(1)
    expect(sql[0].params[0]).to.equal(DEVICE_UUID)
  })

  it('rejects a malformed uuid or a secret that is not 32 bytes of base64, before touching the DB', async () => {
    const sql = stubPsql()
    await expectRejection(registerDeviceSecret('nope', SECRET_B64), /Wrong UUID format/)
    await expectRejection(registerDeviceSecret(DEVICE_UUID, 'not base64!!'), /Invalid device secret/)
    await expectRejection(registerDeviceSecret(DEVICE_UUID, Buffer.alloc(16, 7).toString('base64')), /Invalid device secret/)
    expect(sql).to.have.lengthOf(0)
  })
})

describe('capture record — capture arg validation', () => {
  const base = { photoId: PHOTO_ID, nonce: NONCE, capturedAt: CAPTURED_AT, photoHash: PHOTO_HASH, video: false }
  const ok = (over) => buildCaptureRecord(Object.assign({}, base, over))

  it('accepts the record the app actually sends', () => {
    expect(ok({})).to.deep.include({ nonce: NONCE, capturedAt: CAPTURED_AT, type: 'image' })
    expect(ok({ video: true }).type).to.equal('video')
  })

  it('refuses a capturedAt that is not an integer epoch ms inside the plausible window', () => {
    for (const bad of [undefined, null, '1733000000000', 1733000000.5, NaN, -1, 4102444800001]) {
      expect(ok({ capturedAt: bad }), `accepted capturedAt ${String(bad)}`).to.equal(null)
    }
  })

  it('refuses a nonce that is not plausibly a nonce', () => {
    for (const bad of [undefined, null, 42, '', 'short', 'has space', 'not*base64url', 'x'.repeat(129)]) {
      expect(ok({ nonce: bad }), `accepted nonce ${String(bad)}`).to.equal(null)
    }
    expect(ok({ nonce: 'a-b_C-9_01234567' })).to.not.equal(null)
  })

  it('refuses a photo hash that is not base64, or is longer than its declared ceiling', () => {
    for (const bad of [undefined, null, 'zzz!!', Buffer.alloc(31, 2).toString('base64'), Buffer.alloc(65, 2).toString('base64')]) {
      expect(ok({ photoHash: bad }), `accepted photoHash ${String(bad)}`).to.equal(null)
    }
    // The ceiling is enforced on the text too, so an over-sized value never reaches the decoder.
    expect(ok({ photoHash: 'A'.repeat(5000) })).to.equal(null)
  })
})

describe('wiring — schema → dispatcher → resolver', () => {
  const fs = require('fs')
  const read = (rel) => fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8')
  const schema = read('graphql/schema.graphql')
  const dispatcher = read('lambda-fns/index.ts')
  const resolvers = read('lib/resources/resolvers.ts')

  /** The argument list a Mutation field declares in the schema. */
  function mutationArgs (field) {
    const found = new RegExp(field + '\\s*\\(([^)]*)\\)').exec(schema)
    expect(found, `${field} must be declared in graphql/schema.graphql`).to.not.equal(null)
    return found[1]
  }

  it('declares the four capture args on createPhoto as required', () => {
    const args = mutationArgs('createPhoto')
    for (const decl of ['captureNonce: String!', 'captureCapturedAt: Float!', 'capturePhotoHash: String!', 'captureHmac: String!']) {
      expect(args, `missing ${decl}`).to.include(decl)
    }
  })

  it('maps every capture arg the schema declares into the controller record', () => {
    const block = /createPhoto:\s*\{[\s\S]*?\n {2}\},/.exec(dispatcher)
    expect(block, 'createPhoto must stay registered in the dispatcher').to.not.equal(null)
    for (const pair of ['nonce: args.captureNonce', 'capturedAt: args.captureCapturedAt', 'photoHash: args.capturePhotoHash', 'hmac: args.captureHmac']) {
      expect(block[0], `dispatcher must map ${pair}`).to.include(pair)
    }
  })

  it('registers both new mutations with AppSync', () => {
    for (const field of ['createPhoto', 'registerDeviceSecret']) {
      expect(resolvers, `${field} missing from lib/resources/resolvers.ts`)
        .to.match(new RegExp(`typeName:\\s*'Mutation',\\s*fieldName:\\s*'${field}'`))
    }
  })

  it('declares registerDeviceSecret with the args the app sends and a uuid-only payload', () => {
    const args = mutationArgs('registerDeviceSecret')
    expect(args).to.include('uuid: String!')
    expect(args).to.include('secret: String!')
    const returns = /registerDeviceSecret\s*\([^)]*\)\s*:\s*(\w+)/.exec(schema)
    expect(returns[1]).to.equal('DeviceRegistration')
    expect(schema).to.match(/type DeviceRegistration\s*\{[^}]*uuid:\s*String!/)
    expect(schema).to.not.match(/type DeviceRegistration\s*\{[^}]*secret/)
  })
})
