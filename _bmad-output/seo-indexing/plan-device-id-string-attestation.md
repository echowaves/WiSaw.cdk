---
title: 'deviceIdString attestation: per-device unique key, credential-gated joining, per-device revoke'
type: feature
ticket: ''
created: '2026-12-09'
status: in-review
baseline_revision: 'WiSaw.cdk@a86eacc; WiSaw@b3f6f953'
route: full
route_source: auto
risk: high
review: quick
review_source: pinned
lenses_ran: ['quick']
review_loop_iteration: 0
context:
  - _bmad-output/seo-indexing/walkthrough-device-attestation-verify/walkthrough-device-attestation-verify.md
  - .github/instructions/graphql-operations.instructions.md
  - .github/instructions/db-migrations.instructions.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Success signal:** a first device attests anonymously at launch; a second device can attest under an existing uuid only by presenting that uuid's registered nick+secret; a stranger who knows a public uuid can neither overwrite, join, nor delete another device's attestation row; both repos' tests prove the gate.

**Problem:** `DeviceAttestations` is keyed on `(uuid, platform)` while uuids are public bearer ids — any caller can supersede/join/delete rows under a known uuid, and same-platform devices of one identity overwrite each other (stranding). The earlier autofix that declared this argument was reverted (`3fde6b7`/`31b7033`) so PR #19 deploys as pure additive attestation; this change implements the argument for real, under its final name.

**Approach:** implement the locked Block 8 model with the final naming (user clarification 2026-12-09): `deviceIdString` is a random string minted once on first app open, stored in SecureStore, and never changes on that device — it is the only identifier bound to the native attestation proof. It becomes the unique key of `DeviceAttestations` (SHA-256-hashed server-side); uuid/platform become stored attributes updated on re-attestation; a four-case joining gate (nick+secret required only when joining an existing identity — they carry the uuid between devices, they do not identify the device); per-device revoke; cap N=3 rows per (uuid, platform). Scope is attestation *initialization* across front and backend only — validating requests against recorded attestations is a separate later initiative.

## Boundaries & Constraints

**Always:**
- deviceIdString is never logged and never stored unhashed — server stores `_hash` (SHA-256 hex) only; challenge rows store the presenting deviceIdString's hash.
- Anonymous first use stays credential-free: a uuid with no attestation rows and no `Secrets` row attests without nickName/secret.
- recordDeviceAttestation keeps its true-or-error contract; infra failures still refund the nonce; proof rejections keep it consumed.
- GraphQL four-file rule: schema + controllers + dispatcher `getArgs` + resolver entries move together in one change.
- Both attestation migrations are UNRELEASED — amend them in place, no new migration files.
- `updateSecret` (nick+secret rotation) does not touch attestations: no revoke, no record clear.
- Decision 2026-12-09 (option A): the client persists nickName+secret in SecureStore after a successful register/update; launch-time attestation attaches the stored credentials whenever both are present, so GATE-2 self-heals on next launch with no user action and no stuck state.

**Never:**
- No change to createPhoto or any non-attestation API surface.
- No rotation of deviceIdString and no server-side reset/rotation endpoint — it never changes on that device.
- No auth-mode change (Cognito etc.), no SSM move of the GCP service-account JSON, no node-app-attest/runtime version changes (NODEJS_24_X stays; decision note goes in the PR body).
- No assertion-binding trust rules (which row wins at assertion time) — that epic owns them.

## I/O & Edge-Case Matrix

