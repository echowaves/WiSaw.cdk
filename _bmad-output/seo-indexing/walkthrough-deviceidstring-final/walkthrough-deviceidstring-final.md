# Walkthrough: deviceIdString attestation — final state

**Target:** branch `feat/device-bound-capture` @ WiSaw.cdk `43055da`, WiSaw `71bb4c70` (PR #19, both repos). Built 2026-12-09 from [plan-device-id-string-attestation.md](../plan-device-id-string-attestation.md); Quick-lens review triaged the same day.

Current block: **4 — The joining gate and wire contract**.

## Review state

- [x] 1 — Intent
- [x] 2 — Broad strokes
- [x] 3 — Data model: the hash-keyed attestation table
- [ ] 4 — The joining gate and wire contract *(current)*
- [ ] 5 — Record, cap, and per-device revoke
- [ ] 6 — Client attestation lifecycle
- [ ] 7 — Investigation: why is the secret stored on the device?
- [ ] 8 — Periphery

---

## 1 — Intent

From the plan's frozen intent block (approved by you 2026-12-09 after three rounds of clarification):

> **Success signal:** a first device attests anonymously at launch; a second device can attest under an existing uuid only by presenting that uuid's registered nick+secret; a stranger who knows a public uuid can neither overwrite, join, nor delete another device's attestation row; both repos' tests prove the gate.
>
> **Problem:** `DeviceAttestations` was keyed on `(uuid, platform)` while uuids are public bearer ids — any caller could supersede/join/delete rows under a known uuid, and same-platform devices of one identity overwrote each other (stranding).
>
> **Approach:** implement the locked Block 8 model with final naming: `deviceIdString` is a random string minted once on first app open, stored in SecureStore, never changes on that device — the only identifier bound to the native attestation proof. It becomes the unique key of `DeviceAttestations` (SHA-256-hashed server-side); uuid/platform become stored attributes updated on re-attestation; a four-case joining gate (nick+secret required only when joining an existing identity); per-device revoke; cap N=3 rows per (uuid, platform). Scope is attestation *initialization* across front and backend — validating requests against recorded attestations is a separate later initiative.

Source: [plan-device-id-string-attestation.md](../plan-device-id-string-attestation.md), `<frozen-after-approval>` block.

## 2 — Broad strokes

Five entry points, in the order the mechanism reads:

1. [graphql/schema.graphql](../../graphql/schema.graphql) (L549–591) — the wire contract: three attestation mutations, each taking `deviceIdString: String!`; challenge and record also take optional `nickName`/`secret` for the joining path.
2. [lambda-fns/controllers/attestation/_attestation.ts](../../lambda-fns/controllers/attestation/_attestation.ts) — the shared brain: format bound on deviceIdString, the four-case joining gate, cap constant N=3.
3. [migrations/20261206120001-create-device-attestations.js](../../migrations/20261206120001-create-device-attestations.js) — the data model: one row per device, keyed on the hash.
4. [src/utils/deviceAttestation.js](../../../../WiSaw/src/utils/deviceAttestation.js) (app repo) — the client lifecycle: mints deviceIdString once, runs the launch flow, stores stored credentials.
5. [src/screens/Secret/reducer.js](../../../../WiSaw/src/screens/Secret/reducer.js) (app repo) — where identity actions (register/update/reset) touch attestation and secret storage.

## 3 — Data model: the hash-keyed attestation table

The natural key of `DeviceAttestations` is now `deviceIdStringHash` — SHA-256 hex of the client-minted string, unique. `uuid` and `platform` are plain stored attributes (updated on re-attestation under a rotated uuid), with a non-unique `(uuid, platform)` index serving the cap count. Nothing in the table is secret: the raw deviceIdString crosses the wire on every mutation but is never logged and never stored unhashed; attestation proofs are public data.

The sibling migration [20261206120002-create-attestation-challenges.js](../../migrations/20261206120002-create-attestation-challenges.js) stores the presenting deviceIdString's hash on each challenge row — that is what binds a minted nonce to the device that requested it (BIND-1): a stolen nonce is useless on any other device.

Both migrations were unreleased, so they were amended in place rather than backfilled — the table has never existed in any environment.

## 4 — The joining gate and wire contract

The whole security argument lives in one helper: [assertAttestationJoiningAllowed](../../lambda-fns/controllers/attestation/_attestation.ts) (L60–93), four cases in order:

1. **Own row exists** (this deviceIdStringHash already attested under this uuid) → re-attest, allowed, no credentials.
2. **Identity is registered** (a `Secrets` row exists for the uuid) → joining requires the registered nick+secret to match; mismatch throws.
3. **Nothing anywhere for the uuid** → fresh anonymous identity, allowed with no credentials.
4. **Attested but unregistered** → anonymous identities are device-bound; joining throws ("cannot be joined from another device").

The gate runs at **two** points: in [getChallenge.ts](../../lambda-fns/controllers/attestation/getChallenge.ts) *before* a nonce is minted (a rejected joiner burns nothing), and again in [recordDeviceAttestation.ts](../../lambda-fns/controllers/attestation/recordDeviceAttestation.ts) *after* the challenge is consumed (GATE-5 — rows can move between the two checks). A record-time gate rejection propagates outside the proof-verification try/catch, so it consumes the nonce by design: same semantics as a rejected proof.

Wire side (four-file rule): [schema.graphql](../../graphql/schema.graphql) args → controllers → dispatcher `getArgs` in [lambda-fns/index.ts](../../lambda-fns/index.ts) → resolver entries. deviceIdString is shape-checked before any DB work or nonce consumption (FMT-1: non-empty, ≤128 chars — the server only bounds what it is willing to hash).

## 5 — Record, cap, and per-device revoke

[recordDeviceAttestation.ts](../../lambda-fns/controllers/attestation/recordDeviceAttestation.ts): verifies the native proof (App Attest or Play Integrity), confirms the challenge nonce was minted for *this* deviceIdStringHash (BIND-1 consume check), re-runs the gate, then upserts on `deviceIdStringHash` — re-attesting under a rotated uuid updates the same row instead of superseding siblings (ROT-1).

The cap (CAP-1) is two statements: count rows for `(uuid, platform)`; if over N=3, delete the oldest beyond the third via a separate `DELETE ... ctid IN (... ORDER BY attestedAt DESC OFFSET 3)`. A trimmed device's row is gone — its next launch hits gate case 2 or 4, which is exactly where stored credentials (block 7) earn their keep.

[revokeDeviceAttestation.ts](../../lambda-fns/controllers/attestation/revokeDeviceAttestation.ts): per-device delete on the three-key `(uuid, platform, deviceIdStringHash)` — idempotent true. A stranger holding a public uuid cannot revoke (or DoS) another device's row because they would need that device's deviceIdString.

## 6 — Client attestation lifecycle

[src/utils/deviceAttestation.js](../../../../WiSaw/src/utils/deviceAttestation.js): on first launch it mints deviceIdString — 32 random bytes → 64-hex via expo-crypto — and persists it to SecureStore under [DEVICE_ID_STRING_KEY](../../../../WiSaw/src/consts.js); it never changes on that device. The launch flow: read stored uuid + platform + deviceIdString, attach stored nick+secret when *both* are present (a partial pair is never sent), fetch challenge, produce the native proof (iOS App Attest / Android Play Integrity), record on server, save the local record. Concurrent launches dedup through an in-flight map so a fast remount burns one nonce, not two.

[src/screens/Secret/reducer.js](../../../../WiSaw/src/screens/Secret/reducer.js) is where identity actions meet attestation: `registerSecret` persists the secret and clears the local record (re-attest next launch), revoking the *previous* uuid's row only when the uuid changed; `updateSecret` persists the rotated secret but does **not** touch attestations (rotation keeps the same uuid — the deviceIdString-keyed row stays valid); `resetSecret` revokes the presenting device, deletes the stored secret, and keeps deviceIdString (the enclave key and device id outlive identity).

## 7 — Investigation: why is the secret stored on the device?

*(Your question for this walkthrough.)*

**What was built (option A, your decision 2026-12-09):** after a successful `registerSecret` or `updateSecret`, [reducer.js](../../../../WiSaw/src/screens/Secret/reducer.js) persists the secret to SecureStore (`storeSecret`, L288); at launch, [getStoredCredentials](../../../../WiSaw/src/utils/deviceAttestation.js) (L136) re-attaches nick+secret whenever both are present. The stated purpose: a device whose server row was lost self-heals through gate case 2 on next launch with no user action.

**What the investigation found:** for a device that still has its row, re-attestation is gate **case 1** — no credentials needed at all. Stored credentials are only ever *consumed* when the device's row is gone but it still holds the uuid — i.e., after cap-trim (block 5) or any future server-side cleanup. That is the entire self-healing value of option A: one re-entry of nick+secret avoided, in a scenario that happens at most once per 4th same-platform device.

**The cost:** the portable credential — the one thing that moves identity between devices — now lives in SecureStore on every device that ever registered or rotated. Compromising any single device leaks it. In your model the secret is human-held: you know it, you type it into a new device when moving, and if you forget it, you reset it from one of your already-attested devices.

**One gap against your model today:** "an attested device should be able to reset the secret" is not what [updateSecret](../../lambda-fns/controllers/secrets/update.ts) implements — rotation is authorized by *knowledge of the old secret* (the UPDATE matches on its hash), with no device proof involved. Proof-based authorization ("this request comes from a recorded attested device") is exactly the later validation initiative that was scoped out of this build. With option A, an attested device can rotate today only because it happens to have the old secret stored — not because it is attested.

**The fork:**

- **Keep option A** — convenience in the trim/loss scenario; credential replicated on N devices.
- **Drop persistence** — remove `storeSecret`/`getStoredCredentials` (and their tests); moving identity always means you typing nick+secret into the new device; a trimmed device re-enters once. Then the later validation initiative adds "attested device resets secret without knowing the old one," which is what makes forgetting it non-fatal. The joining gate itself is unchanged either way.

Open for your decision in this block: keep, drop, or defer to the validation initiative with a note.

## 8 — Periphery

- [tests/device-attestation.js](../../tests/device-attestation.js) (cdk) — 50 cases: gate matrix incl. record-time rejection, BIND-1 consume mismatch, CAP-1 trim failure, per-device revoke, plus stubbed-fetch Google-path tests (valid round-trip, non-JSON → infra, 4xx → infra, malformed service-account JSON → unparseable).
- [WiSaw client tests](../../../../WiSaw/src/utils/__tests__/deviceAttestation.test.js) — three files, 31 cases: mint-once, stored-credentials attachment, per-device revoke call sites, record-clear semantics.
- [AGENTS.md](../../AGENTS.md) (cdk) — attestation bullet corrected to the built model; the **app-repo** AGENTS.md bullet is still stale and was deferred (agent-context file) — see [deferred-work.md](../deferred-work.md).
- [db-migrations.instructions.md](../../.github/instructions/db-migrations.instructions.md) — documented-exceptions section updated for the TEXT uuid / no surrogate PK departure.
- BMad records: plan marked built; supersession note added to the legacy paired plan in the app repo ([plan-attestation-reset-on-secret-change.md](../../../../WiSaw/_bmad-output/initiative-feed-targeting-from-lists/plan-attestation-reset-on-secret-change.md)) marking its two now-outdated acceptance criteria.
