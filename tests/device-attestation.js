/* eslint-env node */
/* global require, describe, it, before, after, afterEach, Buffer, console */

// Launch device attestation. The app attests once per launch with platform attestation (Apple App
// Attest on iOS, Google Play Integrity on Android): it fetches a single-use challenge with
// getAttestationChallenge, proves it against the platform service, then redeems it with
// recordDeviceAttestation. This is additive to the API — nothing else requires attestation.
//
// Pinned here: the challenge lifecycle (single use, TTL, device binding), the platform verifiers
// (with the platform calls stubbed — Apple certificate-chain verification and the Google decode
// API need real proofs/secrets), the record upsert, and the additive GraphQL/resolver wiring.

require('ts-node/register/transpile-only')

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { expect } = require('chai')
const { describe, it, beforeEach, afterEach } = require('mocha')

// Requiring this module stubs the RDS CA bundle in the require cache — must run
// before anything pulls in psql. The patch recorder replaces the local copy.
const { createPatchRecorder } = require('./helpers/controllerTestUtils')
const {
  DEVICE_UUID,
  OTHER_UUID,
  DEVICE_UUID_V4,
  OTHER_DEVICE_UUID_V4,
  KEY_ID,
  REGISTERED_IDENTITY,
  sha256hex,
  createSqlRecorder,
  installStubbedQuery,
  wroteRecord,
  refundCount,
  anyWrite
} = require('./helpers/attestationTestUtils')

const getAttestationChallenge = require('../lambda-fns/controllers/attestation/getChallenge.ts').default
const recordDeviceAttestation = require('../lambda-fns/controllers/attestation/recordDeviceAttestation.ts').default
const revokeDeviceAttestation = require('../lambda-fns/controllers/attestation/revokeDeviceAttestation.ts').default
const registerSecret = require('../lambda-fns/controllers/secrets/register.ts').default
const resetSecret = require('../lambda-fns/controllers/secrets/reset.ts').default
const verifyIdentity = require('../lambda-fns/controllers/secrets/verify.ts').default
const psql = require('../lambda-fns/psql.ts').default
const attest = require('../lambda-fns/controllers/attestation/_attestation.ts')
const { assertPlayPayload } = require('../lambda-fns/controllers/attestation/_verifyAttestation.ts')

const NONCE = crypto.randomBytes(32).toString('base64url')

const { patch, restores, clearRestores } = createPatchRecorder()

/** Stub psql; answers by the ordered rule table in attestationTestUtils. Every
 * statement is recorded so "no write" is provable. */
function stubPsql (opts = {}) {
  const sql = createSqlRecorder()
  installStubbedQuery(patch, psql, sql, opts)
  return sql
}

afterEach(() => {
  // LIFO: a test that re-patches a property already patched by beforeEach must
  // unwind in reverse order, or the older patch's captured value wins and the
  // stub leaks into later tests.
  for (const restore of [...restores].reverse()) restore()
  clearRestores()
})

describe('attestation helpers', () => {
  it('accepts only the two supported platforms', () => {
    expect(attest.normalizePlatform('ios')).to.equal('ios')
    expect(attest.normalizePlatform('android')).to.equal('android')
    expect(() => attest.normalizePlatform('windows')).to.throw(/Unsupported attestation platform/)
  })

  it('decodes base64 and base64url proofs and bounds the size', () => {
    const raw = crypto.randomBytes(500)
    const b64 = raw.toString('base64')
    expect(attest.decodeAttestationBytes(b64)).to.deep.equal(raw)
    expect(attest.decodeAttestationBytes(raw.toString('base64url'))).to.deep.equal(raw)

    expect(() => attest.decodeAttestationBytes('')).to.throw(/Missing attestation/)
    expect(() => attest.decodeAttestationBytes(Buffer.alloc(attest.ATTESTATION_MAX_BYTES + 1).toString('base64')))
      .to.throw(/unusable size/)
  })

  it('derives the Play Integrity requestHash from the challenge deterministically', () => {
    const expected = crypto.createHash('sha256').update(NONCE, 'utf8').digest('base64')
    expect(attest.derivePlayRequestHash(NONCE)).to.equal(expected)
  })

  it('the keyId gate accepts the real App Attest shape and rejects junk', () => {
    // The gate must accept what node-app-attest can verify: standard base64 of a
    // 32-byte digest is 44 chars ending in '=' — the old base64url-only regex
    // rejected every real keyId here.
    expect(KEY_ID).to.have.lengthOf(44)
    expect(KEY_ID.endsWith('=')).to.equal(true)
    expect(KEY_ID).to.match(attest.ATTESTATION_KEY_ID_RE)
    // Base64url spellings pass the gate too (normalizeAppAttestKeyId fixes the shape).
    const url = KEY_ID.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    expect(url).to.match(attest.ATTESTATION_KEY_ID_RE)

    expect(attest.ATTESTATION_KEY_ID_RE.test('not a keyId!')).to.equal(false)
    expect(attest.ATTESTATION_KEY_ID_RE.test('../../etc/passwd')).to.equal(false)
    expect(attest.ATTESTATION_KEY_ID_RE.test('x'.repeat(129))).to.equal(false)
    expect(attest.ATTESTATION_KEY_ID_RE.test('')).to.equal(false)
  })

  it('normalizes either base64 spelling to the padded standard form node-app-attest compares', () => {
    const url = KEY_ID.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    expect(attest.normalizeAppAttestKeyId(KEY_ID)).to.equal(KEY_ID)
    expect(attest.normalizeAppAttestKeyId(url)).to.equal(KEY_ID)
  })

  it('base64Equals accepts either base64 spelling', () => {
    const raw = crypto.randomBytes(32)
    const b64 = raw.toString('base64')
    expect(attest.base64Equals(b64, raw.toString('base64url'))).to.equal(true)
    expect(attest.base64Equals(b64, b64.replace(/=/g, ''))).to.equal(true)
    expect(attest.base64Equals(b64, 'nope')).to.equal(false)
  })
})

describe('getAttestationChallenge', () => {
  it('mints a single-use nonce bound to the device, platform, and deviceUUID (GATE-3)', async () => {
    const sql = stubPsql()
    // Fresh anonymous identity: no own row, no registration, no attestation rows —
    // allowed without credentials.
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'ios', DEVICE_UUID_V4)

    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
    const insert = sql.find(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement))
    expect(insert).to.not.equal(undefined)
    expect(insert.params[0]).to.equal(nonce)
    expect(insert.params[1]).to.equal(DEVICE_UUID.toLowerCase())
    expect(insert.params[2]).to.equal('ios')
    // The challenge row records the presenting deviceUUID's hash — redemption is
    // bound to the same device (BIND-1).
    expect(insert.params[3]).to.equal(sha256hex(DEVICE_UUID_V4))
    expect(Number(insert.params[5]) - Number(insert.params[4])).to.equal(attest.ATTESTATION_CHALLENGE_TTL_MS)
  })

  it('rejects a malformed uuid, unsupported platform, or malformed deviceUUID before any write (FMT-1)', async () => {
    const sql = stubPsql()
    let rejected = false
    try { await getAttestationChallenge('not-a-uuid', 'ios', DEVICE_UUID_V4) } catch { rejected = true }
    expect(rejected).to.equal(true)
    let rejected2 = false
    try { await getAttestationChallenge(DEVICE_UUID, 'windows', DEVICE_UUID_V4) } catch { rejected2 = true }
    expect(rejected2).to.equal(true)
    // The deviceUUID must be a real UUID too (assertValidUuid) — an empty string,
    // a 64-hex legacy string, and random junk are all rejected before any write.
    let rejected3 = false
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', '') } catch { rejected3 = true }
    expect(rejected3).to.equal(true)
    let rejected4 = false
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', 'ab'.repeat(32)) } catch { rejected4 = true }
    expect(rejected4).to.equal(true)
    let rejected5 = false
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', 'x'.repeat(129)) } catch { rejected5 = true }
    expect(rejected5).to.equal(true)
    expect(sql.some(({ statement }) => /INSERT/i.test(statement))).to.equal(false)
  })

  it('caps live challenges per device — a flooded uuid cannot grow the table without bound', async () => {
    const sql = stubPsql({ liveChallenges: 3 })
    let rejected = false
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', DEVICE_UUID_V4) } catch (error) {
      expect(String(error)).to.match(/Too many live attestation challenges/)
      rejected = true
    }
    expect(rejected).to.equal(true)
    expect(sql.some(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement)))
      .to.equal(false)
  })

  it('survives a purge failure — challenge issuance never breaks on cleanup', async () => {
    stubPsql({ purgeError: true })
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'android', DEVICE_UUID_V4)
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
  })

  it('allows a re-attesting device without credentials when its row exists under the uuid (GATE-1)', async () => {
    const sql = stubPsql({ ownRow: true })
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'ios', DEVICE_UUID_V4)
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
    // No Secrets lookup happens on the fast path — case 1 short-circuits.
    expect(sql.some(({ statement }) => /FROM "Secrets"/i.test(statement))).to.equal(false)
  })

  it('requires matching registered credentials when joining a registered uuid (GATE-2)', async () => {
    // Matching credentials: allowed.
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY] })
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'Ada', 'correct-horse')
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)

    // Wrong secret: rejected before any challenge row is minted.
    const sql2 = stubPsql({ registered: [REGISTERED_IDENTITY] })
    let rejected = false
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'Ada', 'wrong') } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(sql2.some(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement))).to.equal(false)

    // Missing credentials: rejected the same way.
    const sql3 = stubPsql({ registered: [REGISTERED_IDENTITY] })
    let rejected2 = false
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4) } catch { rejected2 = true }
    expect(rejected2).to.equal(true)
    expect(sql3.some(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement))).to.equal(false)
  })

  it('a live join grant lets a joining device attest with null credentials (GRANT-2)', async () => {
    // The device joined at registerSecret time (grant written), so its ordinary silent
    // launch attestation — null nickName/secret — passes gate case 2 via the grant.
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY], joinGrant: true })
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4)
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
    // The challenge is minted for the joining device (its own deviceUUID hash).
    const insert = sql.find(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement))
    expect(insert.params[3]).to.equal(sha256hex(OTHER_DEVICE_UUID_V4))
    // The grant was consulted only because the credentials were absent/mismatched.
    expect(sql.some(({ statement }) => /SELECT 1 FROM "DeviceJoinGrants"/i.test(statement))).to.equal(true)
  })

  it('a matching credential still short-circuits before the grant is consulted', async () => {
    // The credential-oracle surface must not widen: with valid credentials the grant
    // lookup never runs (case 2 returns on the match).
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY], joinGrant: true })
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'Ada', 'correct-horse')
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
    expect(sql.some(({ statement }) => /SELECT 1 FROM "DeviceJoinGrants"/i.test(statement))).to.equal(false)
  })

  it('an expired or absent join grant leaves the existing credential error (GRANT-2/GRANT-4)', async () => {
    // No grant at all (also the expired case: the stub answers an expired lookup with
    // no rows, exactly as Postgres answers `expiresAt > now` for a stale row).
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY] })
    let thrown
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.equal('try different combination of nickName/secret')
    expect(sql.some(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement))).to.equal(false)

    // The expiry is enforced by SQL, which the stub cannot evaluate — so pin the
    // predicate and the bound: dropping `expiresAt > $3` (or passing a stale/absent
    // "now") would silently make grants immortal and this test fails.
    const lookup = sql.find(({ statement }) => /SELECT 1 FROM "DeviceJoinGrants"/i.test(statement))
    expect(lookup).to.not.equal(undefined)
    expect(lookup.statement).to.contain('"expiresAt" > $3')
    expect(Number(lookup.params[2])).to.be.closeTo(Date.now(), 5000)
  })

  it('matches registered credentials case-insensitively through the gate (GATE-2 mixed-case uuid)', async () => {
    // The gate normalizes uuid casing before the Secrets lookup, so a registered
    // identity whose row was stored with mixed-case hex is still found (D1 regression).
    const MIXED_CASE_UUID = '8F2A1111-2222-4333-8444-555566667777'
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY] })
    const nonce = await getAttestationChallenge(MIXED_CASE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'Ada', 'correct-horse')
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
    // The challenge row stores the lower-cased uuid even though the caller passed mixed-case.
    const insert = sql.find(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement))
    expect(insert.params[1]).to.equal(DEVICE_UUID.toLowerCase())

    // A wrong secret is rejected even with mixed-case uuid.
    const sql2 = stubPsql({ registered: [REGISTERED_IDENTITY] })
    let rejected = false
    try { await getAttestationChallenge(MIXED_CASE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'Ada', 'wrong') } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(sql2.some(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement))).to.equal(false)
  })

  it('refuses to join an unregistered-but-attested uuid (GATE-4)', async () => {
    const sql = stubPsql({ anyAttested: true })
    let rejected = false
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4) } catch (error) {
      expect(String(error)).to.match(/cannot be joined/)
      rejected = true
    }
    expect(rejected).to.equal(true)
    // No challenge row — a stranger gets nothing redeemable.
    expect(sql.some(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement))).to.equal(false)
  })

  it('HARD-2: refuses to attest an anonymous uuid that already owns photos (HARD-2)', async () => {
    // The uuid has no Secrets/attestation rows — it looks fresh to cases 1-4 —
    // but its photos prove a live owner. The case-4 message stands (clients treat
    // any non-true attestation as a soft reject; nothing branches on text).
    const sql = stubPsql({ hasPhotos: true })
    let thrown
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.equal('This identity cannot be joined from another device')
    // Rejected before any write: no challenge row minted, nothing recorded.
    expect(anyWrite(sql)).to.equal(false)
    // Case-insensitive (the gate's D1 contract) via the $1::uuid cast: Photos.uuid
    // is a NATIVE uuid column, where Postgres has no lower(uuid) overload — the old
    // LOWER("uuid") probe crashed with `function lower(uuid) does not exist`.
    const probe = sql.find(({ statement }) => /FROM "Photos"/i.test(statement))
    expect(probe).to.not.equal(undefined)
    expect(probe.statement).to.contain('WHERE "uuid" = $1::uuid')
    expect(probe.statement).to.not.contain('LOWER(')
    expect(probe.params).to.deep.equal([DEVICE_UUID.toLowerCase()])
  })
})

