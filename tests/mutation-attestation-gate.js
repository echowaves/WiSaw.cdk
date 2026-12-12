/* eslint-env node */
/* global require, describe, it, beforeEach, afterEach, console */

// Per-mutation attestation gate (epic-attestation-gate, story 1.2). Option B design record
// (accepted 2026-12-12): every gated mutation must present a deviceUUID whose SHA-256 hash
// binds to a LIVE DeviceAttestations row for the acting uuid — the shipped resetSecret row
// check, generalized to all gated resolvers through one shared guard invoked at the single
// dispatcher enforcement point.
//
// Pinned here: the guard's accept/reject contract (E01-REQ-01/02/04/05), the distinguishable
// error (INV-3), connection hygiene on every path (BE-1 idiom), the exemption set and its
// 30/36 split against the live schema (INV-1/INV-2 + the 2026-12-12 renegotiations), the
// dispatcher wiring (source-text pin — importing lambda-fns/index.ts under ts-node fails to
// transpile, a pre-existing repo constraint the existing suite works around the same way),
// and the deleteFriendship uuid bug fix.

require('ts-node/register/transpile-only')

const fs = require('fs')
const path = require('path')
const { expect } = require('chai')
const { describe, it, beforeEach, afterEach } = require('mocha')

const { createPatchRecorder } = require('./helpers/controllerTestUtils')
const {
  DEVICE_UUID_V4,
  sha256hex,
  createSqlRecorder,
  installStubbedQuery,
  anyWrite
} = require('./helpers/attestationTestUtils')

const psql = require('../lambda-fns/psql.ts').default
const gate = require('../lambda-fns/controllers/attestation/_gate.ts')
const deleteFriendship = require('../lambda-fns/controllers/friendships/delete.ts').default

const { patch, restores, clearRestores } = createPatchRecorder()

// The acting-identity fixture: a uuid-shaped identity the gate binds, independent of the
// device fixtures (the gate checks the PAIR, never either half alone).
const ACTING_UUID = '11aa22bb-33cc-44dd-88ee-99ff00001111'
const ACTING_UUID_UPPER = ACTING_UUID.toUpperCase()

function stubPsql (opts = {}) {
  const sql = createSqlRecorder()
  installStubbedQuery(patch, psql, sql, opts)
  return sql
}

// The mutations exempt from the gate (user decisions 2026-12-12, recorded in
// _bmad-output/plan-attested-mutations-backend-gate.md's Change Log).
const EXEMPT = [
  'revokeDeviceAttestation',
  'getAttestationChallenge',
  'recordDeviceAttestation',
  '_notifyPhotoUploadComplete',
  'registerSecret',
  'verifyIdentity'
]

// nosemgrep: audit.security.audit-dynamic-file-path.user-controlled-file-path
// False positive: paths use only __dirname + hardcoded relative paths, no user input.
const read = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8')

afterEach(() => {
  // LIFO: a test that re-patches a property already patched by beforeEach must
  // unwind in reverse order, or the older patch's captured value wins and the
  // stub leaks into later tests.
  for (const restore of [...restores].reverse()) restore()
  clearRestores()
})