| ID | Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----|----------|--------------|---------------------------|----------------|
| GATE-1 | Original device re-attests | row exists for (deviceIdStringHash, uuid) | challenge + record allowed, no credentials | — |
| GATE-2 | New device joins registered uuid | no row for the presenting deviceIdString; `Secrets` row exists; nickName+secret match stored hash | allowed | mismatch → error; no challenge minted / no record |
| GATE-3 | Fresh anonymous identity | no attestation rows and no `Secrets` row for uuid | allowed without credentials | — |
| GATE-4 | Joining an unregistered-but-attested uuid | attestation rows exist, no `Secrets` row, no row for presenting secret | rejected at challenge AND record | generic error; nothing written |
| GATE-5 | TOCTOU: identity registered between challenge and record | challenge issued under GATE-3; `Secrets` row exists by record time | record rejected unless credentials now presented | proof-rejection semantics (nonce stays consumed) |
| BIND-1 | Redemption bound to presenting device | record's deviceIdString hash ≠ challenge row's stored hash | consume fails — nonce survives for the real device | 'Unknown, expired, or already-used attestation nonce' |
| CAP-1 | Cap trim at record time | 4th+ distinct deviceIdString records under one (uuid, platform) | upsert lands; oldest rows beyond N=3 deleted in the same record call | trim failure fails the record |
| REVOKE-1 | Per-device revoke | (uuid, platform, deviceIdString) of an existing row | only that row deleted; true | — |
| REVOKE-2 | Stranger DoS attempt | stranger knows victim uuid, not its deviceIdString | 0 rows deleted; victim's attestation intact | returns true (idempotent shape unchanged) |
| ROT-1 | uuid rotation on same device | device re-attests under a new uuid | existing row's uuid/platform attributes updated — no new row | — |
| FMT-1 | Malformed input | empty/oversized deviceIdString, bad uuid, bad platform | rejected before any write / before nonce consumption | generic error |

</frozen-after-approval>

## Code Map

**WiSaw.cdk (server):**
- `graphql/schema.graphql` (~:548-572) — the three attestation mutations; add `deviceIdString: String!` to all three, optional `nickName: String` / `secret: String` on challenge+record only; rewrite the revoke comment (per-device semantics).
- `migrations/20261206120001-create-device-attestations.js` — unreleased, amend in place: add `deviceIdStringHash TEXT NOT NULL`; replace unique key `uq_DeviceAttestations_uuid_platform` with a unique key on `deviceIdStringHash`; add non-unique index on (uuid, platform); update the header comment.
- `migrations/20261206120002-create-attestation-challenges.js` — unreleased, amend in place: add `deviceIdStringHash TEXT NOT NULL`.
- `lambda-fns/controllers/secrets/_hash.ts` — `_hash` (SHA-256 hex), reused for deviceIdString.
- `lambda-fns/controllers/attestation/_attestation.ts` — shared constants/helpers (already imports psql); add cap constant N=3, deviceIdString length bound, and the joining-gate helper shared by both controllers.
- `lambda-fns/controllers/attestation/getChallenge.ts` — gains deviceIdString + optional credentials; runs the gate before minting; stores the deviceIdString's hash in the challenge row.
- `lambda-fns/controllers/attestation/recordDeviceAttestation.ts` — `consumeChallenge` binds on deviceIdStringHash too; re-runs the gate after consume (GATE-5); upsert keyed on `deviceIdStringHash` with DO UPDATE of uuid/platform/keyId/publicKey/environment/attestedAt; then trims to N=3 per (uuid, platform).
- `lambda-fns/controllers/attestation/revokeDeviceAttestation.ts` — DELETE WHERE uuid AND platform AND deviceIdStringHash all match.
- `lambda-fns/index.ts` (:268-279) — handler `getArgs` for the three mutations gain the new args, in controller signature order. Imports (:78-80) unchanged.
- `lib/resources/resolvers.ts` (:65-67) — entries unchanged (field names identical).
- `tests/device-attestation.js` — 37 cases; existing calls gain the new args; add gate×4, GATE-5, BIND-1, CAP-1, REVOKE-1/2, ROT-1, FMT-1 cases plus Google-path stubbed-fetch tests (valid round-trip; non-JSON body → AttestationInfraError pins refund; 4xx JSON → infra; malformed SA JSON → unparseable).
- `AGENTS.md` — attestation bullet: correct to per-device revoke `(uuid, platform, deviceIdString)`, called on register-with-different-uuid and reset only (update does not touch attestations).