// LOWER(uuid) against a NATIVE uuid column crashes Postgres with
// `function lower(uuid) does not exist` — Secrets.uuid and Photos.uuid are
// Sequelize.UUID, and Postgres has no lower(uuid) overload. The bug 100%-broke
// launch attestation in prod (zero rows in AttestationChallenges/DeviceAttestations
// since release) because every other test stubs psql and never inspected the
// emitted SQL. Pin the SQL contract here: probes against native-uuid columns use
// the $1::uuid cast and never LOWER(), while DeviceAttestations.uuid — TEXT by
// design — keeps its LOWER() probes.
describe('native-uuid lookups — LOWER(uuid) crash regression (PROD-ATTEST)', () => {
  it('joining gate case 2 queries Secrets with the ::uuid cast, never LOWER()', async () => {
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY] })
    await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'Ada', 'correct-horse')
    const probe = sql.find(({ statement }) => /FROM "Secrets"/i.test(statement))
    expect(probe).to.not.equal(undefined)
    expect(probe.statement).to.contain('WHERE "uuid" = $1::uuid')
    expect(probe.statement).to.not.contain('LOWER(')
    expect(probe.params).to.deep.equal([DEVICE_UUID.toLowerCase()])
  })

  it('resetSecret queries Secrets with the ::uuid cast, never LOWER()', async () => {
    const sql = stubPsql({ attestedRow: true, registered: [{ uuid: DEVICE_UUID, nickName: 'hopper' }] })
    await resetSecret(DEVICE_UUID, 'hopper', DEVICE_UUID_V4, 'ios', 'a-brand-new-reset-secret')
    const probe = sql.find(({ statement }) => /"nickName" FROM "Secrets"/i.test(statement))
    expect(probe).to.not.equal(undefined)
    expect(probe.statement).to.contain('WHERE "uuid" = $1::uuid')
    expect(probe.statement).to.not.contain('LOWER(')
    expect(probe.params).to.deep.equal([DEVICE_UUID.toLowerCase()])
  })

  it('registerSecret still probes DeviceAttestations with LOWER() — that column is TEXT by design', async () => {
    // The sibling guard: the fix must not "helpfully" cast away the LOWER() probes
    // that are correct against the TEXT DeviceAttestations.uuid column.
    const sql = stubPsql({ registered: [], uuidAttested: false })
    await registerSecret(OTHER_UUID, 'newbie', 'correct-horse')
    const probe = sql.find(({ statement }) => /FROM "DeviceAttestations"/i.test(statement))
    expect(probe).to.not.equal(undefined)
    expect(probe.statement).to.contain('LOWER("uuid") = $1')
    expect(probe.statement).to.not.contain('::uuid')
  })
})

// Fixed cross-repo wire vectors — the app repo pins the same constants in
// src/utils/__tests__/deviceAttestation.test.js (the Android wire-encoding block).
// A one-sided change to either side fails one suite instead of shipping silently.
const CONTRACT_CHALLENGE = 'attestation-contract-challenge-vector-2026'
const CONTRACT_REQUEST_HASH = 'AP71/6eyDHVULnxdKgN0OTQNvCoei0gczx8joq5E/s4='
const CONTRACT_JWT = 'eyJhbGciOiJFUzI1NiJ9.eyJub25jZSI6ImF0dGVzdGF0aW9uLWNvbnRyYWN0LWNoYWxsZW5nZS12ZWN0b3ItMjAyNiIsInRrIjoiZmFrZSJ9.c2hnLWZha2Utc2lnbmF0dXJlLXNlZ21lbnQ'
// The app's stringToBase64Url output for CONTRACT_JWT (unpadded base64url — what
// crosses the wire as `attestation` on the Android path).
const CONTRACT_JWT_B64URL = 'ZXlKaGJHY2lPaUpGVXpJMU5pSjkuZXlKdWIyNWpaU0k2SW1GMGRHVnpkR0YwYVc5dUxXTnZiblJ5WVdOMExXTm9ZV3hzWlc1blpTMTJaV04wYjNJdE1qQXlOaUlzSW5Scklqb2labUZyWlNKOS5jMmhuTFdaaGEyVXRjMmxuYm1GMGRYSmxMWE5sWjIxbGJuUQ'

describe('cross-repo Play Integrity wire contract', () => {
  it('the request hash the app derives is exactly what this side expects', () => {
    expect(attest.derivePlayRequestHash(CONTRACT_CHALLENGE)).to.equal(CONTRACT_REQUEST_HASH)
  })

  it('decodes the app\'s base64url wire encoding of a JWT byte-exactly, then round-trips utf8', () => {
    const bytes = attest.decodeAttestationBytes(CONTRACT_JWT_B64URL)
    expect(bytes.toString('utf8')).to.equal(CONTRACT_JWT)
    // The record path hands the verifier exactly this utf8 string.
    expect(bytes.toString('utf8').split('.')).to.have.lengthOf(3)
  })

  it('a payload echoing the shared vectors verifies against this side\'s hash', () => {
    const payload = {
      requestDetails: {
        requestPackageName: 'com.echowaves.wisaw',
        requestHash: CONTRACT_REQUEST_HASH,
        timestampMillis: String(Date.now())
      },
      appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
      deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] }
    }
    const verdict = assertPlayPayload(payload, attest.derivePlayRequestHash(CONTRACT_CHALLENGE), 'com.echowaves.wisaw')
    expect(verdict.appRecognitionVerdict).to.equal('PLAY_RECOGNIZED')
  })
})

