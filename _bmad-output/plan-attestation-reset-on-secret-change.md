---
title: 'Attestation reset on secret set/reset — backend revokeDeviceAttestation (WiSaw.cdk side)'
type: bugfix
ticket: ''
created: '2026-12-06'
status: built
baseline_revision: 'WiSaw.cdk 78da1b667d362871b927c90fc507ddd561c637fe'
route: 'oneshot'
route_source: 'pinned'
risk: 'medium'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The bmad-review of `feat/device-bound-capture` confirmed the caller's edge case: the directive "every time a secret is set or reset, the device attestation must reset — in local storage **and** in the backend" is unmet. Only `resetSecret` clears the local record; `registerSecret`/`updateSecret` do not, so a same-uuid re-registration or secret rotation silently keeps the old attestation (the uuid-bound skip check then suppresses re-attestation). No path reflects the reset in the backend: the schema has no revoke/reset mutation, so an abandoned identity's `DeviceAttestations` row stays valid forever. Two related defects surfaced in the same review: `recordDeviceAttestation`'s `Boolean!` response is never checked (a `false` is recorded locally as success → split-brain), and the launch trigger fires before the layout effect's `isCancelled` guard (duplicate challenges on fast remounts).

**Approach:** Client (WiSaw): clear `ATTESTATION_RECORD_KEY` on the `registerSecret`/`updateSecret` success paths; in `resetSecret`, read the old uuid and call a new `revokeDeviceAttestation(uuid)` mutation before deleting local keys (revocation failure is non-fatal — logged, local reset continues); throw unless `recordDeviceAttestation` returns `true`; move `triggerLaunchAttestation` after the `isCancelled` check; correct the misleading "skipped forever" comments in reducer/test to the true invariant (uuid-bound skip check; clearing makes set-path identity changes re-attest deterministically). Backend (WiSaw.cdk): add the additive `revokeDeviceAttestation(uuid: String!): Boolean!` mutation that deletes the uuid's rows from `DeviceAttestations` (idempotent true when nothing to delete), following the existing attestation wiring pattern (controller + lambda index + resolvers list + schema + tests).

## Boundaries & Constraints

**Always:**
- Additive backend change only — no existing mutation's parameters or payload changes (same rule as the original attestation plan).
- Reset failure UX stays silent-by-design on the attestation side: revocation failure logs and never blocks the local reset or toasts.
- `ATTESTATION_KEY_ID_KEY` still survives reset (enclave key outlives identity) — that decision is unchanged.
- Backend branch `feat/device-bound-capture` in WiSaw.cdk, matching the app branch (cross-skill branch-discipline rule).
- The user explicitly directed direct backend edits in WiSaw.cdk, overriding the usual "emit a prompt only" policy for this task; BMad records are kept in both repos.
- Max cyclomatic complexity 8; lint only changed files vs baseline (`HOME="$TMPDIR" npx ts-standard <files>`).

**Never:**
- No TTL/expiry re-attestation, no key-id rotation on reset, no isSupported-guard change for Android pre-flight (separate review findings — deferred, recorded in deferred-work.md).
- No change to `createPhoto` or any non-attestation API.
- No `.env` commits; no deploy commands.

</frozen-after-approval>

> Paired with the app-repo plan `WiSaw/_bmad-output/initiative-feed-targeting-from-lists/plan-attestation-reset-on-secret-change.md` (same change, app side). This file records the WiSaw.cdk work: the new additive `revokeDeviceAttestation(uuid: String!): Boolean!` mutation, its wiring, and its tests. The client calls it from `resetSecret` (best-effort, 10s timeout) — the full directive is "every secret set/reset resets the attestation locally and on the backend".

## What landed (WiSaw.cdk)

- `lambda-fns/controllers/attestation/revokeDeviceAttestation.ts` — `assertValidUuid`, lower-cased `DELETE FROM "DeviceAttestations" WHERE "uuid" = $1`, always returns true (idempotent).
- `graphql/schema.graphql` — `revokeDeviceAttestation(uuid: String!): Boolean!` added to the Mutation attestation block (additive; no existing mutation touched — pinned by the unchanged `createPhoto` contract test).
- `lambda-fns/index.ts` + `lib/resources/resolvers.ts` — import, handler entry (`getArgs: (args) => [args.uuid]`), and AppSync fields entry, following the graphql-operations four-file rule.
- `tests/device-attestation.js` — 3 new resolver cases (lower-cased delete, idempotence, invalid-uuid rejection) plus strengthened wiring pins (the revoke entry's own block is matched; a bare getArgs string is shared by 5 other handlers).
- Verification: `npx mocha --exit --require @babel/register tests/device-attestation.js` — 26/26 passing; `npx tsc --noEmit` clean.

## Follow-ups

- Unauthenticated deletion (uuid is the sole credential) — deferred to deferred-work.md for a dedicated auth/proof design pass covering all three attestation mutations. **Design decision landed 2026-12-09** (branch walkthrough Block 8, `_bmad-output/seo-indexing/walkthrough-device-attestation-verify/walkthrough-device-attestation-verify.md`): per-device `deviceSecret` as the unique attestation key, credentials required only when a new device joins an existing uuid. The two schema autofix commits (`3afc3a6`, `1453edf`) were reverted on 2026-12-09 (`31b7033`/`3fde6b7`) — PR #19 ships as pure additive attestation; the deviceSecret model is a follow-up implementation task across both repos.
- Deploy is user-owned (`cdk deploy` + AppSync schema push); nothing here mutates AWS.
