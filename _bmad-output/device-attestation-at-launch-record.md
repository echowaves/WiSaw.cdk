# Device attestation at launch — implementation record (WiSaw.cdk side)

Date: 2026-12-06. Paired with WiSaw `feat/device-bound-capture` (record in that repo's
`_bmad-output/initiative-feed-targeting-from-lists/device-attestation-at-launch-record.md`).

## What landed (server side)

- **Stage A revert:** `graphql/schema.graphql`, `lambda-fns/controllers/photos/create.ts`,
  `lambda-fns/index.ts`, `lib/resources/resolvers.ts` are byte-identical to `main`;
  `lambda-fns/controllers/devices/`, `lambda-fns/utilities/captureRecord.ts`, both
  `migrations/20261204*` and `tests/device-bound-capture.js` deleted. A companion
  `DROP TABLE IF EXISTS` migration for dev databases was added and then **removed again by
  the user** in commit `881d95a` ("feat(migrations): remove device-bound capture gate
  migration", 2026-12-06) — the tables never shipped to prod, so dev databases are handled
  manually; no drop migration exists in the final tree.
- **Stage B (additive only — no existing resolver, schema field, or call site changed):**
  - Mutations `getAttestationChallenge(uuid, platform): String!` and
    `recordDeviceAttestation(uuid, platform, nonce, attestation, keyId): Boolean!` in the
    schema, wired through `lambda-fns/index.ts` and `lib/resources/resolvers.ts`.
  - `lambda-fns/controllers/attestation/`: `getChallenge.ts` (single-use nonce, 10-min TTL,
    opportunistic prune), `recordDeviceAttestation.ts` (atomic consume via
    `UPDATE ... WHERE consumedAt IS NULL RETURNING`, device/platform binding, platform
    verification, upsert into `DeviceAttestations`), `_verifyAttestation.ts` (Apple via
    lazily-required `node-app-attest@2.2.0`; Google via official `decodeIntegrityToken` with a
    hand-rolled RS256 service-account JWT — no new JWT dependency), `_attestation.ts` (shared
    helpers incl. the `requestHash` contract shared with the app).
  - Migrations `20261206120001-create-device-attestations.js` (keyed uuid+platform) and
    `20261206120002-create-attestation-challenges.js`.
  - Tests `tests/device-attestation.js` (21 cases: lifecycle, replay, device binding, expiry,
    verifier rejection, Play payload verdicts, additive wiring). Suite: 450 passing; the 6
    failures (season-key TZ, edge-bucket) are pre-existing at `main`.
- `.env.sample` gained the attestation key names (values empty — real secrets stay in the
  per-env `.env`/Lambda env, per the existing pattern).

## Operator notes

- `node-app-attest` 2.2.0 declares `engines: node >= 24`; the Lambda runtime is NODEJS_22_X.
  It bundles and loads on 22 (ESM, no 24-only syntax observed) but should be confirmed on the
  first deploy.
- Apple App Attest secrets (`APP_ATTEST_TEAM_ID`, `APP_ATTEST_BUNDLE_ID`,
  `APP_ATTEST_ALLOW_DEVELOPMENT`) and the GCP service-account JSON
  (`GOOGLE_SERVICE_ACCOUNT_JSON`, `PLAY_INTEGRITY_PACKAGE_NAME`) are console prerequisites the
  user owns; verification throws "not configured" (silently retried by the app) until set.
## Review patch pass (2026-12-06)

Quick-review findings patched: `recordDeviceAttestation` now persists the Apple verification
result (`publicKey`/`environment` columns added to the unreleased DeviceAttestations migration,
pinned by a test); `consumeChallenge` dropped its dead `$2` param; the challenges migration
comment now names the real pruning mechanism (opportunistic on issuance). `node-app-attest@2.2.0`
under Lambda Node 22 remains open in WiSaw's `_bmad-output/initiative-feed-targeting-from-lists/deferred-work.md`
with the settling check named.

## Second-opinion hardening (2026-12-06, walkthrough block 5)

`recordDeviceAttestation` now validates the iOS `keyId` (base64url charset, ≤128 chars,
`ATTESTATION_KEY_ID_RE` in `_attestation.ts`) at the mutation entry, before the challenge
is consumed — a malformed keyId no longer burns the device's single-use nonce. Pinned by
the "refuses an out-of-contract keyId before verification or any write" test. Commit
`476b588`. The second-opinion audit's other six findings are known/deliberate; see
WiSaw's walkthrough review log.

## Deferred items resolved (2026-12-06)

- `node-app-attest@2.2.0` under Lambda Node 22: CONFIRMED WORKING. `require('node-app-attest')`
  resolves on v22.23.5 and the full attestation suite (23 tests, including the env-guard
  smoke test that executes the real require) passes under `npx node@22`. The package's
  `engines: >=24` is over-conservative; its deps all declare >=22.12.
- App Attest environment entitlement: Apple's entitlement reference states distributed
  builds (TestFlight/App Store/Enterprise) ignore the entitlement value and use production,
  so the plugin's unconditional `development` is safe.