**WiSaw (client):**
- `src/consts.js` — add `DEVICE_ID_STRING_KEY = 'wisaw_device_id_string'` and `SECRET_KEY = 'wisaw_secret'`.
- `src/utils/deviceAttestation.js` — gql docs gain deviceIdString on all three mutations + optional nickName/secret on challenge+record; `ensureDeviceIdString()` mints once (expo-crypto random bytes → hex, SecureStore, beside uuid); fetchChallenge/recordOnServer pass it; a stored-credentials reader attaches persisted nickName+secret to challenge+record when both are present (option A).
- `src/screens/Secret/reducer.js` — `revokeAttestation(uuid, platform, deviceIdString)` per-device; `registerSecret`: per-device revoke of previous uuid, keep `clearAttestationRecord`, persist the secret (new storeSecret); `updateSecret`: remove `clearAttestationRecord` and its comment, persist the new secret; `resetSecret`: per-device revoke, delete UUID/NICK_NAME/SECRET/ATTESTATION_RECORD keys, do NOT delete DEVICE_ID_STRING_KEY or ATTESTATION_KEY_ID_KEY.
- `app/_layout.tsx` (:207/:221) — call sites stay compatible; no change expected.
- Tests: `src/utils/__tests__/deviceAttestation.test.js`, `src/screens/Secret/__tests__/secretAttestation.test.js`, `resetSecret.test.js` — update gql variables and revoke expectations.

## Tasks & Acceptance

**Execution:**
- [x] `migrations/20261206120001-create-device-attestations.js`, `migrations/20261206120002-create-attestation-challenges.js` -- amend in place: deviceIdStringHash columns, unique-key move, (uuid, platform) index -- unreleased migrations take the final shape with no backfill
- [x] `graphql/schema.graphql` -- add deviceIdString to all three mutations, optional nickName/secret on challenge+record, rewrite comments -- four-file rule, schema first
- [x] `lambda-fns/controllers/attestation/_attestation.ts` -- cap constant, deviceIdString bound, shared joining-gate helper -- both controllers need identical gate semantics
- [x] `lambda-fns/controllers/attestation/getChallenge.ts` -- gate before mint, store deviceIdString hash on challenge row -- GATE-1..4, BIND-1 issuance side
- [x] `lambda-fns/controllers/attestation/recordDeviceAttestation.ts` -- consume binding, gate re-run, upsert key change, cap trim -- GATE-5, ROT-1, CAP-1
- [x] `lambda-fns/controllers/attestation/revokeDeviceAttestation.ts` -- per-device delete -- REVOKE-1/2
- [x] `lambda-fns/index.ts` -- three handler getArgs entries -- dispatcher must forward the new args or they silently arrive undefined
- [x] `tests/device-attestation.js` -- update existing cases, add matrix cases + Google-path stubbed-fetch tests -- pins the cross-repo contract
- [x] `AGENTS.md` -- correct attestation bullet semantics -- stale docs mislead the next agent
- [x] `src/consts.js`, `src/utils/deviceAttestation.js` (WiSaw) -- deviceIdString mint/store, gql docs, pass-throughs, immediate-attest entry -- client half of the wire contract
- [x] `src/screens/Secret/reducer.js` (WiSaw) -- persist secret on register/update, per-device revoke call sites, updateSecret stops clearing records -- Block 8 reset-semantics correction + option A credential persistence
- [x] WiSaw test files (three) -- update variables/revoke expectations, cover deviceIdString mint-once -- keeps the mocked-gqlClient suite honest
- [x] BMad records -- commit WiSaw's uncommitted paired-plan decision append; update `deferred-work.md` pointer to point at this plan as implementation -- both repos' records stay truthful