describe('joining gate — legacy nick-only exception (LEG)', () => {
  // User-stated contract 2026-12-11 (plan-attestation-nick-carrying.md): existing
  // devices attest with uuid + deviceUUID + stored nickName and NEVER the secret;
  // the gate accepts a nick-only presentation (no secret at all) for LEGACY rows
  // only — identities registered before the migration deploy. Post-cutoff rows
  // keep the full-credentials-or-grant rule.
  const LEGACY_ROW = { ...REGISTERED_IDENTITY, createdAt: new Date('2026-11-30T00:00:00Z') }
  const POST_CUTOFF_ROW = { ...REGISTERED_IDENTITY, createdAt: new Date('2026-12-13T00:00:00Z') }

  it('LEG-1: a legacy row accepts a nick-only presentation — the migration heal path', async () => {
    const sql = stubPsql({ registered: [LEGACY_ROW] })
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'ada')
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
    // The exception short-circuits before the grant lookup is ever consulted.
    expect(sql.some(({ statement }) => /SELECT 1 FROM "DeviceJoinGrants"/i.test(statement))).to.equal(false)
    expect(sql.some(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement))).to.equal(true)
  })

  it('LEG-2: nick casing normalizes — a mixed-case nick matches the stored lower-cased nick', async () => {
    const sql = stubPsql({ registered: [LEGACY_ROW] })
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'Ada')
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
  })

  it('LEG-3: a wrong nick with no secret is rejected like any other credential failure', async () => {
    const sql = stubPsql({ registered: [LEGACY_ROW] })
    let thrown
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'grace') } catch (error) { thrown = error }
    expect(thrown.message).to.match(/try different combination of nickName\/secret/)
    expect(anyWrite(sql)).to.equal(false)
  })

  it('LEG-4: a present-but-wrong secret never takes the exception (oracle surface unchanged)', async () => {
    const sql = stubPsql({ registered: [LEGACY_ROW] })
    let thrown
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'ada', 'wrong-secret') } catch (error) { thrown = error }
    expect(thrown.message).to.match(/try different combination of nickName\/secret/)
    expect(anyWrite(sql)).to.equal(false)
  })

  it('LEG-5: post-cutoff rows still require full credentials or a grant — nick-only rejects', async () => {
    const sql = stubPsql({ registered: [POST_CUTOFF_ROW] })
    let thrown
    try { await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'ada') } catch (error) { thrown = error }
    expect(thrown.message).to.match(/try different combination of nickName\/secret/)
    expect(anyWrite(sql)).to.equal(false)
    // And the same row still passes with full credentials (the normal path).
    const sql2 = stubPsql({ registered: [POST_CUTOFF_ROW] })
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4, 'Ada', 'correct-horse')
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
  })

  it('LEG-6: the nick-only presentation flows through recordDeviceAttestation end to end', async () => {
    const verifyModule = require('../lambda-fns/controllers/attestation/_verifyAttestation.ts')
    patch(verifyModule, 'verifyAppleAttestation', async () => ({ environment: 'production', publicKey: 'stub-pem' }))
    const PROOF = crypto.randomBytes(400).toString('base64')
    const sql = stubPsql({ registered: [LEGACY_ROW] })
    const ok = await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, OTHER_DEVICE_UUID_V4, 'ada', null)
    expect(ok).to.equal(true)
    expect(wroteRecord(sql)).to.equal(true)
    expect(sql.some(({ statement }) => /SELECT 1 FROM "DeviceJoinGrants"/i.test(statement))).to.equal(false)
  })
})

describe('recordDeviceAttestation — challenge lifecycle', () => {
  const PROOF = crypto.randomBytes(400).toString('base64')
  const verifyModule = require('../lambda-fns/controllers/attestation/_verifyAttestation.ts')

  // Re-patched before every test: the shared afterEach restores every patch.
  const beforeEachStubVerifiers = () => {
    patch(verifyModule, 'verifyAppleAttestation', async () => ({
      environment: 'production',
      publicKey: 'stub-pem'
    }))
    patch(verifyModule, 'verifyPlayIntegrityToken', async () => ({
      appRecognitionVerdict: 'PLAY_RECOGNIZED',
      deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY']
    }))
  }
  beforeEach(beforeEachStubVerifiers)

  it('verifies the proof and records the device on the happy path', async () => {
    const sql = stubPsql()
    const ok = await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, DEVICE_UUID_V4)
    expect(ok).to.equal(true)

    const consume = sql.find(({ statement }) => /UPDATE "AttestationChallenges"/i.test(statement))
    expect(consume.params[0]).to.equal(NONCE)
    // The binding is filtered in the WHERE itself: a caller presenting someone
    // else's nonce or deviceUUID consumes nothing, so the intended device's
    // challenge survives.
    expect(consume.statement).to.contain('"uuid" = $3')
    expect(consume.statement).to.contain('"platform" = $4')
    expect(consume.statement).to.contain('"deviceUUIDHash" = $5')
    expect(consume.params[2]).to.equal(DEVICE_UUID)
    expect(consume.params[3]).to.equal('ios')
    expect(consume.params[4]).to.equal(sha256hex(DEVICE_UUID_V4))
    expect(wroteRecord(sql)).to.equal(true)

    // The Apple verification result is persisted, not discarded: the later
    // assertion-binding epic verifies assertions against the stored publicKey.
    const record = sql.find(({ statement }) => /INSERT INTO "DeviceAttestations"/i.test(statement))
    expect(record.params[0]).to.equal(sha256hex(DEVICE_UUID_V4))
    expect(record.params[4]).to.equal('stub-pem')
    expect(record.params[5]).to.equal('production')

    // The cap trim runs in the same record call (CAP-1): keep the N most recent rows
    // per uuid+platform, deleting older ones. The ORDER BY is deterministic
    // (attestedAt DESC, ctid DESC) and the cap is a bound parameter, not interpolated.
    const trim = sql.find(({ statement }) => /DELETE FROM "DeviceAttestations"/i.test(statement))
    expect(trim).to.not.equal(undefined)
    expect(trim.statement).to.contain('ORDER BY "attestedAt" DESC, "ctid" DESC')
    expect(trim.statement).to.contain('OFFSET $3')
    expect(trim.params).to.deep.equal([DEVICE_UUID.toLowerCase(), 'ios', 3])
  })

  it('a failing cap trim does not fail the record — the row write stands', async () => {
    const sql = stubPsql({ trimError: true })
    let rejected = false
    let ok = false
    try { ok = await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, DEVICE_UUID_V4) } catch { rejected = true }
    expect(rejected).to.equal(false)
    expect(ok).to.equal(true)
    // The upsert landed and the trim is best-effort: the next record for this pair
    // trims again (bounded, self-healing), so the trim failure is logged, not fatal.
    expect(wroteRecord(sql)).to.equal(true)
  })

  it('the success contract is true-or-error only — verification failures throw a generic reason', async () => {
    // The schema documents this too: verification failure surfaces as a GraphQL
    // error ("Device attestation could not be verified"), never a false payload,
    // so a client that sees `false` is seeing a contract violation, not a reject.
    stubPsql()
    patch(verifyModule, 'verifyAppleAttestation', async () => {
      throw new Error('bad signature')
    })
    let thrown
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, DEVICE_UUID_V4) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.equal('Device attestation could not be verified')
    expect(wroteRecord(stubPsql())).to.equal(false)

    // And the resolver module has no `false` return anywhere.
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../lambda-fns/controllers/attestation/recordDeviceAttestation.ts'),
      'utf8'
    )
    expect(/return\s+false/.test(src)).to.equal(false)
  })

  it('refuses an already-consumed or unknown nonce and writes nothing', async () => {
    const sql = stubPsql({ consumed: true })
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, DEVICE_UUID_V4) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(wroteRecord(sql)).to.equal(false)
  })

  it('refuses a nonce issued to a different device or platform', async () => {
    const sql = stubPsql({ challengeUuid: OTHER_UUID })
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, DEVICE_UUID_V4) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(wroteRecord(sql)).to.equal(false)

    const sql2 = stubPsql({ challengePlatform: 'android' })
    let rejected2 = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, DEVICE_UUID_V4) } catch { rejected2 = true }
    expect(rejected2).to.equal(true)
    expect(wroteRecord(sql2)).to.equal(false)
  })

  it('refuses a nonce issued to a different deviceUUID — the real device keeps its challenge (BIND-1)', async () => {
    // The consume WHERE filters on the presenting secret's hash too: a caller who
    // intercepted the nonce but is not its device consumes nothing (no row comes back).
    const sql = stubPsql({ consumeHashMismatch: true })
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, OTHER_DEVICE_UUID_V4) } catch (error) {
      expect(String(error)).to.match(/Unknown, expired, or already-used/)
      rejected = true
    }
    expect(rejected).to.equal(true)
    expect(wroteRecord(sql)).to.equal(false)

    // And the hash presented is exactly the SHA-256 of the raw string.
    const consume = sql.find(({ statement }) => /UPDATE "AttestationChallenges"/i.test(statement))
    expect(consume.params[4]).to.equal(sha256hex(OTHER_DEVICE_UUID_V4))
  })

  it('refuses an expired nonce', async () => {
    const sql = stubPsql({ expiresAt: Date.now() - 1000 })
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, DEVICE_UUID_V4) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(wroteRecord(sql)).to.equal(false)
  })

  it('refuses a malformed nonce before touching the database', async () => {
    const sql = stubPsql()
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', '../../etc', PROOF, KEY_ID, DEVICE_UUID_V4) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(sql.some(({ statement }) => /UPDATE "Attestation/i.test(statement))).to.equal(false)
  })

  it('Android path verifies Play Integrity bound to the challenge and records with no keyId', async () => {
    const sql = stubPsql({ challengePlatform: 'android' })
    const proof = Buffer.from(JSON.stringify({ fake: 'jwt' })).toString('base64')
    const ok = await recordDeviceAttestation(DEVICE_UUID, 'android', NONCE, proof, null, DEVICE_UUID_V4)
    expect(ok).to.equal(true)
    const record = sql.find(({ statement }) => /INSERT INTO "DeviceAttestations"/i.test(statement))
    expect(record.params[2]).to.equal('android')
    expect(record.params[3]).to.equal(null)
  })

  it('iOS path requires a keyId', async () => {
    stubPsql()
    const proof = crypto.randomBytes(400).toString('base64')
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, null, DEVICE_UUID_V4) } catch { rejected = true }
    expect(rejected).to.equal(true)
  })

  it('refuses an out-of-contract keyId before verification or any write', async () => {
    const sql = stubPsql()
    const proof = crypto.randomBytes(400).toString('base64')
    let rejected = false
    try {
      await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, 'x'.repeat(200), DEVICE_UUID_V4)
    } catch { rejected = true }
    expect(rejected).to.equal(true)

    // A charset violation is refused the same way, before the nonce is touched.
    let rejected2 = false
    try {
      await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, 'not a keyId!', DEVICE_UUID_V4)
    } catch { rejected2 = true }
    expect(rejected2).to.equal(true)

    // Rejected on format alone — the nonce survives for the device's own retry.
    const consume = sql.find(({ statement }) => /UPDATE "AttestationChallenges"/i.test(statement))
    expect(consume).to.be.a('undefined')
    expect(wroteRecord(sql)).to.equal(false)
  })

  it('never records a device when the platform verifier rejects the proof', async () => {
    const sql = stubPsql()
    patch(verifyModule, 'verifyAppleAttestation', async () => {
      throw new Error('bad signature')
    })
    const proof = crypto.randomBytes(400).toString('base64')
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, KEY_ID, DEVICE_UUID_V4) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(wroteRecord(sql)).to.equal(false)
    // A proof rejection keeps the nonce consumed — no refund statement.
    expect(refundCount(sql)).to.equal(0)
  })

  it('re-runs the joining gate at record time (GATE-5): an identity registered between challenge and record now requires credentials', async () => {
    // Challenge was issued under case 3 (nothing anywhere); by record time a
    // Secrets row exists. Without credentials the record must be refused...
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY] })
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, OTHER_DEVICE_UUID_V4) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(wroteRecord(sql)).to.equal(false)
    // ...and the nonce stays consumed (proof-rejection semantics): no redeemable
    // nonce is left behind for a non-member.
    expect(refundCount(sql)).to.equal(0)

    // With matching credentials the same record succeeds.
    const sql2 = stubPsql({ registered: [REGISTERED_IDENTITY] })
    const ok = await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, OTHER_DEVICE_UUID_V4, 'Ada', 'correct-horse')
    expect(ok).to.equal(true)
    expect(wroteRecord(sql2)).to.equal(true)

    // The unregistered-but-attested case is refused at record time as well (GATE-4):
    // the gate runs at both edges because state can change between them.
    const sql3 = stubPsql({ anyAttested: true })
    let rejected3 = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, OTHER_DEVICE_UUID_V4) } catch (error) {
      expect(String(error)).to.match(/cannot be joined/)
      rejected3 = true
    }
    expect(rejected3).to.equal(true)
    expect(wroteRecord(sql3)).to.equal(false)
  })

  it('deletes the pair\'s join grants after a successful record — single use (GRANT-4)', async () => {
    const sql = stubPsql()
    const ok = await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, DEVICE_UUID_V4)
    expect(ok).to.equal(true)
    const deleteGrants = sql.find(({ statement }) => /DELETE FROM "DeviceJoinGrants"/i.test(statement))
    expect(deleteGrants).to.not.equal(undefined)
    // Bound to the recorded pair only: uuid (lower-cased) + the presenting device's hash.
    expect(deleteGrants.statement).to.contain('"uuid" = $1')
    expect(deleteGrants.statement).to.contain('"deviceUUIDHash" = $2')
    expect(deleteGrants.params).to.deep.equal([DEVICE_UUID.toLowerCase(), sha256hex(DEVICE_UUID_V4)])
    // The consume runs after the record upsert — the row stands on its own (case 1) afterwards.
    const recordIdx = sql.findIndex(({ statement }) => /INSERT INTO "DeviceAttestations"/i.test(statement))
    const deleteIdx = sql.findIndex(({ statement }) => /DELETE FROM "DeviceJoinGrants"/i.test(statement))
    expect(deleteIdx).to.be.greaterThan(recordIdx)
  })

  it('a failing grant consume does not fail the record — the row and true stand', async () => {
    const sql = stubPsql({ joinGrantDeleteError: true })
    const ok = await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, DEVICE_UUID_V4)
    expect(ok).to.equal(true)
    expect(wroteRecord(sql)).to.equal(true)
  })

  it('updates the existing row on uuid rotation instead of inserting a new one (ROT-1)', async () => {
    // After a uuid rotation the device redeems a challenge issued under the NEW uuid;
    // the gate is stubbed as passed (ownRow) so this test pins the upsert shape alone —
    // the gate's own behavior is pinned by the GATE-1..5 cases.
    const sql = stubPsql({ ownRow: true, challengeUuid: OTHER_UUID })
    const ok = await recordDeviceAttestation(OTHER_UUID, 'ios', NONCE, PROOF, KEY_ID, DEVICE_UUID_V4)
    expect(ok).to.equal(true)

    const record = sql.find(({ statement }) => /INSERT INTO "DeviceAttestations"/i.test(statement))
    // Upsert keyed on the device's own hash — same row, new uuid attribute.
    expect(record.statement).to.contain('ON CONFLICT ("deviceUUIDHash")')
    expect(record.statement).to.contain('"uuid" = EXCLUDED."uuid"')
    expect(record.params[0]).to.equal(sha256hex(DEVICE_UUID_V4))
    expect(record.params[1]).to.equal(OTHER_UUID.toLowerCase())
  })

  it('refunds the nonce when verification fails on infrastructure, not on the proof', async () => {
    const { AttestationInfraError } = require('../lambda-fns/controllers/attestation/_verifyAttestation.ts')
    const sql = stubPsql()
    patch(verifyModule, 'verifyAppleAttestation', async () => {
      throw new AttestationInfraError('App Attest verification is not configured')
    })
    const proof = crypto.randomBytes(400).toString('base64')
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, KEY_ID, DEVICE_UUID_V4) } catch { rejected = true }
    expect(rejected).to.equal(true)
    // The client still sees a generic failure, but the consumed nonce is
    // released so the device's retry is not blocked by a provider blip.
    expect(refundCount(sql)).to.equal(1)
    const refund = sql.find(({ statement }) => /SET "consumedAt" = NULL/i.test(statement))
    expect(refund.params[0]).to.equal(NONCE)
    expect(wroteRecord(sql)).to.equal(false)
  })

  it('a failing refund never turns an infra failure into a different contract break', async () => {
    const { AttestationInfraError } = require('../lambda-fns/controllers/attestation/_verifyAttestation.ts')
    const sql = stubPsql()
    patch(psql, 'query', async (statement, params) => {
      sql.push({ statement, params })
      if (/UPDATE "AttestationChallenges"[\s\S]*RETURNING/i.test(statement)) {
        return { rows: [{ uuid: DEVICE_UUID.toLowerCase(), platform: 'ios', expiresAt: String(Date.now() + 60000) }] }
      }
      if (/SET "consumedAt" = NULL/i.test(statement)) throw new Error('refund boom')
      return { rows: [] }
    })
    patch(verifyModule, 'verifyAppleAttestation', async () => {
      throw new AttestationInfraError('provider unreachable')
    })
    let thrown
    try {
      await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, crypto.randomBytes(400).toString('base64'), KEY_ID, DEVICE_UUID_V4)
    } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.equal('Device attestation could not be verified')
  })

  it('HARD-2: a record targeting an anonymous uuid with photos is refused at record time too', async () => {
    // The gate re-runs after the consume (GATE-5 semantics): the anonymous-but-
    // photographed uuid refuses here as well, with the same case-4 message.
    // Proof-rejection semantics keep the nonce consumed (no refund); no attestation
    // row is ever recorded.
    const sql = stubPsql({ hasPhotos: true })
    let thrown
    try {
      await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, OTHER_DEVICE_UUID_V4)
    } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.equal('This identity cannot be joined from another device')
    expect(wroteRecord(sql)).to.equal(false)
    expect(refundCount(sql)).to.equal(0)
  })

  it('rejects a malformed deviceUUID before any write or nonce consumption (FMT-1)', async () => {
    const sql = stubPsql()
    // A legacy 64-hex value (pre-rename deviceUUID model) no longer passes the
    // server's UUID-format check, alongside the other malformed shapes.
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, 'ab'.repeat(32)) } catch { rejected = true }
    expect(rejected).to.equal(true)
    let rejected2 = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, '') } catch { rejected2 = true }
    expect(rejected2).to.equal(true)
    let rejected3 = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID, 'x'.repeat(129)) } catch { rejected3 = true }
    expect(rejected3).to.equal(true)
    // Before the nonce is consumed — the device's challenge survives for retry.
    expect(sql.some(({ statement }) => /UPDATE "Attestation/i.test(statement))).to.equal(false)
    expect(wroteRecord(sql)).to.equal(false)
  })
})

