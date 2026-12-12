---
title: 'resetSecret becomes a real forgotten-secret reset: takes nickName + newSecret, attestation-gated; UI reuses the attach form'
type: feature
ticket: ''
created: '2026-12-10'
status: built
baseline_revision: 'WiSaw.cdk 8dfb8fa788318730ee5c7bea5dd6fb3dda183ce5; WiSaw d51eceb2a871f152ded7ce87866258b1054db9d7'
route: 'full'
route_source: 'auto'
risk: 'high'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 0
context:
  - _bmad-output/plan-attestation-join-and-gated-reset.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `resetSecret(uuid, deviceUUID, platform): Boolean!` is a pure gate that mutates nothing — the app-side "reset" is an identity DETACH (local abandon + new uuid). The user wants reset to mean "I forgot my secret, let me set a new one" without knowing the old one, authorized by the device's live attestation instead of the old secret.

**Approach:** Redefine `resetSecret` as `resetSecret(uuid, nickName, deviceUUID, platform, newSecret): Boolean!` — the attestation gate (live `DeviceAttestations` row for (uuid, deviceUUIDHash)) stays; on pass, the server UPDATEs the `Secrets` row's secret to `_hash(newSecret)` and returns `true`. The new secret exists ONLY as the server-side hash — never returned or persisted by the server. The app's screen offers Nickname (autocompleted from the store when attached) + New secret + Confirm secret — reusing the attach/creation form UX — and on success keeps the identity (uuid + nick), no local abandon.