describe('mutation attestation gate — guard unit', () => {
  it('accepts a mutation whose deviceUUID hashes to a live row for the acting uuid (E01-REQ-05)', async () => {
    const sql = stubPsql({ attestedRow: true })
    await gate.assertMutationAttested(ACTING_UUID, DEVICE_UUID_V4)
    const probe = sql.find(({ statement }) => /SELECT 1 FROM "DeviceAttestations"/i.test(statement))
    expect(probe, 'gate must run the live-row probe').to.not.be.undefined
    expect(probe.params).to.deep.equal([ACTING_UUID, sha256hex(DEVICE_UUID_V4)])
    expect(anyWrite(sql)).to.equal(false)
  })

  it('normalizes the acting uuid casing before the probe (resetSecret idiom)', async () => {
    const sql = stubPsql({ attestedRow: true })
    await gate.assertMutationAttested(ACTING_UUID_UPPER, DEVICE_UUID_V4)
    const probe = sql.find(({ statement }) => /SELECT 1 FROM "DeviceAttestations"/i.test(statement))
    expect(probe.params[0]).to.equal(ACTING_UUID)
  })

  it('rejects with the distinguishable error when no live row matches (E01-REQ-01/02, INV-3)', async () => {
    const sql = stubPsql({ attestedRow: false })
    let error
    try {
      await gate.assertMutationAttested(ACTING_UUID, DEVICE_UUID_V4)
    } catch (e) {
      error = e
    }
    expect(error, 'proofless/unattested request must be rejected').to.be.instanceOf(Error)
    expect(error.message).to.equal('Device attestation required')
    expect(error.message).to.equal(gate.MUTATION_ATTESTATION_ERROR)
    // The probe ran and saw no row — and nothing else was touched.
    expect(sql.some(({ statement }) => /SELECT 1 FROM "DeviceAttestations"/i.test(statement))).to.equal(true)
    expect(anyWrite(sql)).to.equal(false)
  })

  it('rejects a proofless request (missing or empty deviceUUID) before ANY SQL (E01-REQ-04)', async () => {
    for (const deviceUUID of [undefined, null, '']) {
      const sql = stubPsql({ attestedRow: true })
      let error
      try {
        await gate.assertMutationAttested(ACTING_UUID, deviceUUID)
      } catch (e) {
        error = e
      }
      expect(error?.message, `deviceUUID=${JSON.stringify(deviceUUID)}`).to.equal('Device attestation required')
      expect(sql, 'no probe may run for a proofless request').to.have.lengthOf(0)
    }
  })

  it('rejects malformed uuids with the SAME distinguishable error (no half-probe oracle)', async () => {
    for (const [uuid, deviceUUID] of [
      ['not-a-uuid', DEVICE_UUID_V4],
      [ACTING_UUID, 'legacy-64-hex-' + 'a'.repeat(32)],
      [undefined, DEVICE_UUID_V4]
    ]) {
      const sql = stubPsql({ attestedRow: true })
      let error
      try {
        await gate.assertMutationAttested(uuid, deviceUUID)
      } catch (e) {
        error = e
      }
      expect(error?.message).to.equal('Device attestation required')
      expect(sql, 'shape rejection must precede any DB work').to.have.lengthOf(0)
    }
  })

  it('releases the connection on the reject path too (BE-1 hygiene)', async () => {
    let cleans = 0
    patch(psql, 'connect', async () => {})
    patch(psql, 'clean', async () => { cleans += 1 })
    patch(psql, 'query', async () => ({ rows: [] }))
    let error
    try {
      await gate.assertMutationAttested(ACTING_UUID, DEVICE_UUID_V4)
    } catch (e) {
      error = e
    }
    expect(error?.message).to.equal('Device attestation required')
    expect(cleans).to.equal(1)
  })

  it('pairs connect and clean on the accept path too (BE-1 covers both paths)', async () => {
    let connects = 0
    let cleans = 0
    patch(psql, 'connect', async () => { connects += 1 })
    patch(psql, 'clean', async () => { cleans += 1 })
    patch(psql, 'query', async () => ({ rows: [{ '?column?': 1 }] }))
    await gate.assertMutationAttested(ACTING_UUID, DEVICE_UUID_V4)
    expect(connects).to.equal(1)
    expect(cleans).to.equal(1)
  })

  it('exposes the exemption set exactly as decided (INV-2 + 2026-12-12 renegotiations)', () => {
    expect([...gate.UNGATED_MUTATIONS].sort()).to.deep.equal([...EXEMPT].sort())
    expect(gate.isMutationGated('createPhoto')).to.equal(true)
    expect(gate.isMutationGated('revokeDeviceAttestation')).to.equal(false)
  })
})

