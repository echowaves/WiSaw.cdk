# Incident record — launch attestation 100% broken in prod (2026-12-11)

Date: 2026-12-11. Branch: `feat/device-bound-capture` (both repos).
Paired app-side record: `../WiSaw/_bmad-output/initiative-feed-targeting-from-lists/` (attestation plans there).

## Symptom

After the first production release containing launch attestation (TestFlight build 7.6.5/751,
backend deployed from this branch), the prod database held **zero rows** in
`AttestationChallenges`, `DeviceAttestations`, and `DeviceJoinGrants` — no attestation attempt
ever completed, for any device. The app-side flow is silent by design (fail → log → retry next
launch), so nothing was user-visible.

## Diagnosis path

1. Zero `AttestationChallenges` rows proved the failure was client-side-or-earlier (the
   challenge INSERT never ran), not a verification rejection.
2. A real-device dev build attached to Metro surfaced the first server error verbatim:
   `Device attestation deferred to next launch: function lower(uuid) does not exist`.
3. After the first fix deployed, the same log line surfaced the second failure:
   `Device attestation deferred to next launch: try different combination of nickName/secret`
   — the joining gate's case-2 rejection for identities **stranded by the outage** (see below).

## Root cause 1 — `LOWER(uuid)` on native uuid columns (fix: `5d38e35`)

The joining gate (`assertAttestationJoiningAllowed`, run by `getAttestationChallenge` on every
launch) probed `LOWER("uuid") = $1` against `Secrets.uuid` and `Photos.uuid`. Both are native
Postgres `uuid` columns (`Sequelize.UUID` in their create-table migrations), and Postgres has no
`lower(uuid)` overload — every challenge request threw before the INSERT. The same pattern also
sat in the resetSecret lookup. `DeviceAttestations.uuid` is TEXT by design and was unaffected.

