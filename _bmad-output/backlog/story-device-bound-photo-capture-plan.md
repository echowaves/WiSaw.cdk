---
type: 'feature'
ticket: 'story-device-bound-photo-capture'
status: built
created: 2026-12-04
updated: 2026-12-04
---

# A photo upload is only accepted with a capture record its device signed

Plan for the standalone `backlog/story-device-bound-photo-capture`. High risk: it sits in front of
every photo and video upload, and both failure directions are visible — over-rejecting stops users
publishing, under-verifying lets an unregistered caller write as any device. Backend only; the app
side shipped first in `../WiSaw` at 445ea055.

## Intent

The app has been signing a capture record since its Option A change: at queue time it hashes the
file, mints a nonce, stamps the capture time and signs all four plus the media type with a per-device
secret held in SecureStore. Nothing on this side checked any of it — `createPhoto` took whatever
`uuid` arrived and inserted a row, so the device id carried no consequence and any client could post
photos as anyone's device.

This makes the signature the only thing that authorizes an upload: the stored secret is looked up by
device id, the canonical bytes are rebuilt exactly as the app built them, the HMAC must match, and a
nonce may buy exactly one photo row. The app fails against this backend until it lands, which is why
it went in the same window as the app release.

## Decisions

> **Agent decision (2026-12-04).** Three choices the ticket's criteria pinned down during the build;
> each is reversible without touching data.
>
> 1. **Photo row and nonce go out in one statement, not an explicit transaction.** Both inserts are
>    data-modifying CTEs of a single query, so Postgres runs them as one implicit transaction: a
>    conflict on either rolls back both, and a crash mid-write leaves no orphan nonce. `BEGIN`/`COMMIT`
>    was rejected because this connection (`serverless-postgres`) has no transaction id to pin —
>    statements from another concurrent create can land inside an open transaction and be committed
>    by it, which is worse than the failure it would prevent.
> 2. **A seen nonce returns the existing photo only when that photo belongs to the same device.** The
>    signature has already been verified at that point, so the honest reading of a repeated record is
>    a client retrying an upload whose response was lost — and today's duplicate-`photoId` path already
>    hands back the existing row for exactly that case. Anything else throws. A blanket rejection would
>    have broken the idempotent-retry contract the app's queue depends on; a blanket hand-back would
>    have let one signed record be replayed against a different photo id.
> 3. **The device id is a lookup key, never identity.** A uuid with no stored secret is rejected rather
>    than skipped, so "no signature required" cannot be reached by claiming a known or empty device id.
>    `registerDeviceSecret` upserts on the same key — a re-minted secret replaces the anchor, which is
>    what lets a wiped-and-restored device recover without an operator step.

## Actions

1. `graphql/schema.graphql` — four required capture arguments on `createPhoto`; new
   `registerDeviceSecret(uuid, secret)` returning a `DeviceRegistration` that carries only the uuid,
   so nothing can echo the secret back.
2. `migrations/20261204120000-create-device-secrets.js`, `migrations/20261204120001-create-capture-nonces.js`
   — `device_secrets(uuid TEXT PK, secret TEXT NOT NULL, createdAt BIGINT)` and
   `capture_nonces(nonce TEXT PK, createdAt BIGINT)`. Names, types and the epoch-millisecond
   timestamps are fixed by the capture contract rather than by this repo's PascalCase/UUID defaults;
   both migrations reverse cleanly.
3. `lambda-fns/utilities/captureRecord.ts` — one place where the two sides agree: canonical bytes in
   fixed key order with `capturedAt` as a JSON number, HMAC verification through Node's RFC 2104
   implementation compared in constant time, strict base64 and 32-byte secret decoding, and validation
   of the record off the wire before anything is written.
4. `lambda-fns/controllers/photos/create.ts` — verify before any write: registered secret, canonical
   rebuild, signature, nonce; then the single-statement insert. Abuse check, geocoding, watcher insert
   and the duplicate-`photoId` idempotency path keep their existing order and behavior behind it.
5. `lambda-fns/controllers/devices/registerDeviceSecret.ts` — upsert by device id, validate the secret
   shape before touching the database, return only `{ uuid }`, log nothing about it.
6. `lambda-fns/index.ts`, `lib/resources/resolvers.ts` — dispatcher entry (the record travels as one
   object, so a missing field cannot shift positional arguments) and the resolver mapping, per the
   four-file GraphQL checklist in `.github/instructions/graphql-operations.instructions.md`.

## Verification

