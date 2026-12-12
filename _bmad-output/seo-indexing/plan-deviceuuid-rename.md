---
title: 'Rename deviceIdString to deviceUUID across WiSaw.cdk and WiSaw'
type: refactor
ticket: ''
created: '2026-12-10'
status: built
baseline_revision: 'WiSaw.cdk@d44a48b; WiSaw@21c3faf8'
route: full
route_source: auto
risk: low
review: quick
review_source: pinned
lenses_ran: ['quick']
review_loop_iteration: 0
context:
  - .github/instructions/graphql-operations.instructions.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The per-device identifier added in the deviceIdString attestation build (2026-12-09) is named `deviceIdString` in both repos; the user wants the concept called `deviceUUID` everywhere — wire contract, server columns, client storage, tests, and living guidance docs.

**Approach:** Rename plus one deliberate validation upgrade. `deviceUUID` replaces `deviceIdString` at every layer in one coordinated change per repo: GraphQL schema args, controller signatures, TypeScript identifiers, SQL column `deviceIdStringHash` → `deviceUUIDHash` (migrations are unreleased — amended in place), test fixtures, SecureStore key rename on the client, living docs (AGENTS.md blocks in both repos). On top of the rename, `deviceUUID` becomes a real standard UUID: the client mints it with `uuidv4()` (the same package used for the identity uuid at `reducer.js:270`), and the server validates it with `assertValidUuid` — the same helper every other lambda uses — replacing the length-only `assertValidDeviceIdString`. The schema type stays `String!` (the schema has no UUID scalar and types every identifier field as String). Historical BMad records keep the old name and gain no rewrite.

## Boundaries & Constraints

**Always:**
- Client mints deviceUUID with `uuidv4()` — identical mechanism to the identity uuid; server validates it with `assertValidUuid(value, 'deviceUUID')` — identical helper and call shape to the other lambdas.
- Tests keep their substance: every case that passes before passes after, with name-level edits plus the validation change (fixtures mint as real UUIDs; a malformed-deviceUUID rejection case replaces the old length-bound case).
- SecureStore migration: after the app updates, the client shall still find a device's previously-minted string stored under the old key `wisaw_device_id_string` — read it, write it under the new key `wisaw_device_uuid`, delete the old key once the new write succeeds. A stored value that fails UUID-format validation client-side (pre-rename 64-hex strings on existing test installs) is discarded and a fresh uuidv4 is minted — nothing has shipped, and the string is per-device, so nothing portable is lost.
- GraphQL four-file rule stays satisfied (schema + controllers + dispatcher getArgs + resolver entries renamed together).
- Migrations remain unreleased — amend in place, no new migration files.

**Never:**
- No renaming of the identity `uuid` concept, the Secrets table, or any non-attestation surface.
- No rewrite of historical BMad records (built plans, closed walkthroughs, deferred-work entries) — they record what was named at the time.
- No UUID scalar in the schema; the wire type stays `String!` like every other uuid field.
- No new branch — all work continues on `feat/device-bound-capture` in both repos.

## I/O & Edge-Case Matrix

| ID | Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----|----------|--------------|---------------------------|----------------|
| RN-1 | Client upgrade, valid old value | stored `wisaw_device_id_string` holds a UUID-format string, new key absent | mint-once returns the OLD string, writes it to `wisaw_device_uuid`, deletes old key | read failure → mint fresh (unchanged behavior) |
| RN-2 | Client upgrade, pre-rename value | stored old key holds a 64-hex string that fails client-side UUID-format validation | value is discarded; a fresh uuidv4 is minted and stored under the new key; old key deleted | — |
| RN-3 | Fresh install after rename | neither key present | mints a new uuidv4, stores under `wisaw_device_uuid` only | — |
| RN-4 | Server validation | malformed deviceUUID (wrong length/format) on any of the three mutations | `assertValidUuid` throws before any DB work or nonce consumption (same placement as FMT-1 had) | generic error |
| RN-5 | Wire contract | old client sends `deviceIdString` to renamed schema | AppSync rejects the unknown arg / missing required `deviceUUID` — deploy order noted; no compatibility shim | — |
| RN-6 | Server SQL | challenge/attestation queries use `deviceUUIDHash` | columns and indexes renamed consistently in both migrations; tests' recorded statements match | — |
| RN-7 | Full test suites | substance preserved + validation change | cdk `tests/device-attestation.js` all green; WiSaw 3 targeted suites green; full cdk suite only the 6 known failures | — |