**Acceptance Criteria:**
- GATE-3: WHEN a device with no prior row requests a challenge for a uuid with no attestation rows and no registration, the system shall issue a nonce without requiring credentials.
- GATE-1: WHEN the presenting deviceIdString already has a row under the presented uuid, the system shall allow challenge and record without credentials.
- GATE-2: WHEN a `Secrets` row exists for the uuid and the presenting deviceIdString has no row under it, the system shall require nickName+secret matching the stored identity before issuing or recording.
- GATE-4: WHEN attestation rows exist for a uuid with no registration and the presenting deviceIdString has no row under it, the system shall reject at challenge and again at record.
- GATE-5: WHEN a `Secrets` row appears between challenge issuance and record redemption, the system shall reject the record unless credentials are presented with it.
- BIND-1: WHEN recordDeviceAttestation redeems a nonce, the system shall verify the presented deviceIdString's hash against the challenge row before consuming.
- CAP-1: WHEN a record upserts a row, the system shall leave at most 3 rows per (uuid, platform), deleting the oldest beyond.
- REVOKE-1: WHEN revokeDeviceAttestation is called with (uuid, platform, deviceIdString), the system shall delete only rows matching all three and return true idempotently.
- ROT-1: WHEN a device re-attests under a different uuid, the system shall update its existing row's uuid/platform attributes rather than inserting a new row.
- CLIENT-1: WHEN the app launches, it shall mint a random deviceIdString once, persist it in SecureStore, and send it on all three attestation mutations for the installation's lifetime without rotating it.
- CLIENT-2: WHEN registerSecret succeeds with a different uuid, the client shall per-device-revoke the previous uuid, persist the secret in SecureStore, and clear the local record so the next launch re-attests under the new uuid with stored credentials (GATE-2).
- CLIENT-3: WHEN both nickName and secret are present in SecureStore at launch, the client shall attach them to getAttestationChallenge and recordDeviceAttestation; when either is absent, it shall send neither.

## Implementation Notes

- Implemented directly in the main session (two subagent dispatches failed: first truncated with zero work on disk, second cancelled after 0 turns) — step-03 fallback path.
- `assertValidDeviceIdString` lives in `_attestation.ts`; gate helper `assertAttestationJoiningAllowed` runs at both challenge and record; a record-time gate reject propagates the gate's own error (outside the verify try/catch) with no refund — proof-rejection semantics.
- Cap trim is upsert + separate DELETE (ctid, OFFSET 3); a failing trim fails the whole record call (tested: `trimError`).
- Dispatcher `AppSyncEvent.arguments` interface gained `deviceIdString: string`; optional nickName/secret forwarded as `?? null`.
- Client: `getStoredDeviceIdString` is exported for the reducer's per-device revoke; `revokeAttestation(uuid)` now reads platform + deviceIdString internally and no-ops if either is absent (keeps the required-arg contract honest).
- Client tests: jest needs `--watchman=false` in this environment (sandbox blocks watchman state path).
- Pre-existing failure confirmed on baseline (stash test): WiSaw `queueWriteLock.test.js` fails at b3f6f953 too — not a regression.
- tsc clean; ts-standard could not run (sandbox blocks its cache dir ~/.cache/ts-standard) — style follows existing files; user can run `npm run lint`.
- `db-migrations.instructions.md` "Documented exceptions" updated for the new natural key (uq_DeviceAttestations_deviceIdStringHash + idx on uuid/platform).

## Plan Change Log

(empty)

## Review Triage Log

Quick lens (single context-free subagent), 3 findings:

