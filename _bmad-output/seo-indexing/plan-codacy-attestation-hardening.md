---
title: 'Codacy/scan remediation: attestation gate hardening + complexity/clones'
type: feature
ticket: ''
created: '2026-12-10'
status: built
baseline_revision: 'eee7021'
route: 'full'
route_source: 'auto'
risk: 'medium'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 1
context:
  - AGENTS.md
  - _bmad-output/deferred-work.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** PR #19's scanners flagged 29 issues. Two are new verified security findings (2026-12-10, recorded in `deferred-work.md`): gate case 3 lets a stranger attest an existing-but-unattested anonymous uuid, and `registerSecret`'s create branch mints credentials for any uuid which then satisfies gate case 2. The rest are complexity (CCN/NLOC over the repo's 8 bar) and duplicated-code findings on the same new files.

**Approach:** Harden the two gates (case 3 additionally requires no `Photos` footprint for the uuid; `registerSecret` create branch refuses a uuid that already has `DeviceAttestations` rows unless the presenting deviceUUID is itself attested under that uuid), then bring the new attestation code under the CCN-8 convention and cut the flagged duplication.

**Resolved 2026-12-10 (loopback 1, user):** review pass 1 verified that the plant-then-attest chain (registerSecret create for an *unattested* uuid → gate case 2 short-circuit) survives both hardenings, and that closing it requires ownership proof unavailable under API-key-only auth. User decision: HARD-2/HARD-4 stand as **defense-in-depth; partial closure only** — the chain and the `LIMIT 1` no-`ORDER BY` durability are recorded as an accepted residual in `deferred-work.md`, tied to the authenticated-authorization-mode prerequisite, and the assertion epic must close it before trusting attestation rows. This closure wording supersedes the task line's original "closes the anonymous-uuid claim finding".

## Boundaries & Constraints

**Always:**
- `deletePhoto` soft-delete and storage rules untouched; no schema.graphql changes; no new mutations.
- Gate error messages stay identical to today's for existing cases (client treats non-`true` attestation as a soft reject; nothing in the app branches on message text).
- Max cyclomatic complexity 8 per function (repo convention); SQL stays parameterized.
- Both gate hardenings must run inside the existing `assertAttestationJoiningAllowed` / `registerSecret` flow at the same call sites (challenge + record).

**Never:**
- Don't require nick+secret to attest a brand-new uuid (anonymous-sharing principle, Block 8 decision).
- Don't change `revokeDeviceAttestation`, `resetSecret`, or the App Attest / Play Integrity verification logic.
- Don't touch `graphql/schema.graphql`, migrations, or the app repo — both hardenings are server-side only and the app needs no matching change (attestation failures are already soft at launch).
- Don't fix pre-existing complexity in files outside this PR's diff (waves, edge lamdas).
- Don't suppress findings via `.codacy.yml` exclusions.

## I/O & Edge-Case Matrix

| ID | Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----|----------|--------------|---------------------------|----------------|
| HARD-1 | Fresh uuid, no rows anywhere | challenge/record, uuid never seen | Allowed (case 3), nonce minted/row recorded | none |
| HARD-2 | Anonymous uuid with photos | challenge, uuid has `Photos` rows, no Secrets/attestation rows | Rejected before any write; no challenge row minted | Error "This identity cannot be joined from another device" |
| HARD-3 | Registered uuid | existing behavior | credentials required (case 2), grants honored | unchanged |
| HARD-4 | Attested uuid, no Secrets | registerSecret, NEW nickName, uuid has attestation rows, presenting deviceUUID NOT attested under that uuid | Create refused | Error naming registration on an attested identity |
| HARD-5 | Attested uuid, own device | registerSecret, NEW nickName, uuid attested, presenting deviceUUID HAS its own attestation row under that uuid | Create allowed (owner enrolling their own identity) | none |
| HARD-6 | Unattested uuid | registerSecret, NEW nickName, uuid has no attestation rows | Create allowed even without deviceUUID | unchanged |
| CX-1 | lizard over changed files | all functions in the PR's backend diff | CCN ≤ 8, NLOC ≤ 50 per function | none |

</frozen-after-approval>

## Code Map