describe('mutation attestation gate — dispatcher wiring', () => {
  it('guards every gated mutation at the single dispatcher enforcement point', () => {
    const index = read('../lambda-fns/index.ts')
    expect(index).to.contain("from './controllers/attestation/_gate'")
    // The gate runs inside the dispatch wrapper, before the resolver — one point, not
    // per-controller copies (the story's recorded decision).
    const main = index.match(/exports\.main = async[\s\S]*$/)?.[0]
    expect(main).to.be.a('string')
    const gateAt = main.indexOf('assertMutationAttested')
    const resolverAt = main.indexOf('handler.resolver')
    expect(gateAt).to.be.above(-1)
    expect(resolverAt).to.be.above(gateAt)
    expect(main).to.contain('isMutationGated(event.info.fieldName)')
    // Exact call text, not just substrings: a dropped `await` would leave a floating
    // promise — resolvers run unwaited and proofless mutations apply with the suite
    // green — and dropping the mutation-only condition would gate every Query.
    expect(main).to.contain('await assertMutationAttested(event.arguments?.uuid, event.arguments?.deviceUUID)')
    expect(main).to.contain('mutationHandlers[event.info.fieldName] !== undefined')
    // The guard reads the proof from event.arguments — resolver getArgs stay untouched.
    expect(main).to.contain('event.arguments?.uuid')
    expect(main).to.contain('event.arguments?.deviceUUID')
  })

  it('pins the 30/36 split: every gated schema mutation carries deviceUUID, exempt do not need it', () => {
    const schema = read('../graphql/schema.graphql')
    const mutationType = schema.match(/type Mutation \{([\s\S]*?)\n\}/)?.[0]
    expect(mutationType).to.be.a('string')

    const headers = [...mutationType.matchAll(/^  (\w+)\(/gm)].map((m) => m[1])
    expect(headers.length, 'schema Mutation count pin').to.equal(36)

    let gated = 0
    for (const name of headers) {
      // The closer anchor accepts ANY indent: 14 of the 30 gated mutations close their
      // argument list at 3-4 spaces, and a two-space-only anchor made blocks bleed into
      // neighboring mutations — a dropped deviceUUID then passed on a neighbor's line.
      const block = mutationType.match(new RegExp(`^  ${name}\\(([\\s\\S]*?)^\\s+\\)`, 'm'))?.[0] ?? ''
      if (EXEMPT.includes(name)) {
        // Exempt mutations need no deviceUUID argument (they must work without one).
        continue
      }
      gated += 1
      expect(block, `${name} must carry the proof argument`).to.contain('deviceUUID: String')
    }
    expect(gated, 'gated count pin').to.equal(30)
  })

  it('pins the dispatcher handler set against the schema Mutation set (no silent drift)', () => {
    const index = read('../lambda-fns/index.ts')
    const section = index.match(/const mutationHandlers[\s\S]*?\n\}/)?.[0]
    expect(section).to.be.a('string')
    const handlerNames = [...section.matchAll(/^  (\w+): \{/gm)].map((m) => m[1])

    const schema = read('../graphql/schema.graphql')
    const mutationType = schema.match(/type Mutation \{([\s\S]*?)\n\}/)?.[0]
    const schemaNames = [...mutationType.matchAll(/^  (\w+)\(/gm)].map((m) => m[1])

    // A schema mutation absent from mutationHandlers would never be gated at runtime
    // despite the split pin; an extra handler would be gated without a schema contract.
    expect(handlerNames.sort()).to.deep.equal([...schemaNames].sort())
  })

  it('fixes the deleteFriendship bug: uuid argument added and forwarded (2026-12-12)', () => {
    const schema = read('../graphql/schema.graphql')
    const block = schema.match(/deleteFriendship\(([\s\S]*?)\n\s+\)/)?.[0]
    expect(block).to.be.a('string')
    expect(block).to.contain('uuid: String!')
    expect(block).to.contain('friendshipUuid: String!')

    const index = read('../lambda-fns/index.ts')
    const entry = index.match(/deleteFriendship:\s*\{[\s\S]*?\}/)?.[0]
    expect(entry).to.be.a('string')
    expect(entry).to.contain('getArgs: (args) => [args.friendshipUuid, args.uuid]')
  })

  it('deleteFriendship validates the new uuid argument before touching the DB', async () => {
    const sql = stubPsql({})
    let error
    try {
      await deleteFriendship('11aa22bb-33cc-44dd-88ee-99ff00002222', 'not-a-uuid')
    } catch (e) {
      error = e
    }
    expect(error).to.be.instanceOf(Error)
    expect(error.message).to.contain('uuid')
    expect(anyWrite(sql)).to.equal(false)
  })

  it('keeps gated resolver signatures untouched — the proof rides event.arguments', () => {
    const index = read('../lambda-fns/index.ts')
    // registerSecret legitimately forwards its (pre-existing) optional deviceUUID arg;
    // every OTHER entry must be byte-compatible — the gate never grows a getArgs.
    for (const name of ['createPhoto', 'watchPhoto', 'createWave', 'banUserFromWave', 'deleteComment']) {
      const entry = index.match(new RegExp(`${name}:\\s*\\{[\\s\\S]*?\\}`))?.[0]
      expect(entry, `${name} entry`).to.be.a('string')
      expect(entry, `${name} getArgs untouched`).to.not.contain('deviceUUID')
    }
  })
})
