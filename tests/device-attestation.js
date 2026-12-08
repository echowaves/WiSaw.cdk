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

const Module = require('module')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { expect } = require('chai')
const { describe, it, beforeEach, afterEach } = require('mocha')

// lambda-fns/psql.ts imports the RDS CA bundle as a module; Node cannot parse .pem. Same stub as
// tests/device-bound-capture.js used — must be in place before anything pulls in psql.
const pemPath = path.resolve(__dirname, '../lambda-fns/certs/global-bundle.pem')
if (require.cache[pemPath] === undefined) {
  const stub = new Module(pemPath, null)
  stub.filename = pemPath
  stub.loaded = true
  stub.exports = 'FAKE-CA-FOR-TESTS'
  require.cache[pemPath] = stub
}

const getAttestationChallenge = require('../lambda-fns/controllers/attestation/getChallenge.ts').default
const recordDeviceAttestation = require('../lambda-fns/controllers/attestation/recordDeviceAttestation.ts').default
const revokeDeviceAttestation = require('../lambda-fns/controllers/attestation/revokeDeviceAttestation.ts').default
const psql = require('../lambda-fns/psql.ts').default
const attest = require('../lambda-fns/controllers/attestation/_attestation.ts')
const { assertPlayPayload } = require('../lambda-fns/controllers/attestation/_verifyAttestation.ts')

const DEVICE_UUID = '8f2a1111-2222-4333-8444-555566667777'
const OTHER_UUID = '7a1b2222-3333-4444-9555-666677778888'
const NONCE = crypto.randomBytes(32).toString('base64url')
// Golden App Attest keyId: base64 of a 32-byte SHA-256 digest, standard alphabet
// WITH padding — the exact shape DCAppAttestService.generateKey hands back and
// node-app-attest compares by strict equality against digest('base64').
const KEY_ID = crypto.createHash('sha256').update('golden-attestation-key-fixture').digest('base64')

let restores = []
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
    if (/UPDATE "AttestationChallenges"[\s\S]*RETURNING/i.test(statement)) {
      // The atomic consume: only a row the stub says is unconsumed comes back.
      if (opts.consumed === true) return { rows: [] }
      return {
        rows: [{
          uuid: opts.challengeUuid ?? DEVICE_UUID.toLowerCase(),
          platform: opts.challengePlatform ?? 'ios',
          expiresAt: String(opts.expiresAt ?? Date.now() + 60000)
        }]
      }
    }
    if (/INSERT INTO "AttestationChallenges"/i.test(statement)) {
      return { rows: [] }
    }
    if (/DELETE FROM "AttestationChallenges"/i.test(statement)) {
      if (opts.purgeError) throw new Error('purge boom')
      return { rows: [] }
    }
    if (/INSERT INTO "DeviceAttestations"/i.test(statement)) {
      return { rows: [] }
    }
    return { rows: [] }
  })
  return sql
}

const wroteRecord = (sql) =>
  sql.some(({ statement }) => /INSERT INTO "DeviceAttestations"/i.test(statement))