1. WiSaw `AGENTS.md` bmad:context attestation bullet still describes the pre-deviceIdString model — **medium**, defer (mandated route: the fix edits an agent-context file). Evidence: `../WiSaw/AGENTS.md` L52 reads "every secret set/reset resets it … clears the local record on all three paths and resetSecret calls the backend's `revokeDeviceAttestation`" — contradicts the built reducer (only registerSecret-with-uuid-change and resetSecret clear/revoke; updateSecret rotation keeps the record; revoke is per-device via (uuid, platform, deviceIdStringHash)). A future agent editing the attestation code will trust the stale invariant. Entry appended to `_bmad-output/seo-indexing/deferred-work.md`.
2. Legacy paired plan `../WiSaw/_bmad-output/initiative-feed-targeting-from-lists/plan-attestation-reset-on-secret-change.md` (frontmatter `status: built`) has two acceptance criteria now unmet in text with no supersession marker — **medium**, patch. Evidence: AC "WHEN registerSecret or updateSecret succeeds … ATTESTATION_RECORD_KEY shall be deleted" and AC "revokeDeviceAttestation … delete all DeviceAttestations rows for that uuid" both describe the old model; the appended 2026-12-09 decision record explains the new model but never marks those ACs superseded, so a reader of a built-status record is misdirected into "fixing" shipped code back to the old behavior. Patch: supersession note added to that decision record (the remaining three ACs still hold).
3. Two comments assert the deviceIdString "never leaves the device" — **low**, patch (kept: the fix is a direct rewording, no complexity added). Evidence: `migrations/20261206120001-create-device-attestations.js` L14-15 and `_attestation.ts` L43-44; the raw string crosses the wire on all three mutations (schema `deviceIdString: String!` args), so the claim is false as written. The true invariants — never logged, never stored unhashed server-side — hold. Patch: both comments reworded to the true invariants.

## Design Notes

- **Cap trim is two statements, not one CTE.** Postgres data-modifying CTEs all run against the pre-statement snapshot, so a single `WITH` cannot delete rows based on its own upsert's effect. Do the upsert, then `DELETE ... WHERE ctid IN (SELECT ctid FROM "DeviceAttestations" WHERE "uuid"=$1 AND "platform"=$2 ORDER BY "attestedAt" DESC OFFSET 3)`. A concurrent record can transiently overshoot N; the next record for that pair trims again — bounded, self-healing, same accepted-residual class as cap-exhaustion.
- **deviceIdString format.** Client mints 32 random bytes (expo-crypto `getRandomBytesAsync`) → 64-char hex string. Server validates non-empty and ≤128 chars before hashing; the stored column is fixed-length SHA-256 hex regardless.
- **Gate case-2 verification** queries `SELECT "nickName","secret" FROM "Secrets" WHERE "uuid" = $1` (client uuids are lowercase v4; attestation code lowercases consistently, matching `_assertHasSecret`'s raw comparison) and requires both nickName equality (case-insensitive — register stores `toLowerCase()`) and `_hash(secret)` equality.
- **Gate runs twice** (challenge + record) because state can change between the calls; a record-time reject keeps the nonce consumed (proof-rejection semantics), so a GATE-4/GATE-5 rejection never leaves a redeemable nonce behind.
- **updateSecret client change is a deletion**: drop `clearAttestationRecord()` and its comment — nick+secret rotation doesn't touch attestations under per-device deviceIdString, and the skip check stays valid (same uuid).

## Verification

**Commands:**
- `npx mocha --exit --require @babel/register tests/device-attestation.js` (WiSaw.cdk) -- expected: all cases pass, incl. new gate/cap/revoke/binding/Google-path cases
- `npm test` (WiSaw.cdk) -- expected: only the 6 known pre-existing failures (5 getSeasonBoundaries + edge-detail-truthfulness #18)
- `npx jest src/utils/__tests__/deviceAttestation.test.js src/screens/Secret/__tests__` (WiSaw) -- expected: pass after variable/revoke updates
- `node -e "require('@babel/register'); require('./migrations/20261206120001-create-device-attestations.js')"` style parse check on both amended migrations -- expected: no syntax error

**Manual checks (if no CLI):**
- `cdk synth` needs local `.env.test`; the resolver Lambda must still pass `LambdaEdgeEnvironmentVariablesNotAllowed`-free synth — verify via `DEPLOY_ENV=test npx cdk synth` only if the user runs it (AWS-mutating commands are off-limits here; synth is read-only but requires the user's env file).
