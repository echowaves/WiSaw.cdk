/* eslint-env node */
/* global require, module */

// Shared fixtures, statement-logging SQL recorder and the table-driven psql stub
// for the attestation/register suites. Extracted from tests/device-attestation.js
// (Codacy file-NLOC and stubPsql-CCN findings on the new attestation code).

const crypto = require('crypto')

const DEVICE_UUID = '8f2a1111-2222-4333-8444-555566667777'
const OTHER_UUID = '7a1b2222-3333-4444-9555-666677778888'
// The client mints deviceUUID with uuidv4; these fixtures match the real shape
// (what the server's assertValidUuid accepts).
const DEVICE_UUID_V4 = 'ab1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e'
const OTHER_DEVICE_UUID_V4 = 'cd1e2f3a-4b5c-4d6e-9f80-1a2b3c4d5e6f'

const sha256hex = (value) => crypto.createHash('sha256').update(value).digest('hex')

// Golden App Attest keyId: base64 of a 32-byte SHA-256 digest, standard alphabet
// WITH padding — the exact shape DCAppAttestService.generateKey hands back and
// node-app-attest compares by strict equality against digest('base64').
const KEY_ID = crypto.createHash('sha256').update('golden-attestation-key-fixture').digest('base64')

// The registered-identity fixture for gate case 2 / registerSecret's join branch:
// nickName stored lower-cased and the secret as its SHA-256 hex hash — exactly
// what registerSecret writes.
const REGISTERED_IDENTITY = { nickName: 'ada', secret: sha256hex('correct-horse') }

// The recorded statements of one stubbed run; "no write happened" is provable
// from this log, never from absence of side effects.
const createSqlRecorder = () => []

// One hit row ("?column?" — what `SELECT 1 ...` returns) and the erroring-tail
// helper (a rule opts into by test). Both keep the table below inside the
// repo's NLOC-50 bar.
const rows = (flag) => (flag === true ? [{ '?column?': 1 }] : [])
const failure = (message) => { throw new Error(message) }

