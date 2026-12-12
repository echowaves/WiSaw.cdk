# Review: device attestation at launch — verify against main

Target: branch `feat/device-bound-capture` vs `main` (40 commits; implementation surface 15 files, +1309/−1) — PR #19 "Device attestation at launch (replaces the device-bound capture gate)".
Record: [device-attestation-at-launch-record.md](../../device-attestation-at-launch-record.md) · Paired plan for the revoke mutation: [plan-attestation-reset-on-secret-change.md](../../plan-attestation-reset-on-secret-change.md)

Walk it block by block. Say "done" when a block is accepted — nothing is accepted because I finished explaining it. Stop any time to inspect, edit, or run something.

## Blocks

- [x] **1 · Intent**
- [x] **2 · Broad strokes**
- [x] **3 · Rollback: the capture gate is gone**
- [x] **4 · Challenge lifecycle: single-use, capped, refundable**
- [x] **5 · Apple App Attest path**
- [x] **6 · Play Integrity path**
- [x] **7 · Record and revoke**
- [x] **8 · The `deviceSecret` drift — schema vs implementation**
- [x] **9 · Periphery: env keys, runtime bump, tests**

## Closed (2026-12-09)

Blocks 4–9 were accepted in bulk at wrap-up; their content was presented through the narrative plus the bmad-review findings woven in above. Dispositions landed on the branch: doc fixes (`cdc9609`), autofix reverts making PR #19 deployable as pure additive attestation (`3fde6b7`, `31b7033`), and the cheap correctness fixes (`183bd9c`). The deviceSecret model is locked in Block 8 and recorded in `_bmad-output/deferred-work.md`, both paired plans, and the app-repo plan — implementation is a follow-up task across both repos. Deferred to that task: (uuid, platform) index, cap TOCTOU, Google-path tests, NODEJS_24_X decision note in the PR body. Optional ops work: move the GCP service-account JSON out of Lambda env to SSM.

**Naming clarification (user, 2026-12-09, at implementation start):** the per-device identifier is finalized as **`deviceIdString`** — a random string minted once on first app open, stored in SecureStore, never changes on that device; it is the *only* identifier bound to the native attestation proof. Block 8's `deviceSecret` is the same model under its final name (the "secret" wording dissolved: nick+secret are credentials that carry the uuid between devices, not the device identifier). Scope confirmed: this change is attestation *initialization* across front and backend only — request validation against recorded attestations is a separate later initiative. **Implemented 2026-12-09** on `feat/device-bound-capture` in both repos; plan: `_bmad-output/seo-indexing/plan-device-id-string-attestation.md`.

## 1 · Intent

From PR #19's body (the covering ticket for this branch), verbatim:

> This PR supersedes its original scope: the Option A capture gate is **fully rolled back** and an additive launch-attestation feature replaces it. No existing mutation gains a parameter — binding mutations to attestation is the follow-up epic.
>
> **Rollback (to `main` shape):** `createPhoto` is byte-identical to `main`; `registerDeviceSecret`, `captureRecord.ts`, the `DeviceSecrets`/`CaptureNonces` migrations, and `tests/device-bound-capture.js` deleted. The dev-DB drop migration was deliberately removed by the owner (`da6c718`) — the tables never shipped to prod.
>
> **Additive attestation surface:** two mutations — `getAttestationChallenge(uuid, platform)` (single-use 43-char base64url nonce, 10-min TTL, opportunistic prune) and `recordDeviceAttestation(uuid, platform, nonce, attestation, keyId)`; atomic single-statement consume; App Attest via `node-app-attest`, Play Integrity via the official `decodeIntegrityToken` with a hand-rolled RS256 service-account JWT; `DeviceAttestations` (uuid+platform unique) and `AttestationChallenges` migrations; secrets only from env.

Sourced, not inferred: PR #19 body; implementation record [device-attestation-at-launch-record.md](../../device-attestation-at-launch-record.md); the revoke mutation's intent comes from [plan-attestation-reset-on-secret-change.md](../../plan-attestation-reset-on-secret-change.md) ("every secret set/reset resets the attestation locally and on the backend").

Note: six commits post-date the record — the keyId charset fix (`8f9beb3`), review hardening (`51c810d`), the nonce refund (`d65cef1`), and two schema-only "Broken Access Control" autofix commits (`3afc3a6`, `1453edf`). The last pair is block 8.

A fresh-context second opinion (log entry 3) re-verified the load-bearing claims against git reality: `createPhoto` byte-identical to main, the schema diff purely additive, the attestation surface as described. Two wording corrections it surfaced: the rollback undoes branch-local work — the gate files never existed on `main`, so "to `main` shape" means net state equals main's; and the PR body says "**Two** mutations", but three exist — `revokeDeviceAttestation` postdates the body.