</frozen-after-approval>

## Code Map

- `graphql/schema.graphql` (L549–591) -- three mutation args + comments carry `deviceIdString`; rename arg and comment text.
- `lambda-fns/controllers/attestation/_attestation.ts` -- `assertValidDeviceIdString`, `ATTESTATION_DEVICE_ID_STRING_MAX_LENGTH`, comments; REPLACE the custom check with `assertValidUuid(value, 'deviceUUID')` from `lambda-fns/utilities/assertValidUuid` (import there or call at both controller sites — controllers already import it for the identity uuid; prefer calling `assertValidUuid` directly and deleting the helper + constant).
- `lambda-fns/controllers/attestation/getChallenge.ts`, `recordDeviceAttestation.ts`, `revokeDeviceAttestation.ts` -- parameter names, local vars (`deviceIdStringHash`), comments; rename together.
- `lambda-fns/index.ts` (L118, L271, L275, L279) -- `AppSyncEvent.arguments.deviceIdString` field + three `getArgs` entries.
- `migrations/20261206120001-create-device-attestations.js` (L24 col, L66–67 unique index `uq_DeviceAttestations_deviceIdStringHash` + fields array), `migrations/20261206120002-create-attestation-challenges.js` (L40 col) -- column + index rename; unreleased, in place.
- `tests/device-attestation.js` (~20 occurrences incl. fixtures `DEVICE_ID_STRING`, `OTHER_DEVICE_ID_STRING`, `sha256hex` params, test titles) -- rename identifiers/titles only; assertions unchanged in substance.
- `../WiSaw/src/consts.js` (L33–37) -- `DEVICE_ID_STRING_KEY = 'wisaw_device_id_string'` → new key name/value + comment.
- `../WiSaw/src/utils/deviceAttestation.js` -- `getStoredDeviceIdString`, `mintDeviceIdString`, `DEVICE_ID_STRING_KEY` reads/writes, GraphQL variables in the three mutation docs, comments (~22 occurrences).
- `../WiSaw/src/screens/Secret/reducer.js` (10 occurrences) -- `revokeAttestation` local var, gql variables, comments.
- `../WiSaw/src/utils/__tests__/deviceAttestation.test.js`, `src/screens/Secret/__tests__/secretAttestation.test.js`, `src/screens/Secret/__tests__/resetSecret.test.js` -- fixture names + gql doc expectations; plus the RN-1 migration case (add to deviceAttestation.test.js).
- `AGENTS.md` in both repos -- the attestation bullets describe `deviceIdString`; living guidance, rewrite to `deviceUUID`.

## Tasks & Acceptance

**Execution:**
- [x] `graphql/schema.graphql` -- rename the three mutation args to `deviceUUID: String!` and reword comments -- wire contract first, four-file rule
- [x] `lambda-fns/controllers/attestation/*.ts` + `lambda-fns/index.ts` -- rename deviceIdString → deviceUUID everywhere (params, locals, comments, `deviceUUIDHash`); delete `assertValidDeviceIdString` + its constant and call `assertValidUuid(deviceUUID, 'deviceUUID')` at the same pre-write/pre-consume sites in both controllers -- RN-4; controllers must forward the renamed args or they silently arrive undefined
- [x] `migrations/2026120612000*.js` -- rename `deviceIdStringHash` column → `deviceUUIDHash` and the unique index name in place -- unreleased migrations take the final name
- [x] `tests/device-attestation.js` -- rename fixtures/titles so fixtures mint as real UUIDs (uuidv4 shape); replace the length-bound rejection case with a malformed-uuid rejection case; keep every other assertion's substance -- RN-4, RN-7
- [x] `../WiSaw/src/consts.js` + `deviceAttestation.js` + `reducer.js` -- rename symbols/docs; mint with `uuidv4()` (already a dependency); implement RN-1/RN-2 key migration (read old key → UUID-format check client-side → carry valid value over, otherwise discard; write new key; delete old key)
- [x] `../WiSaw` test files -- rename fixtures; add the RN-1 carry-over and RN-2 discard cases -- proves the migration, the format check, and mint-once
- [x] `AGENTS.md` (WiSaw.cdk) -- rewritten; the `../WiSaw/AGENTS.md` and db-migrations.instructions.md rewrites are deferred to deferred-work.md (agent-context files, step-04 route)