Fix: `WHERE "<col>" = $1::uuid` on the three native-uuid probes. Native uuid values are stored
canonically and `$1::uuid` parses any input casing, so the D1 case-insensitive contract is
preserved (and `Photos.uuid`'s index becomes usable). The tests mocked `psql` and never saw the
SQL, which is why the suite stayed green through the outage.

## Root cause 2 — create branch never vouched its creator (fix: `9e8520d`)

`writeJoinGrant` ran only in `registerSecret`'s join branch. The design assumes the owner
attests **before** registering (gate case 1 then covers all silent re-attestations). An identity
created **without** a pre-existing `DeviceAttestations` row — i.e. registered during the outage
window, or on a device that cleared its SecureStore — therefore never satisfied gate case 2
(null-credential launch attestation, no credentials to match, no grant): the owner was locked
out of attestation and of attestation-gated `resetSecret` permanently.

Fix: the create branch now calls `writeJoinGrant(uuid, deviceUUID)` after the successful Secrets
insert (same best-effort posture: absent/malformed deviceUUID skips the grant, never fails the
registration). Case 1 takes over from the creator's first successful record.

## Stranded identities — ALL pre-attestation identities, not just the outage window

**Scope corrected 2026-12-11 19:44 after prod data inspection.** The initial analysis framed
stranding as an outage-window artifact. It is not: the joining gate rejects **every identity
registered before the attestation feature existed** the same way — `Secrets` row present, zero
`DeviceAttestations` rows (the feature did not exist to write one), zero grants, and null-credential
launch attestation rejected at case 2. Prod confirms it: the newest `Secrets` row is 2026-11-30,
predating the branch (attestation work began 2026-12-05). Every existing user with a secret
exhibits exactly the test device's behavior. Neither attestation plan
(`plan-attestation-join-and-gated-reset.md`, `plan-attestation-reset-on-secret-change.md`)
considered existing identities — there is no migration path for them in the current design.

These identities have a `Secrets` row but no attestation row and no
grant. Every launch attestation for them is rejected at case 2 until the device re-presents
credentials. **Server-side data repair is impossible**: the device's `deviceUUID` was never
persisted server-side for these identities (it appears only in attest requests, which left no
rows, and in unstored `registerSecret` args), so there is no source to backfill grants from.
Adding a credential-less re-vouch mutation would be an identity-hijack vector (the uuid is public
in every feed; a deviceUUID is free to mint), so none was added.

The gate's rejection is **correct by design** under the current trust model: the uuid is public
(every feed returns it), no ownership proof exists, and a credential-less re-vouch would let any
device attest any known identity. The missing piece is a migration path for pre-attestation
identities, not a gate change.

**Recovery (no code change, current app + fixed backend):**

1. Detach the identity in the app — mints a fresh uuid; launch attestation then passes as an
   unregistered device and writes a `DeviceAttestations` row.
2. Re-attach with the **same nick + secret** — `registerSecret` takes the join branch
   (credentials match), writes a grant for the presenting device, and returns the original
   identity's uuid; the next attestation passes case 2 via the grant, then case 1 via its own row.
   Photos and content bound to the original uuid are preserved.

An owner who has **forgotten** the secret of a stranded identity is stuck by design
(`resetSecret` is attestation-gated and there is no attestation row to gate on): the old identity
stays unreadable; they can create a new identity. Recorded as an accepted residual, matching the
`9e8520d` commit note.

## Verification

- `npx mocha --exit --require @babel/register tests/device-attestation.js` — 87 passing at
  `9e8520d`, including the new create-branch grant pins (write side + replayed gate passage) and
  the malformed-deviceUUID no-grant pin.
- Prod confirmation checklist after the fixes deploy: launch a TestFlight build → a row appears in
  `AttestationChallenges` (consumed) and `DeviceAttestations` (environment `production`); a dev
  build against prod will attest in the **development** App Attest environment and is correctly
  rejected unless `APP_ATTEST_ALLOW_DEVELOPMENT` is on — final verification must use a
  distributed build.

## Resolution path — `verifyIdentity` mutation (Option B, chosen 2026-12-11)

User decision: backend-driven migration (not an app-side reuse of `registerSecret`'s join
branch, not deferral). Implemented on `feat/device-bound-capture`:

- **New mutation `verifyIdentity(uuid: String!, nickName: String!, secret: String!, deviceUUID: String!): Boolean!`**
  — `lambda-fns/controllers/secrets/verify.ts`. Looks the `Secrets` row up by uuid
  (`$1::uuid`, native-column contract), runs the shared `assertCredentialsMatch` oracle
  (same error surface as gate case 2 / register's join branch), then vouches the presenting
  device via the **exported** `writeJoinGrant` from `register.ts` (same TTL/binding as both
  register branches). Nothing is rotated, returned, or written beyond the grant. Chosen over
  extending `updateSecret` because rotation must not be a side effect of re-attestation.
- Four-file wiring per `.github/instructions/graphql-operations.instructions.md`:
  `graphql/schema.graphql`, `lambda-fns/index.ts` (import + dispatcher entry),
  `lib/resources/resolvers.ts` (CDK resolver mapping), controller.
- Tests: `tests/device-attestation.js` describe `verifyIdentity — pre-attestation identity
  migration (VID)` — VID-1 grant write + null-credential gate replay, VID-2/3 wrong-secret
  and wrong-nick rejects (no writes), VID-4 unknown uuid, VID-5 malformed args before any DB
  work, VID-6 mixed-case uuid, VID-7 BE-1 connection hygiene on both paths, VID-8 the
  four-file wiring pin. Suite: 95 passing.

**App half landed same day:** WiSaw `c5b442e2` adds the "Re-verify Identity" action to the
Secret screen's attached view (reducer `verifyIdentity` → this mutation → record clear +
immediate re-attestation; VID-C tests; plan in that repo's
`_bmad-output/initiative-feed-targeting-from-lists/plan-verify-identity-migration.md`). No
native change — ships via OTA update or a dev-build reload. Still open: the product decision
on proactively prompting pre-attestation users (nothing trusts attestation rows yet).
**Deploy note:** end-to-end is inert until `cdk deploy` ships the schema + resolver mapping +
lambda AND the client update ships; until then the interim recovery for a stranded device
stays detach-and-re-attach.

## Contract confirmation (user-stated rule, 2026-12-11)

> **REVISED same day** (plan-attestation-nick-carrying.md in the app repo): the client now
> carries the STORED nick on launch attestation (the device holds the nick; only the secret
> is never persisted), and gate case 2 gained the **legacy nick-only exception**: a row
> created before `LEGACY_IDENTITY_CUTOFF_MS` accepts a matching-nick presentation with NO
> secret at all — the migration heal path for the stranded population. Post-cutoff rows
> keep full-credentials-or-grant. A present-but-wrong secret never takes the exception.

Restated by the user and verified against `assertAttestationJoiningAllowed`:
an existing device attests with only what it holds (uuid + deviceUUID — case 1);
attestation for the same uuid from a DIFFERENT deviceUUID always expects nick
AND secret (case 2 — nick alone never satisfies `assertCredentialsMatch`;
case 4/HARD-2 refuse joins of anonymous attested uuids outright). The only
sanctioned exception is the join-grant path, which is transitively compliant:
grants are created exclusively by calls that presented nick+secret
(`registerSecret` join/create, `verifyIdentity`). The client sends
`nickName: null` in attest mutations although the nick is stored (decision
2026-12-10) — no pass-path uses nick alone, by design. Full write-up with the
option analysis: WiSaw
`_bmad-output/initiative-feed-targeting-from-lists/plan-verify-identity-migration.md`
("Attestation contract confirmation").

## Process note

Both failures shipped green: the resolver tests stub `psql` (no SQL was ever executed against a
real database in CI — there is none), and the join-gate design assumption ("owner attests before
registering") was never exercised in the outage-window ordering. The regression pins added with
the fixes assert emitted SQL text and replay the gate; a database-backed integration pass over the
attestation controllers remains future work.