## 2 · Broad strokes

Open these in order and the mechanism reads end to end:

1. [graphql/schema.graphql](../../../graphql/schema.graphql) — the three new mutations on `Mutation`; the contract every client sees (and where the drift in block 8 lives).
2. [lambda-fns/controllers/attestation/getChallenge.ts](../../../lambda-fns/controllers/attestation/getChallenge.ts) — mints the single-use challenge a device redeems at launch.
3. [lambda-fns/controllers/attestation/recordDeviceAttestation.ts](../../../lambda-fns/controllers/attestation/recordDeviceAttestation.ts) — consumes the challenge, verifies the proof, records the device; the heart of the flow.
4. [lambda-fns/controllers/attestation/_verifyAttestation.ts](../../../lambda-fns/controllers/attestation/_verifyAttestation.ts) — where Apple and Google proofs get checked.
5. [tests/device-attestation.js](../../../tests/device-attestation.js) — 37 cases pinning all of the above, including cross-repo wire vectors.

## 3 · Rollback: the capture gate is gone

The PR's first half is deletion. `lambda-fns/controllers/photos/create.ts` is byte-identical to `main` (verified: empty diff on this path); `lambda-fns/controllers/devices/`, `lambda-fns/utilities/captureRecord.ts`, the two `migrations/20261204*` gate migrations, and `tests/device-bound-capture.js` no longer exist on the branch. The dev-DB drop migration was added and then removed again by the owner in `da6c718` — the gate tables never shipped to prod, so there is deliberately nothing to drop.

## 4 · Challenge lifecycle: single-use, capped, refundable

Issuance ([getChallenge.ts](../../../lambda-fns/controllers/attestation/getChallenge.ts)): validate uuid/platform → count live challenges for (uuid, platform) and refuse at the cap of 3 → mint `randomBytes(32)` as a 43-char base64url nonce → INSERT with a 10-minute TTL → best-effort prune of expired rows that can never break issuance.

Consumption ([recordDeviceAttestation.ts](../../../lambda-fns/controllers/attestation/recordDeviceAttestation.ts)) is one atomic statement: `UPDATE ... SET consumedAt WHERE nonce AND consumedAt IS NULL AND uuid AND platform RETURNING` — a replayed call redeems nothing, and a stolen nonce cannot burn another device's challenge because the binding is in the same WHERE.

Refund (`d65cef1`): when verification fails with an infrastructure error (provider down, misconfigured env), the consumed timestamp is released so the device retries against its own live challenge; proof rejections keep it burned. A failing refund is logged and never changes the returned contract.