**Acceptance Criteria:**
- RN-1: WHEN a device whose SecureStore holds only the old key with a valid UUID-format value runs the renamed app, the mint-once path shall return the old string and leave exactly one new-key entry on SecureStore.
- RN-2: WHEN the old key holds a pre-rename 64-hex value, the renamed app shall discard it and mint a fresh uuidv4 under the new key.
- RN-4: WHEN any attestation mutation receives a non-UUID-format deviceUUID, the server shall throw the same `assertValidUuid` error shape before any DB work or nonce consumption.
- RN-7: WHEN both repos' attestation suites run, every previously passing case shall still pass with only name-level and format-level changes.

## Implementation Notes

- 2026-12-10: The plan's chosen new SecureStore key value `wisaw_device_uuid` collided with the existing `UUID_KEY` (`consts.js:30`, the identity uuid written by registerSecret/resetSecret). Used `wisaw_device_uuid_v4` instead for `DEVICE_UUID_KEY`; RN-1/RN-2 migration mechanics unchanged. Legacy constant `LEGACY_DEVICE_ID_STRING_KEY = 'wisaw_device_id_string'` retained for the migration read.
- Verification: cdk `tests/device-attestation.js` 51/51; full `npm test` = only the 6 known pre-existing failures; WiSaw 3 targeted suites 33/33 (added RN-1 carry-over + RN-2 discard cases); `tsc --noEmit` clean; plan greps clean.
- Deviation from plan text: the length-only `assertValidDeviceIdString` was deleted and both challenge/record controllers call `assertValidUuid(deviceUUID, 'deviceUUID')` directly; malformed-UUID rejection cases (incl. legacy 64-hex) replaced the length-bound case in tests.

## Plan Change Log

## Review Triage Log

Quick lens (single context-free subagent, combined two-repo diff), 2 findings:

1. `../WiSaw/AGENTS.md` attestation bullet still stale — **medium**, defer (mandated route: fix edits an agent-context file; the staleness predates this build and is already queued in deferred-work.md from the deviceIdString build — step-04 forbids modifying existing entries and duplicates, so the rename-specific delta is recorded here and in the Implementation Notes for whoever executes the existing entry). Evidence: bullet at `../WiSaw/AGENTS.md` L52 still describes the three-paths-clear-the-record model and names the pre-rename identifiers; plan Code Map did list the file, so the exposure is this build's; verification grep scoped to `src/` cannot catch it.
2. `.github/instructions/db-migrations.instructions.md` documented-exceptions entry still names `deviceIdStringHash` / `uq_DeviceAttestations_deviceIdStringHash`, which the amended migrations renamed to `deviceUUID*` — **medium**, defer (rules file → agent-context route). Evidence: entry at L32–38 vs both migrations at HEAD; the cdk migration header cites that section as the live record, so a future agent is pointed at columns that no longer exist. Entry appended to `_bmad-output/seo-indexing/deferred-work.md` in step-04's format.

Not findings (lens verified clean): rename complete in living code; four-file rule holds; RN-4 validation placement before any DB work or nonce consumption in all three controllers; RN-1..RN-7 covering tests; SQL pins match emitted statements; no dangling deleted-helper references; client regex and server `isValidUuidFormat` agree on the mocked uuid fixtures.

## Design Notes

The SecureStore key migration (RN-1/RN-2) and the validation swap are the only non-rename behaviors.

Key migration pattern in `deviceAttestation.js`: read new key; if absent, read old key; if the old value passes a client-side UUID-format regex (`/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i` — uuidv4 shape), carry it over: write new key, then delete old key; on any miss or format failure, mint with `uuidv4()` and store under the new key. The old-key constant stays exported for the migration read and can be dropped in a later cleanup once the app has shipped.

Server validation: both controllers already import `assertValidUuid` for the identity uuid; after the rename they call `assertValidUuid(deviceUUID, 'deviceUUID')` at the same positions where `assertValidDeviceIdString` ran (after `assertValidUuid(uuid)` / platform normalization, before `_hash` and any DB work). Delete `assertValidDeviceIdString` and `ATTESTATION_DEVICE_ID_STRING_MAX_LENGTH` from `_attestation.ts` — nothing else references them. Tests replace the length-bound case with a malformed-uuid case and keep the "rejected before any write / before nonce consumption" pin.