// SQL shapes the stub answers with non-empty or erroring rows. Each rule is
// `[regex, (ctx) => rows]`; a handler may throw instead of returning rows.
// THE ORDER OF THIS TABLE IS LOAD-BEARING and mirrors the if-chain it replaced
// exactly (resetSecret's two-arg attestation probe precedes gate case 1's
// three-column probe, and so on) — reordering rules silently mis-stubs.
const stubRules = (opts) => [
  // The atomic consume: only a row the stub says is unconsumed comes back.
  [
    /UPDATE "AttestationChallenges"[\s\S]*RETURNING/i,
    () => {
      if (opts.consumed === true || opts.consumeHashMismatch === true) return []
      return [{
        uuid: opts.challengeUuid ?? DEVICE_UUID.toLowerCase(),
        platform: opts.challengePlatform ?? 'ios',
        expiresAt: String(opts.expiresAt ?? Date.now() + 60000)
      }]
    }
  ],
  [/INSERT INTO "AttestationChallenges"/i, () => []],
  [/SELECT COUNT\(\*\).*FROM "AttestationChallenges"/is, () => [{ count: opts.liveChallenges ?? 0 }]],
  [/DELETE FROM "AttestationChallenges"/i, () => (opts.purgeError ? failure('purge boom') : [])],
  // resetSecret's authorization check: a DeviceAttestations row for (uuid, deviceUUIDHash).
  [/SELECT 1 FROM "DeviceAttestations" WHERE "uuid" = \$1 AND "deviceUUIDHash" = \$2/i,
    () => rows(opts.attestedRow)],
  // Joining gate, case 1: the presenting device already has a row under this uuid.
  // Also answers HARD-4/5's presenter probe — both sides match on the hash.
  [/SELECT 1 FROM "DeviceAttestations"[\s\S]*"deviceUUIDHash"/i, () => rows(opts.ownRow)],
  // HARD-4/5's first probe: the uuid carries any attestation row at all. Must
  // precede the gate-case-4 probe below — that one matches every
  // DeviceAttestations SELECT and would shadow this rule.
  [/SELECT 1 FROM "DeviceAttestations" WHERE LOWER\("uuid"\)/i, () => rows(opts.uuidAttested)],
  // registerSecret's attached-device guard: does this uuid ALREADY carry an
  // identity? Distinct fixture (opts.boundSecrets) — the generic nick/uuid
  // lookup below must not answer it. Precedes the generic rule, whose
  // FROM "Secrets" pattern would otherwise shadow it.
  [/SELECT 1 FROM "Secrets" WHERE "uuid" = \$1/i, () => rows(opts.boundSecrets)],
  // Joining gate, case 2: the identity is registered (Secrets row for the uuid).
  // Also answers registerSecret's nickName lookup with the same fixture.
  [/FROM "Secrets"/i, () => opts.registered ?? []],
  // registerSecret fresh-registration insert: echo back a Secrets-shaped row so
  // the controller's plainToClass has something to map.
  [/INSERT INTO "Secrets"/i,
    (ctx) => [{ uuid: ctx.params[0], nickName: ctx.params[1], secret: ctx.params[2], createdAt: ctx.params[3], updatedAt: ctx.params[3] }]],
  // resetSecret's forgotten-secret UPDATE: echoes the stored row's uuid/nick with
  // the new hash, so the returned Secret is the updated row (RST happy path).
  [/UPDATE "Secrets"[\s\S]*RETURNING/i,
    (ctx) => [{ uuid: ctx.params[2], nickName: ctx.params[3], secret: ctx.params[0], updatedAt: ctx.params[1] }]],
  // Join-grant write (registerSecret join branch) and consume (recordDeviceAttestation).
  [/INSERT INTO "DeviceJoinGrants"/i, () => []],
  [/DELETE FROM "DeviceJoinGrants"/i, () => (opts.joinGrantDeleteError ? failure('grant delete boom') : [])],
  // Gate case 2's grant lookup. The stub emulates the SQL TTL predicate: a row
  // comes back only when the test says a LIVE grant exists — an expired grant is
  // exactly "no row matches expiresAt > now", which Postgres answers as [].
  [/SELECT 1 FROM "DeviceJoinGrants"/i, () => rows(opts.joinGrant)],
  // HARD-2's anonymous-uuid footprint probe: photos exist for this uuid.
  // Photos.uuid is a native uuid column — the probe compares with $1::uuid, never LOWER().
  [/SELECT 1 FROM "Photos" WHERE "uuid" = \$1::uuid/i, () => rows(opts.hasPhotos)],
  // Joining gate, case 4: any attestation row exists for this uuid.
  [/SELECT 1 FROM "DeviceAttestations"/i, () => rows(opts.anyAttested)],
  [/DELETE FROM "DeviceAttestations"/i, () => (opts.trimError ? failure('trim boom') : [])],
  [/INSERT INTO "DeviceAttestations"/i, () => []]
]

// Installs the table-driven query handler over an existing createPatchRecorder.
// Returns the recorded statements (`sql`) so tests can prove what ran and what
// did not.
function installStubbedQuery (patch, psql, sql, opts) {
  const rules = stubRules(opts)
  patch(psql, 'connect', async () => {})
  patch(psql, 'clean', async () => {})
  patch(psql, 'query', async (statement, params) => {
    sql.push({ statement, params })
    for (const [regex, handler] of rules) {
      if (regex.test(statement)) return { rows: handler({ statement, params }) }
    }
    return { rows: [] }
  })
  return sql
}

const wroteRecord = (sql) =>
  sql.some(({ statement }) => /INSERT INTO "DeviceAttestations"/i.test(statement))

const refundCount = (sql) =>
  sql.filter(({ statement }) => /SET "consumedAt" = NULL/i.test(statement)).length

// Every write shape a controller could emit — used to prove a refusal wrote nothing.
const anyWrite = (sql) =>
  sql.some(({ statement }) => /^(INSERT|UPDATE|DELETE)/i.test(statement.trim()))

module.exports = {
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
}