**Decisions (2026-12-10):** (1) Detach drops the server gate — local abandon + existing best-effort `revokeDeviceAttestation`; resetSecret returns `Boolean!` (renegotiated from `Secret!` by the user the same day: the new secret must never travel back to the client — it lives only as the server hash; the (uuid, deviceUUIDHash) gate already restricts reset to a device carrying the identity's attestation). (2) nickName must equal the registered nick for the uuid (case-insensitive); mismatch throws — no rename semantics. (3) Reset entry is a new "Forgot secret? Reset" action row on the active-identity view. (4) The stored ATTESTATION_RECORD_KEY survives a successful reset, unchanged (identity persists, same posture as secret rotation).

## Boundaries & Constraints

**Always:**
- Both repos, existing branch `feat/device-bound-capture` (user directive).
- Attestation gate unchanged in substance: same `attestContext` validation + same row query; no row → throw, no write.
- Reset never requires or accepts the old secret; nothing else about identity is recoverable server-side.
- Max cyclomatic complexity 8; lint changed files (`HOME="$TMPDIR" npx ts-standard <files>`).
- GraphQL four-file rule (schema, controller, `lambda-fns/index.ts` getArgs, resolvers entry) verified.

**Never:**
- No new mutation or separate gate mutation; no change to `registerSecret`/`updateSecret`/`revokeDeviceAttestation` semantics.
- No secret persistence added to client storage (decision 2026-12-10 stands: nick+secret are human-held).
- No `deletePhoto`/non-attestation APIs, no `.env` commits, no deploy commands.
- Server-side attestation row is NOT deleted by a successful reset (identity persists by design).
</frozen-after-approval>

## Code Map

Backend (WiSaw.cdk):
- `lambda-fns/controllers/secrets/reset.ts` -- current gate-only impl; `attestContext` import from `../attestation/_attestation`; BE-1 try/finally-clean shell to keep
- `lambda-fns/controllers/secrets/register.ts` -- reuse: `_hash`, nickName regex `/^[\u00BF-\u1FFF\u2C00-\uD7FF\w_-]{5,255}$/`, secret length 5..100 checks (note: register's max is `maxNickNameLength=100`)
- `lambda-fns/controllers/secrets/update.ts` -- pattern for the UPDATE ... RETURNING * + `plainToClass(Secret, ...)` return; its WHERE includes old-secret hash (drop for reset — no old secret)
- `graphql/schema.graphql` (~L436-445) -- resetSecret block + comment to rewrite; `Secret!` type already exists (uuid, nickName, createdAt, updatedAt)
- `lambda-fns/index.ts` (~L310) -- `resetSecret.getArgs` gains nickName + newSecret
- `lib/resources/resolvers.ts` (~L45) -- fields entry already exists; untouched
- `tests/device-attestation.js` -- RST-1/2/3 reset cases + wiring pin to rewrite

App (WiSaw):
- `src/screens/Secret/reducer.js` -- `RESET_SECRET` gql doc, `assertResetAllowed`, and `resetSecret()` rewrite; `revokeAttestation` stays (detach path uses it)
- `src/screens/Secret/index.js` -- `handleReset` (detach confirm) today calls `reducer.resetSecret`; creation-form block (NicknameInputField + SecretInputField x2 + PasswordStrengthIndicator + Button) is the UX to reuse for reset
- `src/screens/Secret/utils/validation.js` -- `validateAllFields` reused as-is
- `src/screens/Secret/__tests__/resetSecret.test.js` + `testUtils/secretMocks.js` -- mock dispatch on mutation doc; rewrite expectations
- `src/utils/deviceAttestation.js` -- `getAttestationContext`/`getStoredDeviceUUID` unchanged; reset requires a context (no "skip gate" branch any more)
- `src/consts.js` -- SECRET_KEY/NICK_NAME_KEY/UUID_KEY/ATTESTATION_RECORD_KEY as-is

## Tasks & Acceptance

**Execution:**
- [x] `lambda-fns/controllers/secrets/reset.ts` -- rewrite: gate (attestContext + row check) then SELECT nickName row / UPDATE secret hash; validate nickName + newSecret lengths; return Secret; keep BE-1 shell
- [x] `graphql/schema.graphql` -- new signature + comment
- [x] `lambda-fns/index.ts` -- getArgs `[args.uuid, args.nickName, args.deviceUUID, args.platform, args.newSecret]`
- [x] `tests/device-attestation.js` -- gate reject, nick mismatch, happy path update, validation rejects, wiring pin
- [x] `../WiSaw/src/screens/Secret/reducer.js` -- `resetSecret({uuid, nickName, secret, topOffset})`: mutate with new args, require true/Secret payload, store nick, clear ATTESTATION_RECORD_KEY only if record's uuid differs (else keep — identity persists), no local uuid abandon
- [x] `../WiSaw/src/screens/Secret/index.js` + components -- reset flow: entry point on active-identity view opening nick (autocompleted) + new secret + confirm form; submit calls reducer.resetSecret
- [x] `../WiSaw/src/screens/Secret/__tests__/resetSecret.test.js` (+ mocks) -- rewrite for new semantics

**Acceptance Criteria:**
- RST-A: WHEN resetSecret is called with valid args whose (uuid, deviceUUIDHash) has a live DeviceAttestations row, THEN the Secrets row's secret is the SHA-256 of newSecret and the mutation returns true (the secret itself is never returned).
- RST-B: WHEN no live attestation row exists, THEN it throws and writes nothing.
- RST-C: WHEN nickName does not match the row's stored nickName (case-insensitive), THEN it throws.
- RST-D: WHEN the device forgets its secret and completes the reset form with the autocompleted nick, THEN the device keeps uuid+nick and the app reports success.
- RST-E: WHEN the client's updateSecret/detach flows run unchanged, THEN their behavior and the `revokeDeviceAttestation` mutation are unaffected.

## Implementation Notes

- Backend: `reset.ts` rewritten (validate → attestation gate → nick match → UPDATE secret hash → return Secret); schema signature `resetSecret(uuid, nickName, deviceUUID, platform, newSecret): Secret!`; `index.ts` getArgs updated; resolvers entry pre-existing. Test helper gained an `UPDATE "Secrets"…RETURNING` stub rule.
- App: `reducer.resetSecret({uuid, nickName, secret})` mutates and keeps identity; old detach logic exported as `detachIdentity` (no server gate, best-effort revoke); new "Forgot Secret? Reset" `ActionRow` + reused attach-form components; the two forms are mutually exclusive.
- Review patch (see Triage Log): nickName ceiling aligned to register's 255.
- Verification (2026-12-11, user-decided, no code change): the attestation joining gate already enforces the hard rule — attesting an already-registered UUID requires nick+secret (Case 2 credentials) or a registerSecret-issued join grant; only the FIRST device for a UUID can attest without prior credentials (via the grant written when it registers). Case 4 + HARD-2 refuse unjoined attested/photo-owning uuids; Case 1 re-attests only a device already holding a (deviceUUIDHash, uuid) row. CORRECTION (2026-12-11): legacy devices have NO attestation rows before this release, so Case 1 cannot cover their first launch — a legacy device with the nick but not the secret (secrets are not stored client-side) is rejected at Case 2 and must have the user re-enter the secret once before it can attest. That lockout is the hard rule working as specified, not a gap. A "deviceUUID + nick, no secret" gate case was considered and rejected. Known orthogonal quirk (no action): the gate's registered-credentials lookup uses LOWER("uuid") while the record upsert/revoke key on the raw uuid string — a mixed-case uuid would fork attestation rows; the app only ever stores one canonical lowercase uuid.
- User renegotiation (2026-12-10, post-build): return type `Secret!` → `Boolean!` — the new secret stays server-side as a hash only, and the (uuid, deviceUUIDHash) gate is what restricts reset to the attested device. Controller returns true (no plainToClass/Secret model import), schema + reducer gql doc dropped the selection set, client aborts unless the payload is exactly `true`, backend test pins `expect(result).to.equal(true)` + schema pin `: Boolean!`, app test loops null/false/row-object payloads all rejected.
- Deploy note: the new mutation signature requires the AppSync schema push and both repos to ship together; an old app against the new schema breaks reset (not detach).

## Plan Change Log

## Review Triage Log

- Pass 1 (2026-12-10, lens: quick). Verdicts: 0 high / 1 medium / 0 low / 0 false / 0 maybe-false.
  - **medium / patch** — "reset.ts caps nickName at {5,100} while registerSecret accepts {5,255}, so 101–255-char nick identities (creatable via the public registerSecret mutation) can never reset; the comment claims it follows register exactly." Real: plan's Code Map named register's regex verbatim for reuse. Fixed: nickNamePattern now uses register's `{5,255}` with a corrected comment; regression pin added (`device-attestation.js`: a 150-char nick passes validation and reaches the gate). Suite 81/81, ts-standard clean. Implementation subagent was launched synchronously and could not be re-engaged — patch applied by the orchestrator per step-04 fallback.

## Design Notes

- Gate ordering: validate args → gate row check → nick match → UPDATE. Extract helpers to keep CCN ≤ 8.
- Secret length rule: follow register (5..100) so all client-facing rules agree; update's 5..512 is a pre-existing outlier — do not touch it here.
- App reducer: on success `storeNickName(returnedNick)` + `setUuid(uuid)` echo; reuse attach-form components rather than duplicating JSX.

## Verification

**Commands:**
- `npx mocha --exit --require @babel/register tests/device-attestation.js` -- expected: all pass incl. rewritten RST cases
- `npx tsc --noEmit` -- expected: clean
- `HOME="$TMPDIR" npx ts-standard lambda-fns/controllers/secrets/reset.ts lambda-fns/index.ts` -- expected: clean
- WiSaw: `npx jest src/screens/Secret --silent` -- expected: all pass incl. rewritten resetSecret tests