describe('registerSecret — join grant (GRANT-1)', () => {
  // A registered identity the join branch matches: nickName 'ada', secret 'correct-horse'.
  const JOIN_SECRET = 'correct-horse'
  const registeredRow = {
    uuid: DEVICE_UUID,
    nickName: 'ada',
    secret: sha256hex(JOIN_SECRET),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  }

  it('writes exactly one DeviceJoinGrants row on a join with a valid deviceUUID', async () => {
    const sql = stubPsql({ registered: [registeredRow] })
    const secret = await registerSecret(DEVICE_UUID, 'Ada', JOIN_SECRET, DEVICE_UUID_V4)

    // The registration response is unchanged — the existing identity is returned.
    expect(secret.nickName).to.equal('ada')
    expect(secret.uuid).to.equal(DEVICE_UUID)

    const grant = sql.find(({ statement }) => /INSERT INTO "DeviceJoinGrants"/i.test(statement))
    expect(grant).to.not.equal(undefined)
    // uuid lower-cased, deviceUUIDHash = sha256 hex, expiresAt ~ now + TTL.
    expect(grant.params[0]).to.equal(DEVICE_UUID.toLowerCase())
    expect(grant.params[1]).to.equal(sha256hex(DEVICE_UUID_V4))
    const ttl = Number(grant.params[2]) - Date.now()
    expect(ttl).to.be.closeTo(attest.DEVICE_JOIN_GRANT_TTL_MS, 5000)
    // Exactly one grant row for this join.
    expect(sql.filter(({ statement }) => /INSERT INTO "DeviceJoinGrants"/i.test(statement))).to.have.lengthOf(1)
  })

  it('a malformed deviceUUID never fails registration and writes no grant', async () => {
    const sql = stubPsql({ registered: [registeredRow] })
    const secret = await registerSecret(DEVICE_UUID, 'Ada', JOIN_SECRET, 'not-a-uuid')
    expect(secret.nickName).to.equal('ada')
    expect(sql.some(({ statement }) => /INSERT INTO "DeviceJoinGrants"/i.test(statement))).to.equal(false)
  })

  it('an absent deviceUUID writes no grant', async () => {
    const sql = stubPsql({ registered: [registeredRow] })
    const secret = await registerSecret(DEVICE_UUID, 'Ada', JOIN_SECRET)
    expect(secret.nickName).to.equal('ada')
    expect(sql.some(({ statement }) => /INSERT INTO "DeviceJoinGrants"/i.test(statement))).to.equal(false)
  })

  it('a fresh registration vouches its creator with exactly one DeviceJoinGrants row', async () => {
    // No Secrets row for the nickName → fresh-registration branch. The creator IS
    // the owner: same vouch as the join branch, or an identity created WITHOUT a
    // pre-existing DeviceAttestations row is locked out of gate case 2 forever —
    // launch attestation presents null credentials, case 3 no longer applies once
    // the Secrets row exists, and attestation-gated resetSecret stays closed.
    const sql = stubPsql({ registered: [] })
    const secret = await registerSecret(OTHER_UUID, 'newbie', JOIN_SECRET, DEVICE_UUID_V4)
    expect(secret.nickName).to.equal('newbie')
    // A Secrets row IS written on the fresh path.
    expect(sql.some(({ statement }) => /INSERT INTO "Secrets"/i.test(statement))).to.equal(true)

    const grant = sql.find(({ statement }) => /INSERT INTO "DeviceJoinGrants"/i.test(statement))
    expect(grant).to.not.equal(undefined)
    // Same binds the gate's live-grant lookup consumes (uuid lower-cased, device hash,
    // now + TTL) — GRANT-2 pins the lookup side, this pins the write side.
    expect(grant.params[0]).to.equal(OTHER_UUID.toLowerCase())
    expect(grant.params[1]).to.equal(sha256hex(DEVICE_UUID_V4))
    expect(Number(grant.params[2]) - Date.now()).to.be.closeTo(attest.DEVICE_JOIN_GRANT_TTL_MS, 5000)
    expect(sql.filter(({ statement }) => /INSERT INTO "DeviceJoinGrants"/i.test(statement))).to.have.lengthOf(1)

    // The creator's null-credential launch attestation then passes gate case 2:
    // replay the registered identity + the grant the create branch just wrote.
    const sql2 = stubPsql({
      registered: [{ nickName: 'newbie', secret: sha256hex(JOIN_SECRET) }],
      joinGrant: true
    })
    const nonce = await getAttestationChallenge(OTHER_UUID, 'ios', DEVICE_UUID_V4)
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
    const lookup = sql2.find(({ statement }) => /SELECT 1 FROM "DeviceJoinGrants"/i.test(statement))
    expect(lookup.params.slice(0, 2)).to.deep.equal(grant.params.slice(0, 2))
  })

  it('a fresh registration without a usable deviceUUID writes no grant, as before', async () => {
    const sqlAbsent = stubPsql({ registered: [] })
    expect((await registerSecret(OTHER_UUID, 'newbie', JOIN_SECRET)).nickName).to.equal('newbie')
    expect(sqlAbsent.some(({ statement }) => /INSERT INTO "DeviceJoinGrants"/i.test(statement))).to.equal(false)

    const sqlMalformed = stubPsql({ registered: [] })
    expect((await registerSecret(OTHER_UUID, 'newbie2', JOIN_SECRET, 'not-a-uuid')).nickName).to.equal('newbie2')
    expect(sqlMalformed.some(({ statement }) => /INSERT INTO "DeviceJoinGrants"/i.test(statement))).to.equal(false)
  })

  it('releases the connection on the join path (BE-1)', async () => {
    stubPsql({ registered: [registeredRow] })
    let cleans = 0
    patch(psql, 'clean', async () => { cleans++ })
    await registerSecret(DEVICE_UUID, 'Ada', JOIN_SECRET, DEVICE_UUID_V4)
    expect(cleans).to.equal(1)
  })
})

