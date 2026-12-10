# Walkthrough: deviceUUID rename — the per-device identifier, renamed and made a real UUID

**Target:** branch `feat/device-bound-capture` @ WiSaw.cdk `dda4bd3`, WiSaw `e74c7177` (PR #19, both repos). Built 2026-12-10 from [plan-deviceuuid-rename.md](../plan-deviceuuid-rename.md). Block 1 carried a Formal review move: full four-lens pass found one real client defect (RN-1 carry-over destroyed on delete failure — fixed, ddf8f137) and one mis-recorded deferral (db-migrations instructions — entry now real, c341db3); everything else deferred or rejected. See the plan's ## Code Review block.

Current block: **1 — Intent**.

## Review state

- [ ] 1 — Intent *(current)*
- [ ] 2 — Broad strokes: the renamed surface in both repos
- [ ] 3 — Server: assertValidUuid swap and renamed columns
- [ ] 4 — Client: uuidv4 mint and the SecureStore key migration
- [ ] 5 — Periphery: deferred rewrites, deploy order, PR-note

---

## 1 — Intent

From the plan's frozen intent block (your instruction 2026-12-10, refined by two answers mid-build):

> **Problem:** The per-device identifier added in the deviceIdString attestation build (2026-12-09) is named `deviceIdString` in both repos; the user wants the concept called `deviceUUID` everywhere — wire contract, server columns, client storage, tests, and living guidance docs.
>
> **Approach:** Rename plus one deliberate validation upgrade. `deviceUUID` replaces `deviceIdString` at every layer in one coordinated change per repo: GraphQL schema args, controller signatures, TypeScript identifiers, SQL column `deviceIdStringHash` → `deviceUUIDHash` (migrations unreleased — amended in place), test fixtures, SecureStore key rename on the client, living docs. On top of the rename, `deviceUUID` becomes a real standard UUID: the client mints it with `uuidv4()` (the same package used for the identity uuid), and the server validates it with `assertValidUuid` — the same helper every other lambda uses — replacing the length-only `assertValidDeviceIdString`. The schema type stays `String!` (the schema has no UUID scalar). Historical BMad records keep the old name.

Source: [plan-deviceuuid-rename.md](../plan-deviceuuid-rename.md), `<frozen-after-approval>` block.

## 2 — Broad strokes: the renamed surface in both repos

The rename touches one concept flowing end to end; read it in wire order:

1. [graphql/schema.graphql](../../graphql/schema.graphql) (L549–591) — the three attestation mutations now take `deviceUUID: String!`; comments reworded.
2. [lambda-fns/index.ts](../../lambda-fns/index.ts) (L118, L271, L275, L279) — dispatcher interface field + three `getArgs` entries forward the renamed arg.
3. [lambda-fns/controllers/attestation/](../../lambda-fns/controllers/attestation/) — all three controllers: parameter, local (`deviceUUIDHash`), SQL columns, and the new `assertValidUuid(deviceUUID, 'deviceUUID')` call.
4. [../WiSaw/src/utils/deviceAttestation.js](../../../../WiSaw/src/utils/deviceAttestation.js) — mints with `uuidv4()`, `getStoredDeviceUUID`/`ensureDeviceUUID`, gql docs send `deviceUUID`.
5. [../WiSaw/src/consts.js](../../../../WiSaw/src/consts.js) — `DEVICE_UUID_KEY = 'wisaw_device_uuid_v4'` + `LEGACY_DEVICE_ID_STRING_KEY` for the carry-over read.

## 3 — Server: assertValidUuid swap and renamed columns

Two server concerns ride the rename. (a) Validation: the custom length-only `assertValidDeviceIdString` + `ATTESTATION_DEVICE_ID_STRING_MAX_LENGTH` are deleted; both challenge and record controllers now call `assertValidUuid(deviceUUID, 'deviceUUID')` — the helper the identity uuid and every other lambda already use — at the same pre-write/pre-consume positions, so a malformed deviceUUID still burns nothing (matrix row RN-4). (b) Persistence: both unreleased migrations rename `deviceIdStringHash` → `deviceUUIDHash` in place, including the unique index `uq_DeviceAttestations_deviceUUIDHash`; the table has never existed in any environment so no new migration and no backfill.

## 4 — Client: uuidv4 mint and the SecureStore key migration

The client now mints a real UUID (`uuidv4()`, the same mechanism as the identity uuid) instead of 64 random bytes. The only non-rename behavior is the storage upgrade in `ensureDeviceUUID`: read the new key; if absent read the legacy key; a legacy value that passes the client-side uuidv4-shape regex is carried over (write new key, delete old); a pre-rename 64-hex value fails the shape check and is discarded (old key deleted); any miss mints fresh. A test install therefore keeps its deviceUUID only if it was already a UUID; otherwise it re-mints once — harmless pre-ship.

## 5 — Periphery: deferred rewrites, deploy order, PR-note

- Two living-doc rewrites are **deferred** to [deferred-work.md](../deferred-work.md) (agent-context/rules files, step-04 route): the stale `../WiSaw/AGENTS.md` attestation bullet (pre-dates this rename; a delta entry names the new identifiers) and the `deviceIdStringHash` references in [db-migrations.instructions.md](../../.github/instructions/db-migrations.instructions.md).
- Deploy order (RN-5): the renamed GraphQL arg rejects old clients — the backend must deploy before/with the app; no compatibility shim by design.
- The plan's own key-value deviation: `wisaw_device_uuid` collided with `UUID_KEY` (the identity uuid's slot), so the device key is `wisaw_device_uuid_v4`.
- PR #19 body still needs the `NODEJS_24_X` decision note.
