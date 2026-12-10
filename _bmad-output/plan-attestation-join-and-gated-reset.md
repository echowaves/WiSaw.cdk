---
title: 'Attestation join grant + attestation-gated resetSecret (backend half)'
type: feature
ticket: ''
created: '2026-12-10'
status: built
baseline_revision: 'WiSaw.cdk c675a96e9581e9506058a5f742f4749d7eaad6e6'
route: 'oneshot'
route_source: 'pinned'
risk: 'high'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 0
context:
  - _bmad-output/plan-attestation-reset-on-secret-change.md
---

<!-- Backend half of WiSaw/_bmad-output/initiative-feed-targeting-from-lists/plan-attestation-join-and-gated-reset.md.
The authoritative brief is WiSaw/_bmad-output/initiative-feed-targeting-from-lists/plan-attestation-join-and-gated-reset-backend-prompt.md —
its frozen Intent (join grant, not relaxed credentials; reset is a gate + confirmation that mutates nothing) and
work items 1-7 are binding; this plan is the repo-local execution record of that brief. oneshot route pinned by
the brief ("route: oneshot is fine"), so Boundaries/Matrix/Code Map/Tasks/Design Notes sections of the template
are omitted here; the brief carries them. -->

## Implementation Notes

Oneshot route: this plan records, per change, what landed and where deviations occurred. The full I/O matrix (GRANT-1..4, RST-1..3, BE-1) and the six work items live in the backend prompt named above.

**What landed (2026-12-10, branch `feat/device-bound-capture`, baseline `c675a96e`):**

- `migrations/20261210120000-create-device-join-grants.js` — `DeviceJoinGrants`: TEXT `uuid` + `deviceUUIDHash`, BIGINT `expiresAt`, DATE `createdAt`/`updatedAt` defaults, non-unique `idx_DeviceJoinGrants_uuid_deviceUUIDHash`, proper `down`. Header documents the conventions departure; the instructions-file exception entry uses the shipped names.
- `lambda-fns/controllers/secrets/register.ts` — optional 4th arg `deviceUUID`; join branch writes one grant (`writeJoinGrant`, uuid lower-cased, `_hash(deviceUUID)`, `expiresAt = now + DEVICE_JOIN_GRANT_TTL_MS`) inside try/finally-clean. Malformed/absent deviceUUID never fails registration (shape check swallowed, grant skipped). Fresh branch unchanged, writes no grant.
- `lambda-fns/controllers/attestation/_attestation.ts` — exported `DEVICE_JOIN_GRANT_TTL_MS = 24h`; gate case 2 now: credential match short-circuits first (oracle surface unchanged), then `hasLiveJoinGrant` (uuid + hash + `expiresAt > now`), else the existing error verbatim. Extracted helper keeps gate complexity down.
- `lambda-fns/controllers/attestation/recordDeviceAttestation.ts` — after a successful upsert+trim, `consumeJoinGrants` deletes the pair's grants (single-use), best-effort like the trim (a consume failure logs and never fails the record; an unconsumed grant dies on its TTL). `main` extracted into `record` + connect/try/finally-clean shell.
- `lambda-fns/controllers/secrets/reset.ts` (new) — `resetSecret(uuid, deviceUUID, platform)`: validate both uuids + platform, then the inline `SELECT 1 FROM "DeviceAttestations"` row check; no row → `throw new Error('Secret reset requires an attested device')`; row → `true`. Mutates nothing.
- Wiring (graphql-operations four-file rule): `graphql/schema.graphql` (`deviceUUID: String` optional on `registerSecret`; new `resetSecret(uuid!, deviceUUID!, platform!): Boolean!`), `lambda-fns/index.ts` (import + `resetSecret` entry + `registerSecret` getArgs gains `args.deviceUUID ?? null`; `updateSecret` untouched), `lib/resources/resolvers.ts` (fields entry).
- BE-1: `psql.connect()` moved inside `try { ... } finally { await psql.clean() }` in `getChallenge.ts`, `recordDeviceAttestation.ts`, `revokeDeviceAttestation.ts`, and `reset.ts` — released on success and every throw path (connect throwing too).
- `.github/instructions/db-migrations.instructions.md` — stale `deviceIdStringHash`/`uq_DeviceAttestations_deviceIdStringHash` identifiers corrected to the shipped `deviceUUIDHash`/`uq_DeviceAttestations_deviceUUIDHash` (this is the actual fix for the deferral recorded in `_bmad-output/seo-indexing/deferred-work.md`); `DeviceJoinGrants` exception entry added with the shipped names.
- `tests/device-attestation.js` — GRANT-1 (5 cases), GRANT-2/GRANT-4 (3 gate cases + 2 record cases incl. the TTL-predicate pin), RST-1/2 (+shape rejections), BE-1 hygiene describe (3 controllers × success/throw), wiring pins for the new mutation and arg. 70/70 in file; full suite 499 passing / 6 failing — the six are the recorded baseline (5 getSeasonBoundaries TZ + edge-detail-truthfulness), verified identical at baseline via stash.

**Deferred (per work item 3):** expired `DeviceJoinGrants` rows remain until a natural sweep — no TTL sweeper job in this change. The gate's `expiresAt > now` predicate makes expiry harmless (an expired grant is invisible), and record-time consume deletes used grants; only dead rows linger. A periodic prune (same shape as `pruneExpiredAttestationChallenges`) can ride a later change. Recorded in `_bmad-output/deferred-work.md`.

**Complexity:** gate case 2's grant branch and the record path's consume both live in extracted one-purpose helpers, keeping every touched function within the repo's max-8 budget.

## Plan Change Log

## Review Triage Log

- Pass 1 (2026-12-10, lens: quick). Verdicts: 0 high / 2 medium / 0 low / 0 false.
  - **medium / patch** — "GRANT-2's expired-grant case is never actually exercised; deleting `expiresAt > $3` from `hasLiveJoinGrant` would keep the suite green." Real: the psql stub answers the grant lookup from a boolean and cannot evaluate the TTL predicate, and no test pinned the predicate. Fixed: the expired/absent-grant case now asserts the lookup statement contains `"expiresAt" > $3` and the third param is ≈ `Date.now()` — a dropped predicate or stale bound now fails the suite.
  - **medium / patch** — "Work item 3's required deferred note (no TTL sweeper; expired rows linger) is missing from this repo's BMad records." Real: the brief mandates the note and the plan/deferred records were empty. Fixed: Implementation Notes now carry the deferral and `_bmad-output/deferred-work.md` has a matching entry. (The related stale-identifier deferral from the deviceuuid-rename review is closed by this change's instructions-file fix.)

## Verification

**Commands:**
- `npx mocha --exit --require @babel/register tests/device-attestation.js` -- expected: all cases pass, including the new join-grant, gated-reset, and psql.clean hygiene cases
- `npm test` -- expected: full suite green (the 6 known baseline failures on record in AGENTS.md aside: 5 getSeasonBoundaries timezone cases + edge-detail-truthfulness names-production)
- `npx tsc --noEmit` -- expected: clean, matching the repo's existing convention