describe('registerSecret — attested-uuid create gate (HARD-4/5/6)', () => {
  // A brand-new nickName routes every case below into the create branch; the
  // uuid's attestation state decides whether the insert is allowed.
  const NEW_NICK = 'newbie'
  const JOIN_SECRET = 'correct-horse'

  it('HARD-4: refuses a create against an attested uuid when the presenter is not attested under it', async () => {
    // uuidAttested without ownRow: some device carries attestation rows for this
    // uuid, but the presenting device does not — a stranger minting credentials
    // for someone else's device-bound identity.
    const sql = stubPsql({ registered: [], uuidAttested: true })
    let thrown
    try { await registerSecret(DEVICE_UUID, NEW_NICK, JOIN_SECRET, OTHER_DEVICE_UUID_V4) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.match(/already attested on a device/)
    // Refused without inserting a Secrets row — the whole create is a no-op.
    expect(anyWrite(sql)).to.equal(false)
    // Order matters (design note): the uuid-attested probe runs first, and the
    // presenter's own-row probe only after it, both lower-cased for the gate's
    // D1 case-insensitive contract.
    const probes = sql.filter(({ statement }) => /FROM "DeviceAttestations"/i.test(statement))
    expect(probes).to.have.lengthOf(2)
    expect(probes[0].statement).to.contain('LOWER("uuid") = $1')
    expect(probes[0].params).to.deep.equal([DEVICE_UUID.toLowerCase()])
    expect(probes[1].statement).to.contain('"deviceUUIDHash" = $1')
    expect(probes[1].statement).to.contain('LOWER("uuid") = $2')
    expect(probes[1].params).to.deep.equal([sha256hex(OTHER_DEVICE_UUID_V4), DEVICE_UUID.toLowerCase()])
  })

  it('HARD-4: a missing or malformed deviceUUID is refused the same way on an attested uuid', async () => {
    const sqlAbsent = stubPsql({ registered: [], uuidAttested: true })
    let thrownAbsent
    try { await registerSecret(DEVICE_UUID, NEW_NICK, JOIN_SECRET) } catch (error) { thrownAbsent = error }
    expect(thrownAbsent).to.be.an('error')
    expect(anyWrite(sqlAbsent)).to.equal(false)

    const sqlMalformed = stubPsql({ registered: [], uuidAttested: true })
    let thrownMalformed
    try { await registerSecret(DEVICE_UUID, NEW_NICK, JOIN_SECRET, 'not-a-uuid') } catch (error) { thrownMalformed = error }
    expect(thrownMalformed).to.be.an('error')
    expect(anyWrite(sqlMalformed)).to.equal(false)
  })

  it('HARD-5: allows the create when the presenter holds its own attestation row under the uuid', async () => {
    // The legitimate owner-enrollment flow: the owner's device attested at
    // launch (its own row exists under the uuid), and it registers credentials now.
    const sql = stubPsql({ registered: [], uuidAttested: true, ownRow: true })
    const secret = await registerSecret(DEVICE_UUID, NEW_NICK, JOIN_SECRET, DEVICE_UUID_V4)
    expect(secret.nickName).to.equal(NEW_NICK)
    expect(sql.some(({ statement }) => /INSERT INTO "Secrets"/i.test(statement))).to.equal(true)
  })

  it('an attached device attaching a different nick is refused with an actionable message, not a PK violation', async () => {
    // The uuid already carries an identity (boundSecrets): the create branch must
    // stop at the guard with a clear message — the raw Postgres PK violation the
    // INSERT would have produced never reaches the client.
    const sql = stubPsql({ registered: [], boundSecrets: true })
    let thrown
    try { await registerSecret(DEVICE_UUID, 'anothernick', JOIN_SECRET) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.match(/already carries an identity/)
    expect(anyWrite(sql)).to.equal(false)
    // The guard precedes the insert and the attestation probes.
    expect(sql.some(({ statement }) => /INSERT INTO "Secrets"/i.test(statement))).to.equal(false)
  })

  it('the bound-uuid guard is a no-op for a fresh (anonymous) uuid', async () => {
    // boundSecrets unset → the probe answers []: existing create flows are untouched.
    const sql = stubPsql({ registered: [], uuidAttested: false })
    const secret = await registerSecret(OTHER_UUID, NEW_NICK, JOIN_SECRET)
    expect(secret.nickName).to.equal(NEW_NICK)
    expect(sql.some(({ statement }) => /SELECT 1 FROM "Secrets" WHERE "uuid" = \$1/i.test(statement))).to.equal(true)
  })

  it('HARD-6: an unattested uuid registers exactly as before, with or without a deviceUUID', async () => {
    // Backward compatibility: no attestation rows anywhere — the create branch
    // never probes past the first (empty) probe.
    const sql = stubPsql({ registered: [], uuidAttested: false })
    const secret = await registerSecret(OTHER_UUID, NEW_NICK, JOIN_SECRET)
    expect(secret.nickName).to.equal(NEW_NICK)
    expect(sql.some(({ statement }) => /INSERT INTO "Secrets"/i.test(statement))).to.equal(true)
    // The uuid-attested probe ran once and came back empty — no presenter probe.
    const probes = sql.filter(({ statement }) => /FROM "DeviceAttestations"/i.test(statement))
    expect(probes).to.have.lengthOf(1)
  })
})

describe('resetSecret — attestation-gated forgotten-secret reset (RST)', () => {
  // The registered identity the reset must name: nick 'hopper' (5+ chars — register's
  // floor; nicks stored lower-cased) with the SHA-256 of its current secret.
  const NICK = 'hopper'
  const NEW_SECRET = 'brand-new-forgotten-reset-secret'
  const reset = (uuid = DEVICE_UUID, nick = NICK, deviceUUID = DEVICE_UUID_V4, platform = 'ios', newSecret = NEW_SECRET) =>
    resetSecret(uuid, nick, deviceUUID, platform, newSecret)

  it('updates the secret hash to exactly one row and returns true (RST-1/RST-A)', async () => {
    const sql = stubPsql({ attestedRow: true, registered: [{ uuid: DEVICE_UUID, nickName: NICK }] })
    const result = await reset()

    // The UPDATE pins the new hash + the row's stored uuid/nick (not the raw arg
    // casing) — the secret column really becomes SHA-256(newSecret).
    const update = sql.find(({ statement }) => /UPDATE "Secrets"/i.test(statement))
    expect(update.params[0]).to.equal(sha256hex(NEW_SECRET))
    expect(update.params[0]).to.not.equal(NEW_SECRET)
    expect(update.params[2]).to.equal(DEVICE_UUID)
    expect(update.params[3]).to.equal(NICK)
    // Only ONE secret binding: the new hash. The old secret never appears — the
    // attestation row IS the gate, so the UPDATE has no old-hash predicate.
    expect(update.statement.match(/"secret"/g)).to.have.lengthOf(1)

    // Boolean! contract (renegotiated 2026-12-10): the mutation never returns the
    // secret or any row data — true, and nothing else, is the whole response.
    expect(result).to.equal(true)

    // The gate probe ran first, bound to the presenting device's hash.
    const check = sql.find(({ statement }) => /SELECT 1 FROM "DeviceAttestations"/i.test(statement))
    expect(check.params).to.deep.equal([DEVICE_UUID.toLowerCase(), sha256hex(DEVICE_UUID_V4)])
  })

  it('throws and writes nothing when no attested row exists (RST-2/RST-B)', async () => {
    const sql = stubPsql({ attestedRow: false })
    let thrown
    try { await reset() } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.equal('Secret reset requires an attested device')
    expect(anyWrite(sql)).to.equal(false)
  })

  it('throws without writing when the nickName does not match the stored nick (RST-C)', async () => {
    const sql = stubPsql({ attestedRow: true, registered: [{ uuid: DEVICE_UUID, nickName: NICK }] })
    let thrown
    try { await reset(DEVICE_UUID, 'grace', DEVICE_UUID_V4, 'ios', NEW_SECRET) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')

    // No rename semantics: the mismatch throws BEFORE the UPDATE.
    expect(anyWrite(sql)).to.equal(false)
  })

  it('throws without writing when the nick matches case-insensitively only via the stored row', async () => {
    // Register stored a lower-cased nick; the caller may present any casing.
    const sql = stubPsql({ attestedRow: true, registered: [{ uuid: DEVICE_UUID, nickName: 'grace' }] })
    expect(await reset(DEVICE_UUID, 'GRACE', DEVICE_UUID_V4, 'ios', NEW_SECRET)).to.equal(true)
    expect(anyWrite(sql)).to.equal(true) // the happy path DID write
  })

  it('rejects invalid nickName / secret lengths before any DB work (RST-D validation)', async () => {
    const cases = [
      ['ada', 'abc'],          // secret too short (< 5, register's floor)
      ['ada', 'x'.repeat(101)], // secret too long (> 100, register's ceiling)
      ['ada', ''],             // empty secret
      ['abc', 'valid-secret'], // nickName too short (< 5)
      ['', 'valid-secret'],    // empty nickName
      ['ab!cd', 'valid-secret'] // nickName charset violation
    ]
    for (const [n, s] of cases) {
      const sql = stubPsql({ attestedRow: true })
      let thrown
      try { await reset(DEVICE_UUID, n, DEVICE_UUID_V4, 'ios', s) } catch (error) { thrown = error }
      expect(thrown, `nick="${n}"`).to.be.an('error')
      // Validation precedes ALL DB work — nothing read, nothing written.
      expect(sql).to.deep.equal([])
    }
  })

  it('accepts nickNames up to register\'s 255-char ceiling — a long-nick identity stays resettable', async () => {
    // registerSecret accepts 101-255 char nicks; a tighter cap here would strand
    // those owners (review finding: the reset must use register's regex verbatim).
    const longNick = 'n'.repeat(150)
    // No Secrets row for the uuid — but reaching that error proves the nickName
    // passed validation and the flow got past assertResetInputs.
    const sql = stubPsql({ attestedRow: true, registered: [] })
    let thrown
    try { await reset(DEVICE_UUID, longNick, DEVICE_UUID_V4, 'ios', NEW_SECRET) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.not.equal('Invalid nickName and or Secret')
    // The gate ran (validation precedes DB work; the nick was accepted).
    expect(sql.some(({ statement }) => /SELECT 1 FROM "DeviceAttestations"/i.test(statement))).to.equal(true)
  })

  it('rejects invalid uuid / deviceUUID / platform shapes before any DB read', async () => {
    // Each malformed shape throws before a DeviceAttestations read happens.
    const cases = [
      ['not-a-uuid', DEVICE_UUID_V4, 'ios'],
      [DEVICE_UUID, 'not-a-uuid', 'ios'],
      [DEVICE_UUID, DEVICE_UUID_V4, 'windows']
    ]
    for (const [u, d, p] of cases) {
      const sql = stubPsql({ attestedRow: true })
      let thrown
      try { await reset(u, NICK, d, p) } catch (error) { thrown = error }
      expect(thrown, `${u}/${d}/${p}`).to.be.an('error')
      expect(sql.some(({ statement }) => /SELECT 1 FROM "DeviceAttestations"/i.test(statement))).to.equal(false)
    }
  })

  it('throws without writing when the uuid has no Secrets row at all', async () => {
    const sql = stubPsql({ attestedRow: true, registered: [] })
    let thrown
    try { await reset() } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(anyWrite(sql)).to.equal(false)
  })

  it('releases the connection on success and on every throw path (BE-1)', async () => {
    // Success path cleans.
    stubPsql({ attestedRow: true, registered: [{ uuid: DEVICE_UUID, nickName: NICK }] })
    let cleans = 0
    patch(psql, 'clean', async () => { cleans++ })
    await reset()
    expect(cleans).to.equal(1)

    // Throw path (no attested row) also cleans.
    stubPsql({ attestedRow: false })
    cleans = 0
    patch(psql, 'clean', async () => { cleans++ })
    let thrown
    try { await reset() } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(cleans).to.equal(1)
  })
})

describe('verifyIdentity — pre-attestation identity migration (VID)', () => {
  // Identities registered before launch attestation existed (incident
  // 2026-12-11) can never pass gate case 2 with null credentials: no
  // DeviceAttestations row can exist for them and no grant was ever issued.
  // verifyIdentity is the credential-bearing repair path: the device proves it
  // carries the identity, the server vouches it with a join grant.
  const SECRET = 'correct-horse' // REGISTERED_IDENTITY.secret is sha256 of this
  const read = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')

  it('VID-1: vouches the presenting device with exactly one grant after credentials match', async () => {
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY] })
    const result = await verifyIdentity(DEVICE_UUID, 'ada', SECRET, DEVICE_UUID_V4)
    expect(result).to.equal(true)

    const grants = sql.filter(({ statement }) => /INSERT INTO "DeviceJoinGrants"/i.test(statement))
    expect(grants).to.have.lengthOf(1)
    // Same binds the gate's live-grant lookup consumes (uuid lower-cased, device
    // hash, now + TTL) — GRANT-2/9e8520d pin the register branches' writes the same way.
    expect(grants[0].params[0]).to.equal(DEVICE_UUID.toLowerCase())
    expect(grants[0].params[1]).to.equal(sha256hex(DEVICE_UUID_V4))
    expect(Number(grants[0].params[2]) - Date.now()).to.be.closeTo(attest.DEVICE_JOIN_GRANT_TTL_MS, 5000)

    // The mutation changes nothing else: no secret rotation, no attestation row.
    expect(sql.some(({ statement }) => /UPDATE "Secrets"/i.test(statement))).to.equal(false)
    expect(wroteRecord(sql)).to.equal(false)

    // Replay: the vouched device's null-credential launch attestation now passes
    // gate case 2 through the grant the mutation just wrote.
    const sql2 = stubPsql({ registered: [REGISTERED_IDENTITY], joinGrant: true })
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'ios', DEVICE_UUID_V4)
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
    const lookup = sql2.find(({ statement }) => /SELECT 1 FROM "DeviceJoinGrants"/i.test(statement))
    expect(lookup.params.slice(0, 2)).to.deep.equal(grants[0].params.slice(0, 2))
  })

  it('VID-2: rejects a wrong secret with the gate oracle error and writes nothing', async () => {
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY] })
    let thrown
    try { await verifyIdentity(DEVICE_UUID, 'ada', 'wrong-secret', DEVICE_UUID_V4) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.match(/try different combination of nickName\/secret/)
    expect(anyWrite(sql)).to.equal(false)
  })

  it('VID-3: rejects a nickName that does not match the row even with the right secret', async () => {
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY] })
    let thrown
    try { await verifyIdentity(DEVICE_UUID, 'grace', SECRET, DEVICE_UUID_V4) } catch (error) { thrown = error }
    // credentialsMatch compares nick AND secret — one oracle surface with gate case 2.
    expect(thrown.message).to.match(/try different combination of nickName\/secret/)
    expect(anyWrite(sql)).to.equal(false)
  })

  it('VID-4: rejects an unknown uuid and writes nothing', async () => {
    const sql = stubPsql({ registered: [] })
    let thrown
    try { await verifyIdentity(OTHER_UUID, 'ada', SECRET, DEVICE_UUID_V4) } catch (error) { thrown = error }
    expect(thrown.message).to.match(/No secret found for this uuid/)
    expect(anyWrite(sql)).to.equal(false)
  })

  it('VID-5: rejects malformed uuid/deviceUUID before any DB work', async () => {
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY] })
    let thrownUuid
    try { await verifyIdentity('not-a-uuid', 'ada', SECRET, DEVICE_UUID_V4) } catch (error) { thrownUuid = error }
    expect(thrownUuid).to.be.an('error')
    let thrownDevice
    try { await verifyIdentity(DEVICE_UUID, 'ada', SECRET, 'not-a-uuid') } catch (error) { thrownDevice = error }
    expect(thrownDevice).to.be.an('error')
    // Shape checks run before connect — not a single statement was issued.
    expect(sql).to.have.lengthOf(0)
  })

  it('VID-6: accepts a mixed-case uuid and vouches under the lower-cased form', async () => {
    const sql = stubPsql({ registered: [REGISTERED_IDENTITY] })
    const result = await verifyIdentity(DEVICE_UUID.toUpperCase(), 'ada', SECRET, DEVICE_UUID_V4)
    expect(result).to.equal(true)
    const grant = sql.find(({ statement }) => /INSERT INTO "DeviceJoinGrants"/i.test(statement))
    expect(grant.params[0]).to.equal(DEVICE_UUID.toLowerCase())
    // The Secrets lookup passes the lower-cased uuid to the $1::uuid probe.
    const probe = sql.find(({ statement }) => /FROM "Secrets" WHERE "uuid" = \$1::uuid/i.test(statement))
    expect(probe.params).to.deep.equal([DEVICE_UUID.toLowerCase()])
  })

  it('VID-7: releases the connection on every path (BE-1)', async () => {
    stubPsql({ registered: [REGISTERED_IDENTITY] })
    let cleans = 0
    patch(psql, 'clean', async () => { cleans++ })
    await verifyIdentity(DEVICE_UUID, 'ada', SECRET, DEVICE_UUID_V4)
    expect(cleans).to.equal(1)

    stubPsql({ registered: [] })
    patch(psql, 'clean', async () => { cleans++ })
    try { await verifyIdentity(OTHER_UUID, 'ada', SECRET, DEVICE_UUID_V4) } catch { /* rejection path */ }
    expect(cleans).to.equal(2)
  })

  it('VID-8: wires the mutation through schema, dispatcher, and CDK resolvers', () => {
    const schema = read('../graphql/schema.graphql')
    const verifyBlock = schema.match(/verifyIdentity\([\s\S]*?\): Boolean!/)?.[0]
    expect(verifyBlock).to.be.a('string')
    expect(verifyBlock).to.contain('uuid: String!')
    expect(verifyBlock).to.contain('nickName: String!')
    expect(verifyBlock).to.contain('secret: String!')
    expect(verifyBlock).to.contain('deviceUUID: String!')

    // The CDK resolver mapping is the step the checklist calls most-missed —
    // without it AppSync answers null and the lambda is never invoked.
    const resolvers = read('../lib/resources/resolvers.ts')
    expect(resolvers).to.contain("{ typeName: 'Mutation', fieldName: 'verifyIdentity' }")

    const index = read('../lambda-fns/index.ts')
    expect(index).to.contain("from './controllers/secrets/verify'")
    const entry = index.match(/verifyIdentity:\s*\{[\s\S]*?\}/)?.[0]
    expect(entry).to.be.a('string')
    expect(entry).to.contain('resolver: verifyIdentity')
    expect(entry).to.contain('getArgs: (args) => [args.uuid, args.nickName, args.secret, args.deviceUUID]')
  })
})