## Verification

**Commands:**
- `npx mocha --exit --require @babel/register tests/device-attestation.js` (WiSaw.cdk) -- expected: all cases pass
- `npm test` (WiSaw.cdk) -- expected: only the 6 known pre-existing failures
- `npx jest --watchman=false src/utils/__tests__/deviceAttestation.test.js src/screens/Secret/__tests__` (WiSaw) -- expected: all pass
- `grep -rn "deviceIdString" --include="*.ts" --include="*.js" --include="*.graphql" lambda-fns graphql migrations tests lib` (WiSaw.cdk) and `grep -rn "deviceIdString\|DEVICE_ID_STRING" src` (WiSaw) -- expected: hits only in the legacy-migration references (the `LEGACY_DEVICE_ID_STRING_KEY` constant, its migration comments and tests) — no other `deviceIdString`/`DEVICE_ID_STRING` identifiers in living code (historical `_bmad-output` and node_modules excluded)

## Code Review

### 2026-12-10

**Code review complete.** 1 `decision-needed`, 3 `patch`, 2 `defer`, 7 rejected. (Full lens set run one-at-a-time: blind-hunter, edge-case-hunter, verification-gap, intent-alignment; 16 raw findings → 10 dedup'd → routed.)

- [x] [Review][Decision] KEPT AS-IS (user decision 2026-12-10) — Raw deviceUUID echoed into assertValidUuid error — helper throws `Wrong UUID format for deviceUUID: "<raw>"`, reflecting unbounded caller input into the AppSync error/log surface; the deleted length-only helper threw a value-free message. Options: (a) keep as-is; (b) wrap the three attestation call sites to rethrow a value-free message; (c) strip values inside assertValidUuid itself. Recommended: (a) keep as-is — the user's explicit instruction was to mirror how every other lambda validates uuid, and this helper is shared by the identity-uuid path; deviceUUID is a low-sensitivity per-device identifier, not a secret, and the error reaches only the operator-visible AppSync surface.
- [x] [Review][Patch] RN-1 carry-over destroyed when legacy-key delete fails; ordering untested [../WiSaw/src/utils/deviceAttestation.js:146-155 + test] — patched: delete moved to best-effort, carried value returned on write success, failure-ordering test added (commit ddf8f137).
- [x] [Review][Patch] "regenerating" log text lies in getStoredDeviceUUID / RN-1 test comment overclaims / DEVICE_UUID_V4_RE comment claims false equivalence with server check [../WiSaw/src/utils/deviceAttestation.js] — patched: three comment/log corrections (commit ddf8f137).
- [x] [Review][Patch] Plan Verification grep expectation unachievable + missing trailing newline [_bmad-output/seo-indexing/plan-deviceuuid-rename.md] — patched: corrected expected result + newline (commit c341db3).
- [x] [Review][Defer] db-migrations.instructions.md still names deviceIdStringHash/uq_...deviceIdStringHash [.github/instructions/db-migrations.instructions.md:32-38] — deferred: rules file; the build's earlier claim that its defer entry was appended was wrong, so the entry is now actually recorded in deferred-work.md (commit c341db3).
- [x] [Review][Defer] ../WiSaw/AGENTS.md attestation bullet stale [../WiSaw/AGENTS.md:52] — deferred: agent-context file, pre-dates this rename; two entries already in deferred-work.md (base + rename delta).

**Rejected:**
- R10 (amended migrations lack an applied-elsewhere guard) — false: the table has never existed in any environment; the failing DB state is impossible.
- R5 (revoke skips when only legacy key exists) — low: pre-ship the legacy key holds only 64-hex values that never keyed a revocable row; the window closes on first post-rename launch; fix would add a legacy read to the revoke path.
- R9 (no both-keys-present test) — low + transient self-healing state; fix is a new test beyond direct correction.
- R12 (RN-2 test reaches into mock internals) — low + hypothetical brittleness; rewriting would break the file's established deterministic-uuid mock pattern.
- R14 (server accepts non-v4 UUIDs) — low + the user's "same approach as other lambdas" reading accepts the general uuid shape for every uuid field; v4-only would diverge from identity-uuid behavior.
- R7 doc-claim fold-in — recorded under the defer entry above (the record correction is the patch).
- R8 folded into the plan Verification patch above.