Run here: `npx tsc --noEmit -p tsconfig.json` clean; `ts-standard` clean on the new files, with only
pre-existing findings left in `create.ts`; `tests/device-bound-capture.js` 21 passing — canonical bytes
compared against a transcription of the app's own template and hand-rolled ipad/opad construction (not
this repo's helper), RFC 4231 case 2, every refusal path asserting that no insert reached the database,
and the success path asserting exactly one statement containing both inserts and no `BEGIN`.
`npm test`: 450 passing, 6 failing — the five documented `getSeasonBoundaries` timezone failures plus
`edge-detail-truthfulness › names production when nothing is configured`, reproduced with these changes
reverted: it fails whenever the gitignored-but-tracked `bucket.gen.js` supplies a bucket, so the
fallback warning it asserts never fires. Unrelated to this ticket.

Not verified here, by policy and by capability: no migration was run against any database and nothing
was deployed, so the single-statement atomicity rests on documented CTE transaction semantics rather
than on an observed rollback — a scratch cluster could not be started in this sandbox (`initdb` aborts
on a blocked `shmget`). The live leg of criterion 8 stays with a person.

## Commands for the operator

```bash
npx sequelize db:migrate --env test      # then prod, once test is confirmed
DEPLOY_ENV=test npx cdk deploy           # schema change: capture* arguments are now required
```

Order matters: migrations before deploy, or the first verified upload fails on a missing table. Older
installed app builds start failing `createPhoto` the moment this schema is live — Option A's intent.

## Outcomes and follow-ups

- The two tables grow with use and nothing prunes either of them; nonce retention and device revocation
  are recorded in `_bmad-output/deferred-work.md`.
- Hardware attestation (Option B) is explicitly not part of this: the secret lives in SecureStore and a
  rooted device can read it. Option A raises the cost of forging uploads; it does not make them
  impossible — and because registration is open to anyone holding the app's API key, forging does not
  even require reaching that secret. See `_bmad-output/deferred-work.md` (authenticated registration).

## Review

- 2026-12-05, walkthrough second opinion (`_bmad-output/seo-indexing/walkthrough-device-bound-capture/`),
  findings independently re-verified before acting: two idempotent recovery reads selected a photo by id
  without the device filter — one inside the banned-device branch — so a caller could be handed another
  device's row. Both now filter on `uuid`; `tests/device-bound-capture.js` grew cases that fail against
  the pre-fix controller and pass after (checked by stashing the fix). The null-row branch in the write
  path is defensive only — a duplicate nonce raises 23505 and is caught below — and its comment now says
  so. `npm test` count for this file: 24 passing; typecheck clean; lint findings on the controller down
  from 17 to 15 lines (no new ones).
- Still unproven here, and only closeable by the operator leg: real-Postgres rollback of the single
  statement, AppSync's digit rendering of the float timestamp, and what `type` value the app's capture
  API actually reports on a device.
- 2026-12-05, second second opinion (fresh agent asked to refute the broad-strokes map; ../WiSaw kept
  out of its scope so the app half could be checked separately). Confirmed: `create.ts` is the repo's only
  `INSERT INTO "Photos"` (`models/photo.ts` is a plain class — no ORM write path), `_verifyCapture` is the
  only producer of a verified record, verification precedes every write in `main`, and args arrive
  unmodified through `index.ts`. It independently re-derived the open-registration finding. New, all
  verified here: the gate covers the row and not the bytes — presigning (`generateUploadUrl`) and the
  `.upload` trigger into `processUploadedImage` run with no record at all; `photoHash` binds nothing;
  `lat`/`lon` are unsigned; nothing caps volume. Recorded in the ticket's Boundaries and in
  `_bmad-output/deferred-work.md`; no code change authorized for these, since each needs an app-side
  signing change or would break the offline retry queue.
- 2026-12-05, third review — a probe agent driving the real controller with a stubbed DB and hostile
  inputs (runtime evidence, not reading). The gate held: no uuid shape reaches an insert, uppercase uuids
  are separate anchor rows rather than collisions, every malformed `capturedAt` was refused, 20 malformed
  hmacs returned false without reaching `timingSafeEqual`, malformed stored anchors refuse cleanly, and a
  caller that never verified produced only a connect + one SELECT. It did reproduce the anchor takeover
  end to end (register over a victim uuid → self-signed create accepted), and found two things we authored:
  `capturePhotoHash` had no upper bound and was echoed whole into the accept log line — a 200 KB hash gave
  one request a 273 KB log write. Both fixed here: hash bounded through SHA-512 (`MAX_HASH_BYTES`), log line
  truncated to 16 base64 chars. Three new cases in `tests/device-bound-capture.js` (file now 28 passing) and
  all three fail against the stashed pre-fix sources; typecheck clean, ts-standard findings unchanged (13).
  Also surfaced here: `deletePhoto` has no ownership check — user decision 2026-12-04 is that this is
  acceptable, recorded as DECLINED in `_bmad-output/deferred-work.md` so it is not re-filed.
