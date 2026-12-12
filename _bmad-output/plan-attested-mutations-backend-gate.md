---
title: 'Attested mutations — backend gate (WiSaw.cdk half of epic-attestation-gate)'
type: feature
ticket: ''
created: '2026-12-12'
status: built
baseline_revision: 'WiSaw.cdk 23433cb'
route: 'full'
route_source: 'auto'
risk: 'high'
review: 'pending'
review_source: ''
lenses_ran: []
review_loop_iteration: 0
context:
  - _bmad-output/initiative-attested-mutations/tickets/epic-attestation-gate/tickets/spike-settled-per-mutation-proof-mechanism.md
  - _bmad-output/initiative-attested-mutations/tickets/epic-attestation-gate/tickets/story-backend-enforces-the-gate-on-every-gated-mutation.md
---

<!-- Backend half of WiSaw/_bmad-output/initiative-attested-mutations/tickets/epic-attestation-gate/.
The authoritative contract is the app repo's accepted design record
(WiSaw/_bmad-output/initiative-attested-mutations/tickets/epic-attestation-gate/design-per-mutation-proof-mechanism.md,
spike 1, Option B accepted by the user 2026-12-12) and the story's Requirements matrix. This file is the
WiSaw.cdk repo-local execution record, per the cross-repo rule in the app AGENTS.md bmad:context block.
Driven from the WiSaw session under the 2026-12-11 user authorization (same precedent as
plan-attestation-reset-on-secret-change.md). -->

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Every state-changing GraphQL mutation is applied on API_KEY + client-claimed uuid alone.
A stolen key or tampered fork can post, delete, comment, join, and register as any identity. Launch
attestation proves devices at launch but nothing checks the proof at mutation time — the boundary the
join-and-gated-reset plan explicitly deferred ("No per-mutation deviceUUID enforcement — next
initiative").

**Approach (design record, spike 1, Option B accepted 2026-12-12):** every gated mutation carries the
device's SecureStore-held `deviceUUID` as a new argument; a single backend guard verifies a live
`DeviceAttestations` row binding that device (SHA-256 hash, the table's natural key) to the mutation's
acting `uuid` — the exact row-check pattern the shipped `resetSecret` gate already uses — before the
resolver runs. No matching row → the GraphQL error `Device attestation required` (the distinguishable
error of INV-3). The guard is one shared helper, not per-controller copies.

## Boundaries & Constraints

**Always:**
- Gate scope decided with the user 2026-12-12 (two renegotiations, see Plan Change Log): of the 36
  mutations, 30 are gated. The exempt six are `revokeDeviceAttestation` (user's escape-hatch
  decision), `getAttestationChallenge` + `recordDeviceAttestation` (bootstrap circularity — a device
  needs them to ever obtain a row), `_notifyPhotoUploadComplete` (server-internal trigger, no uuid
  argument exists), and `registerSecret` + `verifyIdentity` (identity-acquisition paths — their join
  grant / vouch is how a device GETS its row or vouch; nickName+secret credentials are the barrier
  until then). `deleteFriendship` gains the missing `uuid: String!` argument (user: bug — every
  mutation takes uuid) and is gated.
- The guard is invoked at one point — the dispatcher in `lambda-fns/index.ts` — so no resolver's
  signature, arguments, or payload changes; resolvers keep their existing `getArgs` contracts.
- `DeviceAttestations.deviceUUIDHash` stays the only device identifier stored; raw deviceUUID never
  logged; `_hash`/SHA-256 rules unchanged.
- `psql.connect()` inside `try` with `finally { await psql.clean() }` — the BE-1 hygiene idiom.
- Max cyclomatic complexity 8; extract helpers, return early.
- Existing attestation suites (70+ cases in `tests/device-attestation.js`) pass untouched.
- Branch `feat/attested-mutations` in both repos; this file records the WiSaw.cdk half.

**Never:**
- No change to challenge TTL, nonce single-use semantics, join-grant behaviour, or
  `assertAttestationJoiningAllowed` cases 1–4 (INV-5).
- No schema change to any mutation's existing arguments or payloads — only the additive optional
  `deviceUUID: String` argument on gated mutations.
- No deploy (`cdk deploy`, AppSync push) — user-owned.
- No new table, TTL, or token — Option C (session ticket) stays the deferred hardening layer.

</frozen-after-approval>

## Code Map

- `lambda-fns/controllers/attestation/_gate.ts` (new) — `assertMutationAttested(uuid, deviceUUID)`:
  shape-check, hash, live-row SELECT (the reset.ts pattern), throw `Device attestation required`.
- `lambda-fns/index.ts` — `mutationHandlers` gains a per-entry `gated: boolean` flag; `exports.main`
  runs the guard for gated handlers before `handler.resolver(...)`. `AppSyncEvent.arguments` gains
  optional `deviceUUID` (already declared as required for attestation ops — keep, gate reads it).
- `graphql/schema.graphql` — `deviceUUID: String` added to the 31 gated mutations (additive, optional
  at schema level; absence is a proofless request the guard rejects per E01-REQ-04).
- `lib/resources/resolvers.ts` — untouched (no new resolver entries; arguments are additive).
- `tests/mutation-attestation-gate.js` (new) — guard unit cases + dispatcher integration + wiring pins
  (the four-file rule idiom used by `tests/device-attestation.js`).
- Reference patterns: `controllers/secrets/reset.ts` (row check + error idiom),
  `controllers/attestation/_attestation.ts` (`attestContext` shape-check preamble),
  `tests/helpers/attestationTestUtils.js` (stub installer rules — the gate's SELECT matches the
  existing `SELECT 1 FROM "DeviceAttestations"` rule).

## Tasks & Acceptance

- Final gated set (30): createContactForm, createAbuseReport, createPhoto, watchPhoto, unwatchPhoto,
  deletePhoto, createComment, deleteComment, updateSecret, resetSecret, createFriendship,
  acceptFriendshipRequest, deleteFriendship, deleteWave, createWave, updateWave, removePhotoFromWave,
  autoGroupPhotosIntoWaves, addPhotoToWave, mergeWaves, createWaveInvite, revokeWaveInvite,
  joinWaveByInvite, joinOpenWave, assignFacilitator, removeFacilitator, removeUserFromWave,
  reportWavePhoto, dismissWaveReport, banUserFromWave. (resetSecret already carries
  `deviceUUID: String!`; the other 29 gain `deviceUUID: String`.)

**Execution:**
- [x] `lambda-fns/controllers/attestation/_gate.ts` — implemented: `MUTATION_ATTESTATION_ERROR`,
  `UNGATED_MUTATIONS` (the six), `isMutationGated`, `assertMutationAttested(uuid, deviceUUID)`;
  shape failures on either uuid collapse into the same distinguishable error (no half-probe
  oracle); `psql.connect()` in try / `finally clean()` — rationale: E01-REQ-01/02/04
- [x] `lambda-fns/index.ts` — dispatcher: gate runs inside `exports.main`'s traceWrap for every
  mutation-handler field that `isMutationGated` accepts, before `handler.resolver(...)`, reading
  `event.arguments?.uuid` / `event.arguments?.deviceUUID` (getArgs untouched) — rationale: single
  enforcement point
- [x] `graphql/schema.graphql` — `deviceUUID: String` added to the 29 gated mutations missing it +
  one comment block on `type Mutation` explaining the gate and the six exemptions; `uuid: String!`
  added to `deleteFriendship` (bug fix, user decision 2026-12-12) — rationale: E01-REQ-01 wiring
- [x] `lambda-fns/controllers/friendships/delete.ts` + index getArgs — `deleteFriendship` accepts and
  shape-validates `uuid`; delete semantics unchanged (membership ownership enforcement is a separate
  concern — follow-up) — rationale: bug fix per user
- [x] `tests/mutation-attestation-gate.js` — 12 cases: guard accept/reject/shape/hygiene units
  (probe params pinned to `[normalizedUuid, sha256hex(deviceUUID)]`), exemption-set pin, dispatcher
  wiring pins (gate-before-resolver ordering, 30/36 schema split pinned against the live schema,
  deleteFriendship fix, getArgs-untouched) — rationale: the story's verification matrix
- [x] Verification runs: targeted mocha 12/12; `tests/device-attestation.js` 101/101 untouched
  (INV-5/E01-REQ-07); full `npm test` 542 passing / 6 failing — the six are the recorded baseline
  (5 getSeasonBoundaries TZ + 1 edge-detail-truthfulness); `npx tsc --noEmit` reports one error
  (`recordDeviceAttestation.ts:109`) that reproduces identically at baseline with all changes
  stashed — pre-existing, not introduced — rationale: Done-when

**Acceptance Criteria:**
- E01-REQ-01: WHEN any of the 31 gated mutations arrives without a matching live row, THEN the
  backend rejects before the resolver runs and records no write.
- E01-REQ-02: WHEN the presented `deviceUUID` hashes to a row bound to a different `uuid`, THEN the
  gate rejects (the row check binds both).
- E01-REQ-04: IF the gate rejects, THEN the GraphQL error message is `Device attestation required` —
  distinct from every ordinary failure message.
- E01-REQ-05: WHEN an attested device presents its `deviceUUID`, THEN the gate passes and the
  resolver runs unchanged.
- E01-REQ-06: `revokeDeviceAttestation` is never gated (pinned against the exemption set).
- E01-REQ-07: the shipped attestation/secrets suites pass with zero edits.

## Implementation Notes

- 2026-12-12: scope renegotiated with the user before building — the literal "all mutations" boundary
  cannot cover `getAttestationChallenge`/`recordDeviceAttestation` (circular: gating them bricks
  first-attest, the 2026-12-11 outage shape) or `_notifyPhotoUploadComplete` (no uuid argument
  exists). User confirmed 31 gated / 4 exempt; recorded here as the Plan Change Log entry.
- Design decision: optional at schema level (`String`, not `String!`) so the additive-change rule and
  old clients holding over survive the deploy ordering question E03 owns; the guard treats absence as
  proofless (reject), which is the hard-fail decision of 2026-12-11.
- The guard reads `event.arguments` directly (uuid + deviceUUID) rather than growing 31 `getArgs`
  signatures — resolver contracts stay byte-compatible (INV-5, E01-REQ-07).
- 2026-12-12 (implementation): the gate's probe SQL is byte-identical to `resetSecret`'s, so the
  existing psql-stub rule for that probe (`opts.attestedRow`) answers it — the new suite reuses the
  rule instead of adding one. `deleteFriendship`'s membership-ownership gap (any caller knowing a
  friendshipUuid could delete it, pre-existing) is recorded as a follow-up, not fixed here.
- 2026-12-12 (verification): full-suite baseline re-confirmed at 6 known failures; the `tsc` error
  at `recordDeviceAttestation.ts:109` is baseline (reproduced via `git stash`), left as-is per
  policy (no unrelated fixes).

## Plan Change Log

- 2026-12-12: gate scope 31/35 instead of "all mutations" — user decision at build start (see
  Implementation Notes); design record and story unchanged (their wording already scopes to
  "state-changing mutation except revokeDeviceAttestation"; the other two exemptions are recorded here
  and in the app-side initiative memlog).
- 2026-12-12: second renegotiation before building — `registerSecret` and `verifyIdentity` join the
  exemption set (a live-row gate on them would reject every registration/join and brick the
  migration path; their credential barriers stand until the row exists), and `deleteFriendship` gains
  the missing `uuid: String!` argument as a bug fix (user: all mutations must take uuid) and is gated.
  Final: 30 gated / 6 exempt of 36. App-side consequence recorded for epic-app-attaches-proofs:
  `friends_helper.js` must send `uuid` (and then `deviceUUID`) or its delete calls break once this
  deploys — deploy ordering is epic 3's.
- 2026-12-12: dispatcher integration is pinned by source-text assertions, not by importing
  `lambda-fns/index.ts` under ts-node (the import fails to transpile — pre-existing repo constraint;
  the existing suite pins dispatcher wiring the same way). The gate decision
  (`isMutationGated`, `UNGATED_MUTATIONS`) lives in `_gate.ts` so it is unit-testable directly.

## Review Triage Log

## Verification

**Commands:**
- `npx mocha --exit --require @babel/register tests/mutation-attestation-gate.js` — expected: all guard/dispatcher/wiring cases pass
- `npx mocha --exit --require @babel/register tests/device-attestation.js` — expected: unchanged, all pass (INV-5)
- `npx tsc --noEmit` — expected: clean