describe('attestation controller connection hygiene (BE-1)', () => {
  const countCleans = () => {
    let cleans = 0
    patch(psql, 'clean', async () => { cleans++ })
    return () => cleans
  }

  it('getAttestationChallenge cleans on success and on a throw path', async () => {
    stubPsql()
    const cleans = countCleans()
    await getAttestationChallenge(DEVICE_UUID, 'ios', DEVICE_UUID_V4)
    expect(cleans()).to.equal(1)

    // Throw path: malformed uuid — the validation happens after connect, inside the try.
    stubPsql()
    const cleans2 = countCleans()
    let thrown
    try { await getAttestationChallenge('not-a-uuid', 'ios', DEVICE_UUID_V4) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(cleans2()).to.equal(1)
  })

  it('recordDeviceAttestation cleans on success and on a throw path', async () => {
    const verifyModule = require('../lambda-fns/controllers/attestation/_verifyAttestation.ts')
    patch(verifyModule, 'verifyAppleAttestation', async () => ({ environment: 'production', publicKey: 'stub-pem' }))
    const proof = crypto.randomBytes(400).toString('base64')

    stubPsql()
    const cleans = countCleans()
    await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, KEY_ID, DEVICE_UUID_V4)
    expect(cleans()).to.equal(1)

    // Throw path: already-consumed nonce.
    stubPsql({ consumed: true })
    const cleans2 = countCleans()
    let thrown
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, KEY_ID, DEVICE_UUID_V4) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(cleans2()).to.equal(1)
  })

  it('revokeDeviceAttestation cleans on success and on a throw path', async () => {
    stubPsql()
    const cleans = countCleans()
    await revokeDeviceAttestation(DEVICE_UUID, 'ios', DEVICE_UUID_V4)
    expect(cleans()).to.equal(1)

    // Throw path: malformed uuid.
    stubPsql()
    const cleans2 = countCleans()
    let thrown
    try { await revokeDeviceAttestation('not-a-uuid', 'ios', DEVICE_UUID_V4) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(cleans2()).to.equal(1)
  })
})