- `lambda-fns/controllers/attestation/_attestation.ts` -- `assertAttestationJoiningAllowed` (4-case gate); case 3 is the fall-through at the end. HARD-2 adds a `Photos` footprint probe before the fall-through. Also home of shared exports used by record/challenge.
- `lambda-fns/controllers/secrets/register.ts` -- `main`; create branch (`existingSecret.length === 0`) inserts `Secrets`. HARD-4/5/6 probe `DeviceAttestations` for the uuid (+ presenting device's own row) in the create branch only. `writeJoinGrant` stays as-is.
- `lambda-fns/controllers/attestation/_verifyAttestation.ts` -- `assertPlayPayload` CCN 16 (split into ≤8 helpers: package/echo binding, freshness window, verdicts); `verifyPlayIntegrityToken` CCN 10 (extract fetch-and-parse-json helper shared with `mintGoogleAccessToken`'s pattern).
- `lambda-fns/controllers/secrets/register.ts` `main@46-121` -- NLOC 57; extract `_createSecretRow` (validation + insert) as part of HARD-4 work.
- `tests/device-attestation.js` -- `stubPsql` CCN 29: convert the if-chain to a table of `[regex, handler]` rules looped in order (same precedence semantics). File is 1079 nloc (Codacy file-nloc >500): extract the shared stub table + fixtures into `tests/helpers/attestationTestUtils.js` and split `describe` blocks into per-surface files only if extraction alone does not clear the threshold; otherwise keep one file and record the residual.
- `tests/helpers/controllerTestUtils.js` -- already houses `createPatchRecorder`; new attestation helpers land beside it.
- `lambda-fns/controllers/attestation/recordDeviceAttestation.ts` -- Codacy flagged 2 clone blocks: the three best-effort `try/catch` tails (trim, join-grant consume) and the nonce-refund catch are near-identical; extract one `bestEffort(promiseFactory, label, ctx)` helper.
- `lambda-fns/index.ts` -- dispatcher `getArgs` for the five attestation-shaped mutations already pass all args; no change expected (verify only).
- Tests: new HARD-2/4/5/6 cases go in `tests/device-attestation.js` (gate cases) — stub table needs a `Photos` answer rule.

## Tasks & Acceptance

**Execution:**
- [x] `lambda-fns/controllers/attestation/_attestation.ts` -- add the Photos-footprint probe to gate case 3 (HARD-2) -- closes the no-credential variant of the anonymous-uuid claim finding (plant-then-attest chain accepted as residual, see Intent resolution)
- [x] `lambda-fns/controllers/secrets/register.ts` -- refuse create when uuid is attested and presenter is not attested under it (HARD-4/5/6); extract `_createSecretRow` to clear NLOC-57 -- closes the attested-uuid registerSecret gate-bypass finding + one complexity issue
- [x] `lambda-fns/controllers/attestation/_verifyAttestation.ts` -- split `assertPlayPayload`, extract fetch-json helper -- clears the two CCN issues
- [x] `lambda-fns/controllers/attestation/recordDeviceAttestation.ts` -- extract `bestEffort` helper for the three catch tails -- clears the clone finding
- [x] `tests/device-attestation.js` + `tests/helpers/attestationTestUtils.js` -- table-driven `stubPsql`, extract fixtures; add HARD-2/4/5/6 regression cases -- clears test complexity/clones + proves the hardenings
- [x] Re-run lizard over the PR diff and confirm no function in changed files exceeds CCN 8 / NLOC 50

**Acceptance Criteria:**
- HARD-2: WHEN a challenge or record targets a uuid with `Photos` rows and no Secrets/attestation rows, the system shall reject with the case-4 message and write nothing.
- HARD-4: WHEN registerSecret's create branch targets a uuid with attestation rows and the presenting deviceUUID lacks its own attestation row there, the system shall refuse without inserting a Secrets row.
- HARD-5: WHEN registerSecret's create branch targets an attested uuid and the presenter holds its own attestation row under it, the system shall create the Secrets row as today.
- CX-1: WHEN lizard runs over every backend file in the PR diff, no function shall report CCN > 8 or NLOC > 50.

## Implementation Notes

- 2026-12-10 (build, re-derivation pass 2): implemented from a clean baseline `eee7021`; reproduces every KEEP decision from pass 1. HARD-2 probe is `SELECT 1 FROM "Photos" WHERE LOWER("uuid") = $1 LIMIT 1` between case 4 and the case-3 fall-through in `assertAttestationJoiningAllowed`; reject message is byte-identical to case 4's and no write precedes it. HARD-4/5/6 live in `assertCreateAllowedOnUuid` (name matches the `deferred-work.md` wording), called from the extracted `_createSecretRow` between uuid-shape validation and nickName/secret validation; uuid-attested probe first, then the presenter's own-row probe, both `LOWER("uuid")`-based. Refusal message (new surface, no existing behavior changed): "This uuid is already attested on a device — registration requires that device". A malformed or absent deviceUUID on an attested uuid is refused like HARD-4 (a malformed hash can never match a stored row); a malformed deviceUUID on an *unattested* uuid still registers as before (writeJoinGrant posture, HARD-6).
- `register.ts` create branch now releases the connection in `finally` — the HARD-4 refusal is a new throw-before-insert path and would otherwise leak the connection (the old validation error threw pre-clean too; both paths are covered now). Pre-existing lint findings in `register.ts` that sat on touched lines (backtick SQL, trailing commas, unused `Dayjs`/`updatedAt`) are fixed as a byproduct; no new lint findings vs the pre-change baseline.
- `_verifyAttestation.ts`: `assertPlayPayload` split into `assertPlayRequestBinding` / `assertPlayPayloadFresh` / `assertPlayVerdicts` (check order preserved — it is behavior); new shared `fetchJsonAsInfra` helper carries fetch-failure, non-JSON and (optional `notOk`) infrastructure classification for both Google calls. The OAuth call drops its `response.ok` check in favor of the body-shape check (Google error bodies never carry `access_token` — same observable message); the decode call keeps ok-before-parse via `notOk`.
- `recordDeviceAttestation.ts`: one `bestEffort(label, run, ctx)` helper replaces the trim / join-grant-consume / nonce-refund catch tails; logged label+reason text unchanged.
- Tests: `stubPsql` is now a loop over an ordered `[regex, handler]` rule table exported through `tests/helpers/attestationTestUtils.js` (fixtures, recorder, `wroteRecord`/`refundCount`/`anyWrite` live there too). The table adds two rules to the original chain: HARD-4/5's `LOWER("uuid")` uuid-attested probe (placed before the gate-case-4 catch-all, after case 1's hash probe) and HARD-2's `Photos` probe — the HARD-4/5 tests pin the probe order and lower-cased params directly. The load-bearing order (resetSecret two-arg probe ahead of gate case 1) is preserved and documented in the table. New cases: challenge + record HARD-2, registerSecret HARD-4 (stranger + absent/malformed deviceUUID), HARD-5 (owner enrollment), HARD-6 (backward compat). `tests/device-attestation.js` stays one file: per-function metrics now all pass, file NLOC ~1080 residual remains (per-surface split deferred, per the code-map fallback and Plan Change Log).
- Dispatcher verified, unchanged: all five attestation-shaped mutations (`getAttestationChallenge`, `recordDeviceAttestation`, `revokeDeviceAttestation`, `registerSecret`, `resetSecret`) forward every schema arg in `lambda-fns/index.ts`.
- Verification: `tests/device-attestation.js` 76 passing / 0 failing (70 before + 6 new); full suite 505 passing / 6 failing = exactly the known set (5 getSeasonBoundaries + edge-detail-truthfulness #18); lint diff vs baseline shows only pre-existing findings on touched lines removed, zero new; lizard over the whole PR backend diff + test files reports no function over CCN 8 or NLOC 50 (only residual: `tests/device-attestation.js` *file* NLOC 968 > 500 — recorded above). Pre-existing `npx tsc --noEmit` error in `recordDeviceAttestation.ts` (`keyId` null) is unchanged from baseline, not addressed (out of scope).

## Plan Change Log
- 2026-12-10 (build, pass 2): two deltas from pass 1's verified design, both behavior-preserving: (1) `register.ts` create branch releases the connection in `finally` so the new HARD-4 refusal path (a throw before any insert) cannot leak it — pass 1's version left the throw pre-clean like the old validation error did; (2) the test stub's HARD-4/5 rules answer via `ownRow` (the presenter probe matches case 1's regex), with the uuid-attested probe pinned by direct statement/param assertions in the HARD-4 test instead of a stub-driven order flip. Everything else reproduces the KEEP list exactly.
- 2026-12-10 (build): HARD-2 probe SQL uses `LOWER("uuid") = $1` instead of the design note's exact-match form — the gate's D1 contract is case-insensitive, and an exact match would silently miss mixed-case `Photos.uuid` rows. Behavioral surface unchanged.
- 2026-12-10 (build): `tests/device-attestation.js` kept as one file after fixture/stub extraction (Codacy file-NLOC residual ~1080 → still >500; per-surface split deferred — recorded as residual, per the code-map fallback). All per-function metrics in the file now pass CCN ≤ 8 / NLOC ≤ 50.
- 2026-12-10 (loopback 1, intent_gap): review pass 1 found the plant-then-attest chain survives HARD-2/HARD-4 via gate case 2; root cause sat in the frozen HARD-6 clause. User renegotiated: hardenings are defense-in-depth with partial closure; chain + `LIMIT 1` durability recorded in `deferred-work.md`; Intent gained a resolution paragraph and the two task lines were reworded from "closes … finding" to their true scope. Tasks un-ticked for re-derivation. Known-bad state avoided: no overclaiming finding closure in the plan or the deferred-work record. KEEP: all implementation decisions from pass 1 were verified correct (gate probe placement/message, HARD-4/5 ordering + lower-cased probes, `_createSecretRow` extraction, `bestEffort` helper, table-driven stub with load-bearing order, lint-clean single-quoted SQL literals) — re-derivation must reproduce them.

## Review Triage Log

Pass 1 (quick, 2026-12-10) — 1 finding:

| Finding | Verdict | Route | Evidence |
|---|---|---|---|
| Quick: HARD-2 does not fully close the anonymous-uuid claim — the plant-then-attest chain survives via `registerSecret` create → gate case 2 short-circuit (case 2 returns before the Photos probe; HARD-6 froze the vulnerable create behavior for unattested uuids; victim lockout confirmed both by attested-attacker and bare-plant scenarios; `LIMIT 1` without `ORDER BY` makes the poisoning durable) | medium (additive phase — nothing trusts attestations yet; would be high once the assertion epic trusts rows) | **intent_gap** — root cause is inside `<frozen-after-approval>`: the frozen HARD-6 row ("uuids with no attestation rows behave exactly as before — unchanged") is exactly the behavior that keeps the chain open, so no non-frozen amendment can close the finding | Verified against `_attestation.ts` gate ordering (case 2 short-circuit precedes the HARD-2 probe), `register.ts` create branch (HARD-4 probe passes for unattested uuids), and `deferred-work.md` finding wording. The recorded Finding-2 closure ("attested uuids") IS complete; the unattested-with-photos variant was not in the recorded findings' fix direction and cannot be fixed without renegotiating HARD-6. |

Grouping: single entry, routes to intent_gap → loopback (iteration 1). Code changes reverted per step-04; human resolution required on the product question before re-planning.

## Design Notes

- HARD-2 placement: inside the gate, after case-4's check and before the case-3 fall-through, one `SELECT 1 FROM "Photos" WHERE "uuid" = $1 LIMIT 1`. Consequence (accepted, user-decided): an unregistered anonymous user with photos cannot attest until they register credentials — harmless today because nothing requires attestation; the assertion epic must provide a migration path for legacy uuids.
- HARD-4/5 order matters: check "uuid attested" first (cheap, one query on the same table), then the presenter's own row — HARD-5 is what keeps the legitimate owner-enrollment flow alive (their device attests at launch, register later).
- HARD-6 keeps backward compatibility: uuids with no attestation rows behave exactly as today registerSecret did; only the attested-uuid intersection changes.
- Test `stubPsql` table order must mirror the existing if-chain order exactly (resetSecret's two-arg attestation probe precedes gate case 1's three-column probe) — precedence bugs here would silently mis-stub.

## Verification

**Commands:**
- `npx mocha --exit --require @babel/register tests/device-attestation.js` -- expected: all pass incl. new HARD cases
- `npx mocha --exit --require @babel/register tests/` (full suite) -- expected: only the 6 known failures (5 getSeasonBoundaries + edge-detail-truthfulness #18)
- `npm run lint` -- expected: clean
- `$TMPDIR/codacy-lizard/bin/lizard <changed backend files>` -- expected: zero functions over CCN 8 / NLOC 50 in the PR diff