Tables: [migrations/20261206120001-create-device-attestations.js](../../../migrations/20261206120001-create-device-attestations.js) (unique on uuid+platform — the upsert's backing) and [migrations/20261206120002-create-attestation-challenges.js](../../../migrations/20261206120002-create-attestation-challenges.js) (index on `expiresAt` for the prune).

Review notes (bmad-review, log entry 5): the cap of 3 is count-then-insert — advisory under concurrency (TOCTOU); the challenges table indexes only `expiresAt`, so the live-count query scans every device's rows on each launch; and the `(uuid, platform)` unique key models device *replacement*, not coexistence — open item in block 8.

## 5 · Apple App Attest path

The iOS `keyId` is gated at mutation entry, **before** the challenge is consumed: charset/length check (`ATTESTATION_KEY_ID_RE`, standard base64 plus base64url spellings, ≤128 chars) in [recordDeviceAttestation.ts](../../../lambda-fns/controllers/attestation/recordDeviceAttestation.ts), so junk cannot park itself in the column the follow-up assertion epic trusts — and a malformed keyId no longer burns the nonce.

Verification ([_verifyAttestation.ts](../../../lambda-fns/controllers/attestation/_verifyAttestation.ts)) requires `node-app-attest` behind a lazy require (ESM-only) — the comment claims this spares non-attesting cold starts, but cdk's esbuild inlines the library into every cold start's bundle, so the claimed mitigation does not exist (review finding) and normalizes the keyId to the padded standard base64 the library compares by strict equality — `8f9beb3` fixed a gate/library mismatch where the two accepted disjoint sets and every real iOS attestation would have failed. Missing env throws an infra-classified "not configured" error (the app retries silently at next launch). The verified `publicKey` and `environment` are stored for the assertion-binding epic.

## 6 · Play Integrity path

The challenge binding is a shared contract: the request hash is base64 of SHA-256 of the challenge string ([_attestation.ts](../../../lambda-fns/controllers/attestation/_attestation.ts)), and the decoded token must echo it — either the `requestHash` or `nonce` spelling, either base64 alphabet. The server mints its own OAuth access token with a hand-rolled RS256 service-account JWT (no new dependency), calls the official `decodeIntegrityToken`, then checks package binding, verdicts (`PLAY_RECOGNIZED`/`RECOGNIZED` plus a device-integrity verdict), and an asymmetric freshness window: 10 minutes past (clamped to the challenge TTL — anything older cannot answer a live challenge), 2 minutes future for clock drift. The wire contract is pinned cross-repo with fixed vectors in [tests/device-attestation.js](../../../tests/device-attestation.js).

Review notes: the freshness window is asymmetric — Apple performs no timestamp check at all, while Play rejects tokens more than 2 minutes future (a permanent reject for skewed clocks); and `response.json()` sits outside the try/catch in both Google calls, so a non-JSON error body escapes as a raw SyntaxError instead of an infra-classified, refundable error.

## 7 · Record and revoke

Recording is an upsert on (uuid, platform): reinstall or key loss simply re-attests; the response contract is true-or-error — no path resolves `false`, and verification failures surface as a GraphQL error with reason text only (never proofs, keys, or HMACs).

Review notes: the upsert on (uuid, platform) means a second same-platform device carrying the same uuid overwrites the first device's row; the first device's local skip check then never re-attests it, so under future assertion-binding its assertions would fail against the stored keyId forever. The user model is one uuid per user across N devices (carried via nick+secret) — open item in block 8.

Revocation ([revokeDeviceAttestation.ts](../../../lambda-fns/controllers/attestation/revokeDeviceAttestation.ts)) deletes every row for the uuid — both platforms — lower-cased, idempotent true even with nothing to delete. The app calls it from `resetSecret` before clearing its local record (best-effort; failure never blocks the local reset).

## 8 · The `deviceSecret` drift — schema vs implementation

The two newest commits (`3afc3a6`, `1453edf`) are GitHub Advanced Security autofixes for a "Broken Access Control" finding. They touch **only** [graphql/schema.graphql](../../../graphql/schema.graphql): all three attestation mutations now take a required `deviceSecret: String!` argument, with comments asserting an ownership proof is required.

Nothing behind it exists yet: no controller accepts the parameter ([lambda-fns/index.ts](../../../lambda-fns/index.ts) picks only uuid/platform/nonce/attestation/keyId), no verifier checks it, and the app client (`../WiSaw/src/utils/deviceAttestation.js`) does not send it. The paired plan deliberately deferred the ownership-proof design to deferred-work.md — the autofix added a parameter with no implementation.

Confirmed by the formal review (bmad-review, log entry 5): all three lenses independently found it. AppSync rejects at the gateway before any resolver runs, and the client's silent-retry design means zero attestations ever recorded and zero logs — and no test in either repo catches it (server tests call controllers directly with psql stubbed; the wiring test asserts substrings only; the client mocks its gqlClient). The schema comments assert an ownership proof that no code enforces: `revokeDeviceAttestation` deletes any uuid's rows on format alone, and `recordDeviceAttestation` upserts for any well-formed uuid. That is safe today only because nothing trusts these rows yet — the assertion-binding epic is where it stops being true.

**Decision (user, 2026-12-09):** implement `deviceSecret` — keep the autofix's direction, do not revert. It is a **per-device secret**, not nick+secret: attesting a device must never require a registered identity (anonymous sharing is a product principle; nick+secret exists only to carry the uuid between devices and to establish p2p identity). The unique attestation becomes `(uuid, platform)` + deviceSecret, so a stranger who knows a victim's public uuid cannot overwrite that device's attestation.

What this dissolves:

- The multi-device supersede finding (blocks 4/7): with per-device secrets in the unique key, same-platform devices coexist as separate rows — no more stranding.
- The `updateSecret` doc finding: under per-device secrets, rotating nick+secret should NOT revoke attestations — so AGENTS.md's "resets on every secret set/reset" needs correcting, not a new client call.

**Resolved model (user sub-decisions, 2026-12-09):**

- `deviceSecret` is **per-device and stable for the installation's lifetime** — never rotated, unlike the uuid. The client generates it once at first launch (random), stores it in SecureStore beside the uuid; the server stores a hash like `Secrets.secret`.
- **Unique key on `DeviceAttestations` moves from `(uuid, platform)` to `deviceSecret`** — one row per device. `uuid` and `platform` become stored attributes that re-attestation *updates*: if the device's uuid changes (reset → re-register), the next attestation updates the same row keyed on the device secret. All requested attestations are allowed; nothing is superseded by a sibling device.
- **`revokeDeviceAttestation(uuid, platform, deviceSecret)`** — per-device: deletes only the presenting device's row. A stranger knowing the victim's public uuid can neither overwrite nor delete (no DoS). Identity-wide cleanup with credentials belongs in the assertion epic.
- **Cap on record**: keep the N most recent rows per `(uuid, platform)`, delete older ones in the same upsert statement (N=3) — self-healing bound on table growth and planted-row surface; a non-unique index on `(uuid, platform)` serves this query.
- `deviceSecret: String!` stays on **all three** mutations as the schema already declares it, including `getAttestationChallenge`; challenge rows store the presenting secret's hash so redemption is bound to the same device.

**Joining an existing identity requires registered credentials (user clarification, 2026-12-09):** there is no way for an arbitrary device to use an existing uuid without providing that uuid's already-registered nick+secret. Gate in `getAttestationChallenge` and `recordDeviceAttestation`, in order:

1. Presenting deviceSecret already has a row under this uuid → allow (the original device re-attesting).
2. Else a `Secrets` row exists for this uuid → require nickName+secret and verify against the stored hash — this is exactly the restore/carry-over path `registerSecret` already performs on a new device.
3. Else no rows exist anywhere for this uuid → fresh anonymous identity, allow without credentials.
4. Else (the uuid has attestation rows but no registration) → reject: an existing anonymous identity cannot be joined because there is no registered secret to provide.

Consequence: anonymous identities are **device-bound** — registering nick+secret is what makes an identity portable across devices, which matches the product principle that credentials exist to carry the uuid and establish p2p identity, not to gate first use. This closes the planted-row residual: a stranger can neither add nor join a row under any registered uuid, and cannot join an anonymous one at all. **Correction (2026-12-10, Codacy/ASCAN triage):** the last clause holds only for a uuid with an attestation or registration row. An existing but never-attested, unregistered anonymous uuid (photos in feeds, no rows) reads as case 3 "fresh" to any caller, so a stranger can attest it first and the real owner is locked out by case 4; and `registerSecret`'s create branch can mint credentials for any uuid, after which case 2 accepts the attacker. Both recorded in `deferred-work.md` (2026-12-10); hardening scheduled as a follow-up build.

Residuals carried into the assertion epic (accepted trade-offs): cap-deleting a live device's row strands it client-side until that device's next install/reset, because the local skip check never re-attests — bounded to the 4th+ same-platform device under one identity; and cap-exhaustion by a uuid-knower delays honest issuance up to the 10-minute TTL, then self-heals. Trust rules for which row wins at assertion time belong in that epic.

Implementation note: this is a real feature now, not an autofix revert — the schema gains optional `nickName`/`secret` arguments on `getAttestationChallenge` and `recordDeviceAttestation` (the joining case only; revoke stays per-device via deviceSecret alone), and controllers/dispatcher/migrations/client all gain the arguments. AGENTS.md's "resets on every secret set/reset" must be corrected to register/reset only (nick+secret rotation does not touch attestations).

## 9 · Periphery: env keys, runtime bump, tests

- [.env.sample](../../../.env.sample) — five attestation key names documented; values empty (secrets stay in per-env `.env`).
- [lib/resources/lambdas.ts](../../../lib/resources/lambdas.ts) — the resolver Lambda moves NODEJS_22_X → NODEJS_24_X to match `node-app-attest`'s engines floor; this affects every mutation on that function, not just attestation.
- [lib/utilities/attestationEnv.ts](../../../lib/utilities/attestationEnv.ts) — synth-time warnings for empty attestation keys, because the client hides runtime failures by design.
- [package.json](../../../package.json) — `node-app-attest` pinned at exactly 2.2.0.
- [tests/device-attestation.js](../../../tests/device-attestation.js) — 37 cases: lifecycle, replay, device binding, expiry, refund, verdicts, cross-repo vectors, additive wiring, and a real `require` smoke test of the Apple verifier.
- `.gitignore` — `wisaw-516915-4788b40eba38.json` (a local GCP service-account file) added in `675d808`.
- [AGENTS.md](../../../AGENTS.md) — **changed during review**: the dead "capture contract" bullet (pointing at deleted `captureRecord.ts` / `tests/device-bound-capture.js`) was removed per user direction.
- [.github/instructions/db-migrations.instructions.md](../../../.github/instructions/db-migrations.instructions.md) — **changed during review**: its "documented exceptions" section no longer cites the rolled-back DeviceSecrets/CaptureNonces migrations; it now records the live attestation migrations' departures (TEXT uuid, natural keys, BIGINT epoch ms). The two new migration headers' dangling references to that removed exception were fixed in the same edit.
- `.codacy.yml` — new 2-line file excluding `.agents/skills` from Codacy analysis (`b1e564d`).