afterEach(() => {
  // LIFO: a test that re-patches a property already patched by beforeEach must
  // unwind in reverse order, or the older patch's captured value wins and the
  // stub leaks into later tests.
  for (const restore of [...restores].reverse()) restore()
  restores = []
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
  it('mints a single-use nonce bound to the device and platform', async () => {
    const sql = stubPsql()
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'ios')

    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
    const insert = sql.find(({ statement }) => /INSERT INTO "AttestationChallenges"/i.test(statement))
    expect(insert).to.not.equal(undefined)
    expect(insert.params[0]).to.equal(nonce)
    expect(insert.params[1]).to.equal(DEVICE_UUID.toLowerCase())
    expect(insert.params[2]).to.equal('ios')
    expect(Number(insert.params[4]) - Number(insert.params[3])).to.equal(attest.ATTESTATION_CHALLENGE_TTL_MS)
  })

  it('rejects a malformed uuid or unsupported platform before any write', async () => {
    const sql = stubPsql()
    let rejected = false
    try { await getAttestationChallenge('not-a-uuid', 'ios') } catch { rejected = true }
    expect(rejected).to.equal(true)
    let rejected2 = false
    try { await getAttestationChallenge(DEVICE_UUID, 'windows') } catch { rejected2 = true }
    expect(rejected2).to.equal(true)
    expect(sql.some(({ statement }) => /INSERT/i.test(statement))).to.equal(false)
  })

  it('survives a purge failure — challenge issuance never breaks on cleanup', async () => {
    stubPsql({ purgeError: true })
    const nonce = await getAttestationChallenge(DEVICE_UUID, 'android')
    expect(nonce).to.match(attest.ATTESTATION_NONCE_RE)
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
    const ok = await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID)
    expect(ok).to.equal(true)

    const consume = sql.find(({ statement }) => /UPDATE "AttestationChallenges"/i.test(statement))
    expect(consume.params[0]).to.equal(NONCE)
    // The binding is filtered in the WHERE itself: a caller presenting someone
    // else's nonce consumes nothing, so the intended device's challenge survives.
    expect(consume.statement).to.contain('"uuid" = $3')
    expect(consume.statement).to.contain('"platform" = $4')
    expect(consume.params[2]).to.equal(DEVICE_UUID)
    expect(consume.params[3]).to.equal('ios')
    expect(wroteRecord(sql)).to.equal(true)

    // The Apple verification result is persisted, not discarded: the later
    // assertion-binding epic verifies assertions against the stored publicKey.
    const record = sql.find(({ statement }) => /INSERT INTO "DeviceAttestations"/i.test(statement))
    expect(record.params[3]).to.equal('stub-pem')
    expect(record.params[4]).to.equal('production')
  })

  it('refuses an already-consumed or unknown nonce and writes nothing', async () => {
    const sql = stubPsql({ consumed: true })
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(wroteRecord(sql)).to.equal(false)
  })

  it('refuses a nonce issued to a different device or platform', async () => {
    const sql = stubPsql({ challengeUuid: OTHER_UUID })
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(wroteRecord(sql)).to.equal(false)

    const sql2 = stubPsql({ challengePlatform: 'android' })
    let rejected2 = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID) } catch { rejected2 = true }
    expect(rejected2).to.equal(true)
    expect(wroteRecord(sql2)).to.equal(false)
  })

  it('refuses an expired nonce', async () => {
    const sql = stubPsql({ expiresAt: Date.now() - 1000 })
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, PROOF, KEY_ID) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(wroteRecord(sql)).to.equal(false)
  })

  it('refuses a malformed nonce before touching the database', async () => {
    const sql = stubPsql()
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', '../../etc', PROOF, KEY_ID) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(sql.some(({ statement }) => /UPDATE "Attestation/i.test(statement))).to.equal(false)
  })

  it('Android path verifies Play Integrity bound to the challenge and records with no keyId', async () => {
    const sql = stubPsql({ challengePlatform: 'android' })
    const proof = Buffer.from(JSON.stringify({ fake: 'jwt' })).toString('base64')
    const ok = await recordDeviceAttestation(DEVICE_UUID, 'android', NONCE, proof, null)
    expect(ok).to.equal(true)
    const record = sql.find(({ statement }) => /INSERT INTO "DeviceAttestations"/i.test(statement))
    expect(record.params[1]).to.equal('android')
    expect(record.params[2]).to.equal(null)
  })

  it('iOS path requires a keyId', async () => {
    stubPsql()
    const proof = crypto.randomBytes(400).toString('base64')
    let rejected = false
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, null) } catch { rejected = true }
    expect(rejected).to.equal(true)
  })

  it('refuses an out-of-contract keyId before verification or any write', async () => {
    const sql = stubPsql()
    const proof = crypto.randomBytes(400).toString('base64')
    let rejected = false
    try {
      await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, 'x'.repeat(200))
    } catch { rejected = true }
    expect(rejected).to.equal(true)

    // A charset violation is refused the same way, before the nonce is touched.
    let rejected2 = false
    try {
      await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, 'not a keyId!')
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
    try { await recordDeviceAttestation(DEVICE_UUID, 'ios', NONCE, proof, KEY_ID) } catch { rejected = true }
    expect(rejected).to.equal(true)
    expect(wroteRecord(sql)).to.equal(false)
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
  it('deletes every recorded attestation for the uuid, lower-cased', async () => {
    const sql = stubPsql()
    const result = await revokeDeviceAttestation(DEVICE_UUID.toUpperCase())

    expect(result).to.equal(true)
    const deleteStmt = sql.find(({ statement }) => /DELETE FROM "DeviceAttestations"/i.test(statement))
    expect(deleteStmt).to.not.equal(undefined)
    expect(deleteStmt.params).to.deep.equal([DEVICE_UUID.toLowerCase()])
  })

  it('is idempotent — a uuid with no recorded attestation still returns true', async () => {
    stubPsql()
    const result = await revokeDeviceAttestation(OTHER_UUID)
    expect(result).to.equal(true)
  })

  it('rejects a malformed uuid before any write', async () => {
    const sql = stubPsql()
    let thrown
    try { await revokeDeviceAttestation('not-a-uuid') } catch (error) { thrown = error }
    expect(thrown).to.be.an('error')
    expect(thrown.message).to.match(/Wrong UUID format for uuid/)
    expect(sql.some(({ statement }) => /DELETE/i.test(statement))).to.equal(false)
  })
})

describe('additive GraphQL wiring', () => {
  // nosemgrep: audit.security.audit-dynamic-file-path.user-controlled-file-path
  // False positive: paths use only __dirname + hardcoded relative paths, no user input.
  const read = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')

  it('exposes all three attestation mutations on the Mutation type', () => {
    const schema = read('../graphql/schema.graphql')
    expect(schema).to.contain('getAttestationChallenge(')
    expect(schema).to.contain('recordDeviceAttestation(')
    expect(schema).to.contain('revokeDeviceAttestation(')
    expect(schema).to.contain('nonce: String!')
    expect(schema).to.contain('keyId: String')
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
    expect(index).to.contain('getArgs: (args) => [args.uuid, args.platform, args.nonce, args.attestation, args.keyId]')
    // A bare `getArgs: (args) => [args.uuid]` string is shared by several unrelated
    // handlers, so anchor on the revoke entry's own block.
    const revokeEntry = index.match(/revokeDeviceAttestation:\s*\{[\s\S]*?\}/)?.[0]
    expect(revokeEntry).to.be.a('string')
    expect(revokeEntry).to.contain('resolver: revokeDeviceAttestation')
    expect(revokeEntry).to.contain('getArgs: (args) => [args.uuid]')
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