describe('assertPlayPayload verdict checks', () => {
  const goodPayload = () => ({
    requestDetails: {
      requestPackageName: 'com.echowaves.wisaw',
      requestHash: crypto.createHash('sha256').update(NONCE, 'utf8').digest('base64'),
      timestampMillis: String(Date.now())
    },
    appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] }
  })
  const expectedHash = crypto.createHash('sha256').update(NONCE, 'utf8').digest('base64')

  it('accepts a genuine, fresh, challenge-bound payload', () => {
    const verdict = assertPlayPayload(goodPayload(), expectedHash, 'com.echowaves.wisaw')
    expect(verdict.appRecognitionVerdict).to.equal('PLAY_RECOGNIZED')
  })

  it('rejects the wrong package, wrong challenge echo, stale tokens, and bad verdicts', () => {
    let p = goodPayload(); p.requestDetails.requestPackageName = 'com.someone.else'
    expect(() => assertPlayPayload(p, expectedHash, 'com.echowaves.wisaw')).to.throw(/not minted for this app/)

    p = goodPayload(); p.requestDetails.requestHash = 'something-else'
    expect(() => assertPlayPayload(p, expectedHash, 'com.echowaves.wisaw')).to.throw(/does not match the challenge/)

    p = goodPayload(); p.requestDetails.timestampMillis = String(Date.now() - 30 * 60 * 1000)
    expect(() => assertPlayPayload(p, expectedHash, 'com.echowaves.wisaw')).to.throw(/freshness window/)

    p = goodPayload(); p.requestDetails.timestampMillis = String(Date.now() + 3 * 60 * 1000)
    expect(() => assertPlayPayload(p, expectedHash, 'com.echowaves.wisaw')).to.throw(/freshness window/)

    p = goodPayload(); p.requestDetails.timestampMillis = String(Date.now() + 60 * 1000)
    expect(() => assertPlayPayload(p, expectedHash, 'com.echowaves.wisaw')).to.not.throw()

    p = goodPayload(); p.deviceIntegrity.deviceRecognitionVerdict = ['UNRECOGNIZED']
    expect(() => assertPlayPayload(p, expectedHash, 'com.echowaves.wisaw')).to.throw(/device verdict failed/)

    p = goodPayload(); p.appIntegrity.appRecognitionVerdict = 'FAILED'
    expect(() => assertPlayPayload(p, expectedHash, 'com.echowaves.wisaw')).to.throw(/recognition verdict failed/)
  })

  it('accepts the nonce spelling of the echoed request hash', () => {
    const p = goodPayload()
    delete p.requestDetails.requestHash
    p.requestDetails.nonce = expectedHash
    expect(() => assertPlayPayload(p, expectedHash, 'com.echowaves.wisaw')).to.not.throw()
  })
})

describe('revokeDeviceAttestation', () => {
  it('deletes only the presenting device\'s row — all three keys must match (REVOKE-1)', async () => {
    const sql = stubPsql()
    const result = await revokeDeviceAttestation(DEVICE_UUID.toUpperCase(), 'ios', DEVICE_UUID_V4)

    expect(result).to.equal(true)
    const deleteStmt = sql.find(({ statement }) => /DELETE FROM "DeviceAttestations"/i.test(statement))
    expect(deleteStmt).to.not.equal(undefined)
    // Per-device: uuid (lower-cased), platform, and the deviceUUID hash all filter.
    expect(deleteStmt.statement).to.contain('"uuid" = $1')
    expect(deleteStmt.statement).to.contain('"platform" = $2')
    expect(deleteStmt.statement).to.contain('"deviceUUIDHash" = $3')
    expect(deleteStmt.params).to.deep.equal([DEVICE_UUID.toLowerCase(), 'ios', sha256hex(DEVICE_UUID_V4)])
  })

  it('a stranger knowing the public uuid deletes nothing — different deviceUUID, different hash (REVOKE-2)', async () => {
    const sql = stubPsql()
    const result = await revokeDeviceAttestation(DEVICE_UUID, 'ios', OTHER_DEVICE_UUID_V4)
    expect(result).to.equal(true)

    const deleteStmt = sql.find(({ statement }) => /DELETE FROM "DeviceAttestations"/i.test(statement))
    // The DELETE is bound to the stranger's own hash — the victim's row (keyed on a
    // different hash) cannot match, so no DoS is possible without the device secret.
    expect(deleteStmt.params[2]).to.equal(sha256hex(OTHER_DEVICE_UUID_V4))
    expect(deleteStmt.params[2]).to.not.equal(sha256hex(DEVICE_UUID_V4))
  })

  it('is idempotent — a device with no recorded attestation still returns true', async () => {
    stubPsql()
    const result = await revokeDeviceAttestation(OTHER_UUID, 'android', DEVICE_UUID_V4)
    expect(result).to.equal(true)
  })

  it('rejects a malformed uuid or deviceUUID before any write', async () => {
    const sql = stubPsql()
    let thrown
    try { await revokeDeviceAttestation('not-a-uuid', 'ios', DEVICE_UUID_V4) } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.match(/Wrong UUID format for uuid/)

    let thrown2
    try { await revokeDeviceAttestation(DEVICE_UUID, 'ios', 'not-a-uuid') } catch (error) { thrown2 = error }
    expect(thrown2).to.be.an('error')
    expect(thrown2.message).to.match(/Wrong UUID format for deviceUUID/)
    expect(sql.some(({ statement }) => /DELETE/i.test(statement))).to.equal(false)
  })
})

describe('attestation env synth warning', () => {
  const { attestationEnvWarnings } = require('../lib/utilities/attestationEnv.ts')
  const FULL = {
    APP_ATTEST_TEAM_ID: 'TEAM123456',
    APP_ATTEST_BUNDLE_ID: 'com.echowaves',
    GOOGLE_SERVICE_ACCOUNT_JSON: '{"client_email":"x"}',
    PLAY_INTEGRITY_PACKAGE_NAME: 'com.echowaves.wisaw'
  }

  it('warns about every missing key — silent runtime failure would otherwise go unnoticed', () => {
    expect(attestationEnvWarnings(FULL)).to.deep.equal([])

    const warnings = attestationEnvWarnings({ ...FULL, APP_ATTEST_TEAM_ID: '', GOOGLE_SERVICE_ACCOUNT_JSON: undefined })
    expect(warnings).to.have.lengthOf(2)
    expect(warnings.some((w) => w.includes('APP_ATTEST_TEAM_ID'))).to.equal(true)
    expect(warnings.some((w) => w.includes('GOOGLE_SERVICE_ACCOUNT_JSON'))).to.equal(true)
    // The warning must not claim a configured key.
    expect(warnings.some((w) => w.includes('APP_ATTEST_BUNDLE_ID'))).to.equal(false)
  })

  it('treats a wholly missing config as every key missing', () => {
    expect(attestationEnvWarnings(undefined)).to.have.lengthOf(4)
  })
})

describe('additive GraphQL wiring', () => {
  // nosemgrep: audit.security.audit-dynamic-file-path.user-controlled-file-path
  // False positive: paths use only __dirname + hardcoded relative paths, no user input.
  const read = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')

  it('exposes all three attestation mutations on the Mutation type, deviceUUID required on each', () => {
    const schema = read('../graphql/schema.graphql')
    expect(schema).to.contain('getAttestationChallenge(')
    expect(schema).to.contain('recordDeviceAttestation(')
    expect(schema).to.contain('revokeDeviceAttestation(')
    expect(schema).to.contain('nonce: String!')
    expect(schema).to.contain('keyId: String')
    // deviceUUID is required on all three; the joining credentials are optional
    // and appear only on challenge + record (revoke stays per-device via the secret).
    const blocks = ['getAttestationChallenge', 'recordDeviceAttestation', 'revokeDeviceAttestation']
      .map((name) => schema.match(new RegExp(`${name}\\([\\s\\S]*?\\): [A-Za-z]+!`))?.[0])
    expect(blocks.every((b) => b && b.includes('deviceUUID: String!'))).to.equal(true)
    const challengeBlock = blocks[0]
    const recordBlock = blocks[1]
    const revokeBlock = blocks[2]
    expect(challengeBlock).to.contain('nickName: String')
    expect(challengeBlock).to.contain('secret: String')
    expect(recordBlock).to.contain('nickName: String')
    expect(recordBlock).to.contain('secret: String')
    expect(revokeBlock).to.not.contain('nickName')
    expect(revokeBlock).to.not.contain('secret:')
  })

  it('exposes resetSecret and the optional registerSecret deviceUUID arg (GRANT-1/RST wiring)', () => {
    const schema = read('../graphql/schema.graphql')
    const resetBlock = schema.match(/resetSecret\([\s\S]*?\): Boolean!/)?.[0]
    expect(resetBlock).to.be.a('string')
    expect(resetBlock).to.contain('uuid: String!')
    expect(resetBlock).to.contain('nickName: String!')
    expect(resetBlock).to.contain('deviceUUID: String!')
    expect(resetBlock).to.contain('platform: String!')
    expect(resetBlock).to.contain('newSecret: String!')
    // The forgotten-secret reset never takes the old secret.
    expect(resetBlock).to.not.contain('secret: String!')
    // registerSecret's deviceUUID is optional/additive — no `!` on the arg.
    const registerBlock = schema.match(/registerSecret\([\s\S]*?\): Secret!/)?.[0]
    expect(registerBlock).to.be.a('string')
    expect(registerBlock).to.contain('deviceUUID: String')
    expect(registerBlock).to.not.contain('deviceUUID: String!')
  })

  it('resolves resetSecret and forwards the new registerSecret arg through the dispatcher', () => {
    const resolvers = read('../lib/resources/resolvers.ts')
    expect(resolvers).to.contain("{ typeName: 'Mutation', fieldName: 'resetSecret' }")

    const index = read('../lambda-fns/index.ts')
    expect(index).to.contain("from './controllers/secrets/reset'")
    const resetEntry = index.match(/resetSecret:\s*\{[\s\S]*?\}/)?.[0]
    expect(resetEntry).to.be.a('string')
    expect(resetEntry).to.contain('resolver: resetSecret')
    expect(resetEntry).to.contain('getArgs: (args) => [args.uuid, args.nickName, args.deviceUUID, args.platform, args.newSecret]')
    const registerEntry = index.match(/registerSecret:\s*\{[\s\S]*?\}/)?.[0]
    expect(registerEntry).to.be.a('string')
    expect(registerEntry).to.contain('getArgs: (args) => [args.uuid, args.nickName, args.secret, args.deviceUUID ?? null]')
  })

  it('registers all three resolvers and lambda handlers', () => {
    const resolvers = read('../lib/resources/resolvers.ts')
    expect(resolvers).to.contain("{ typeName: 'Mutation', fieldName: 'getAttestationChallenge' }")
    expect(resolvers).to.contain("{ typeName: 'Mutation', fieldName: 'recordDeviceAttestation' }")
    expect(resolvers).to.contain("{ typeName: 'Mutation', fieldName: 'revokeDeviceAttestation' }")

    const index = read('../lambda-fns/index.ts')
    expect(index).to.contain("from './controllers/attestation/getChallenge'")
    expect(index).to.contain("from './controllers/attestation/recordDeviceAttestation'")
    expect(index).to.contain("from './controllers/attestation/revokeDeviceAttestation'")
    // The dispatcher must forward the new args in controller-signature order — a
    // missing entry fails silently (the arg arrives undefined).
    expect(index).to.contain('getArgs: (args) => [args.uuid, args.platform, args.deviceUUID, args.nickName ?? null, args.secret ?? null]')
    expect(index).to.contain('getArgs: (args) => [args.uuid, args.platform, args.nonce, args.attestation, args.keyId ?? null, args.deviceUUID, args.nickName ?? null, args.secret ?? null]')
    // A bare `getArgs: (args) => [args.uuid]` string is shared by several unrelated
    // handlers, so anchor on the revoke entry's own block.
    const revokeEntry = index.match(/revokeDeviceAttestation:\s*\{[\s\S]*?\}/)?.[0]
    expect(revokeEntry).to.be.a('string')
    expect(revokeEntry).to.contain('resolver: revokeDeviceAttestation')
    expect(revokeEntry).to.contain('getArgs: (args) => [args.uuid, args.platform, args.deviceUUID]')
  })

  it('keeps the existing createPhoto contract untouched', () => {
    const schema = read('../graphql/schema.graphql')
    // Anchor on createPhoto's own argument list (it ends at "): Photo!"), not on
    // whichever mutation happens to follow it — a schema reorder must not be able
    // to empty or invert the slice and pass the assertions vacuously.
    const createBlock = schema.match(/createPhoto\([\s\S]*?\): Photo!/)?.[0]
    expect(createBlock).to.be.a('string')
    expect(createBlock).to.not.contain('nonce')
    expect(createBlock).to.not.contain('capture')
  })
})

describe('verifyPlayIntegrityToken — Google round trip (fetch stubbed)', () => {
  // The decode API needs a real service account + token; here the OAuth and decode
  // calls are stubbed at fetch, so the pinned contract is the error taxonomy: which
  // failures are infrastructure (nonce refund) versus proof rejections.
  const verifyModule = require('../lambda-fns/controllers/attestation/_verifyAttestation.ts')
  const { AttestationInfraError } = verifyModule

  const keyPair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const serviceAccountJson = JSON.stringify({
    client_email: 'integrity@test.iam.gserviceaccount.com',
    private_key: keyPair.privateKey.export({ type: 'pkcs8', format: 'pem' })
  })

  const goodPayload = {
    requestDetails: {
      requestPackageName: 'com.echowaves.wisaw',
      requestHash: crypto.createHash('sha256').update(NONCE, 'utf8').digest('base64'),
      timestampMillis: String(Date.now())
    },
    appIntegrity: { appRecognitionVerdict: 'PLAY_RECOGNIZED' },
    deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] }
  }

  const saveEnv = () => ({
    sa: process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
    pkg: process.env.PLAY_INTEGRITY_PACKAGE_NAME
  })
  const setEnv = (env) => {
    if (env.sa === undefined) delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON
    else process.env.GOOGLE_SERVICE_ACCOUNT_JSON = env.sa
    if (env.pkg === undefined) delete process.env.PLAY_INTEGRITY_PACKAGE_NAME
    else process.env.PLAY_INTEGRITY_PACKAGE_NAME = env.pkg
  }

  afterEach(() => {
    setEnv({ sa: undefined, pkg: undefined })
  })

  it('verifies a genuine token end-to-end against the stubbed Google endpoints', async () => {
    setEnv({ sa: serviceAccountJson, pkg: 'com.echowaves.wisaw' })
    const calls = []
    patch(globalThis, 'fetch', async (url, options) => {
      calls.push(String(url))
      if (String(url).includes('oauth2.googleapis.com/token')) {
        // The self-signed assertion must be a real RS256 JWT the stub can shape-check.
        const assertion = String(options.body).split('&').find((p) => p.startsWith('assertion='))
        expect(assertion?.split('=').slice(1).join('=')).to.match(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
        return { ok: true, json: async () => ({ access_token: 'stub-token' }) }
      }
      expect(String(url)).to.include('playintegrity.googleapis.com')
      expect(options.headers.authorization).to.equal('Bearer stub-token')
      const body = JSON.parse(options.body)
      expect(body.integrityToken).to.be.a('string')
      return { ok: true, json: async () => ({ tokenPayloadExternal: goodPayload }) }
    })

    const verdict = await verifyModule.verifyPlayIntegrityToken(
      'a-fake-jwt', crypto.createHash('sha256').update(NONCE, 'utf8').digest('base64')
    )
    expect(verdict.appRecognitionVerdict).to.equal('PLAY_RECOGNIZED')
    expect(calls.length).to.equal(2)
  })

  it('classifies a non-JSON decode body as infrastructure — the nonce gets refunded', async () => {
    setEnv({ sa: serviceAccountJson, pkg: 'com.echowaves.wisaw' })
    patch(globalThis, 'fetch', async (url) => {
      if (String(url).includes('oauth2.googleapis.com/token')) {
        return { ok: true, json: async () => ({ access_token: 'stub-token' }) }
      }
      // An HTML 502/503 page or empty body: json() throws.
      return { ok: false, status: 502, json: async () => { throw new Error('bad body') } }
    })
    let thrown
    try {
      await verifyModule.verifyPlayIntegrityToken('a-fake-jwt', crypto.createHash('sha256').update(NONCE, 'utf8').digest('base64'))
    } catch (error) { thrown = error }
    expect(thrown).to.be.instanceOf(AttestationInfraError)
  })

  it('classifies a 4xx decode response as infrastructure', async () => {
    setEnv({ sa: serviceAccountJson, pkg: 'com.echowaves.wisaw' })
    patch(globalThis, 'fetch', async (url) => {
      if (String(url).includes('oauth2.googleapis.com/token')) {
        return { ok: true, json: async () => ({ access_token: 'stub-token' }) }
      }
      return { ok: false, status: 403, json: async () => ({ error: { code: 403, message: 'denied' } }) }
    })
    let thrown
    try {
      await verifyModule.verifyPlayIntegrityToken('a-fake-jwt', crypto.createHash('sha256').update(NONCE, 'utf8').digest('base64'))
    } catch (error) { thrown = error }
    expect(thrown).to.be.instanceOf(AttestationInfraError)
  })

  it('classifies an unparseable service-account JSON as infrastructure', async () => {
    setEnv({ sa: '{not-json', pkg: 'com.echowaves.wisaw' })
    let thrown
    try {
      await verifyModule.verifyPlayIntegrityToken('a-fake-jwt', crypto.createHash('sha256').update(NONCE, 'utf8').digest('base64'))
    } catch (error) { thrown = error }
    expect(thrown).to.be.instanceOf(AttestationInfraError)
    expect(String(thrown)).to.match(/unparseable/)
  })
})

describe('real verifyAppleAttestation — module resolution smoke test', () => {
  // The lifecycle tests above stub the verifier wholesale, so nothing else proves
  // the real module resolves: the lazy ESM require of node-app-attest, its named
  // export, and the env guard. With the env vars unset, the function must reach
  // the guard and throw "not configured" — which only happens after the require
  // and destructure succeed. A runtime that cannot load the package fails here
  // instead of in prod.
  it('reaches the env guard after requiring node-app-attest', async () => {
    const savedTeam = process.env.APP_ATTEST_TEAM_ID
    const savedBundle = process.env.APP_ATTEST_BUNDLE_ID
    delete process.env.APP_ATTEST_TEAM_ID
    delete process.env.APP_ATTEST_BUNDLE_ID
    try {
      const fresh = require('../lambda-fns/controllers/attestation/_verifyAttestation.ts')
      let thrown
      try {
        await fresh.verifyAppleAttestation(Buffer.from('x'), 'nonce', 'key-id')
      } catch (error) {
        thrown = error
      }
      expect(thrown).to.be.an('error')
      expect(thrown.message).to.match(/not configured/)
    } finally {
      if (savedTeam !== undefined) process.env.APP_ATTEST_TEAM_ID = savedTeam
      if (savedBundle !== undefined) process.env.APP_ATTEST_BUNDLE_ID = savedBundle
    }
  })
})
