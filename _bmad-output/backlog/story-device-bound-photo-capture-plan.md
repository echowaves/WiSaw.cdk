---
type: 'feature'
ticket: 'story-device-bound-photo-capture'
status: built
created: 2026-12-04
updated: 2026-12-05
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
>    was rejected. The reason first written here — that another concurrent create could land inside our
>    open transaction — turned out to be wrong (a second opinion on Block 4 read the library: `serverless-postgres`
>    keeps one `pg.Client` per instance and the wrapper serializes queries). The real reasons stand on their
>    own: an early return leaves a warm container idle-in-transaction for the next invocation to inherit,
>    Postgres does not report such a session as idle so `psql.clean()` can never reclaim it, and the
>    wrapper's reconnect-and-retry replays a statement outside the dead transaction.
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
   — `DeviceSecrets(uuid TEXT PK, secret TEXT NOT NULL, createdAt BIGINT)` and
   `CaptureNonces(nonce TEXT PK, createdAt BIGINT)`, the nonces table indexed on `createdAt`
   (`idx_CaptureNonces_createdAt`) for the recorded pruning follow-up. Table names follow this repo's
   convention; the two recorded departures are the TEXT primary keys (PG's `uuid` type would reject
   valid nonces — `NONCE_RE` admits non-UUID strings) and BIGINT epoch-millisecond timestamps, because
   the capture window is compared in exact integers. Both are named in
   `.github/instructions/db-migrations.instructions.md` → Documented exceptions. Both migrations
   reverse, but undoing the first one strands every installed device — see **Rollback** below.
3. `lambda-fns/utilities/captureRecord.ts` — one place where the two sides agree: canonical bytes in
   fixed key order with `capturedAt` as a JSON number, HMAC verification through Node's RFC 2104
   implementation compared in constant time, strict base64 and 32-byte secret decoding, and validation
   of the record off the wire before anything is written.
4. `lambda-fns/controllers/photos/create.ts` — verify before any write: registered secret, canonical
   rebuild, signature, nonce; then the single-statement insert. Behind that gate the abuse count, the
   billed geocode, the watcher insert and the duplicate-`photoId` idempotency path keep their existing
   order — with one difference worth naming: a recorded nonce now returns (or refuses) before the abuse
   count is ever read, so a replay never spends a GeoPlaces lookup, and every recovery read excludes
   soft-deleted rows.
5. `lambda-fns/controllers/devices/registerDeviceSecret.ts` — upsert by device id, validate the secret
   shape before touching the database, return only `{ uuid }`, log nothing about it.
6. `lambda-fns/index.ts`, `lib/resources/resolvers.ts` — dispatcher entry (the record travels as one
   object, so a missing field cannot shift positional arguments) and the resolver mapping, per the
   four-file GraphQL checklist in `.github/instructions/graphql-operations.instructions.md`.
7. Formal-review hardening (2026-12-05, this step's patch round) — refusals log a reason without ever
   carrying the secret or the signature; `psql.clean()` runs on the rejection paths too, since after
   rollout a refusal is this controller's most common exit; recovery reads exclude `"active" = false`;
   the anchor key is case-folded at registration and lookup; over-long base64 is rejected by length
   before it reaches the decoder; the 23505 branches name the table they mean.

## Verification

Run here: `npx tsc --noEmit -p tsconfig.json` clean; `ts-standard` clean on the new files, with only
pre-existing findings left in `create.ts`; `tests/device-bound-capture.js` 48 passing after the formal review's patches and the Block 4 second opinion (21 at first commit) — canonical bytes
compared against a transcription of the app's own template and hand-rolled ipad/opad construction (not
this repo's helper), RFC 4231 case 2, every refusal path asserting that no insert reached the database,
and the success path asserting exactly one statement containing both inserts and no `BEGIN`. Seven of those cases
(soft-deleted replay, case-folded anchor lookup, refusal logging, cleanup on refusal, the nonce conflict in
each of its three reporting shapes, and the post-commit-failure path) were re-run against the pre-fix sources
with the fixes reverted and fail there, so they pin behaviour rather than restating it. Mutation checks from
the second opinion are recorded as gaps closed after the fact: `ON CONFLICT DO NOTHING` on the nonce insert
and an unasserted `outcome.written` both kept the older suite green.
`DEPLOY_ENV=test npx cdk synth` clean; `ts-standard` findings in `create.ts` unchanged at 13 pre-existing.
`npm test` after this round: 477 passing, 6 failing — the five documented `getSeasonBoundaries` timezone failures plus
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

### Rollback

```bash
npx sequelize db:migrate:undo --env test   # undoes CaptureNonces, then DeviceSecrets
```

After migrating, confirm the names this change's error handling and rollback depend on:

```bash
psql "$DATABASE_URL" -c "SELECT conname FROM pg_constraint WHERE conrelid = '\"CaptureNonces\"'::regclass;"
# expect CaptureNonces_pkey — create.ts classifies a nonce conflict by that relation name
psql "$DATABASE_URL" -c '\d "CaptureNonces"'                      # expect idx_CaptureNonces_createdAt
```

`down()` on `20261204120000-create-device-secrets.js` drops the table that holds the only copy of every
device's signing anchor, and it is deliberately left a plain `DROP TABLE` (decision 2026-12-05) rather
than renamed aside. Consequence: the app will not re-register while its locally stored secret
fingerprint still matches (`../WiSaw/src/utils/deviceCredential.js`, `ensureDeviceSecretRegistered`), so
after an undo every installed device keeps uploading against a secret the server no longer has and every
`createPhoto` rejects as "Unregistered device" until each device is reinstalled or its stored credential
is cleared. If you must undo: take a dump of `DeviceSecrets` first and restore it, or plan for a forced
re-registration on every device. Undoing the nonces migration alone is safe — worst case a device that
already uploaded can upload that same record once more.

## Outcomes and follow-ups

- The two tables grow with use and nothing prunes either of them; nonce retention and device revocation
  are recorded in `_bmad-output/deferred-work.md`.
- Hardware attestation (Option B) is explicitly not part of this: the secret lives in SecureStore and a
  rooted device can read it. Option A raises the cost of forging uploads; it does not make them
  impossible — and because registration is open to anyone holding the app's API key, forging does not
  even require reaching that secret. See `_bmad-output/deferred-work.md` (authenticated registration).

## Review

- 2026-12-04, walkthrough second opinion (`_bmad-output/seo-indexing/walkthrough-device-bound-capture/`),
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
- 2026-12-04, second second opinion (fresh agent asked to refute the broad-strokes map; ../WiSaw kept
  out of its scope so the app half could be checked separately). Confirmed: `create.ts` is the repo's only
  `INSERT INTO "Photos"` (`models/photo.ts` is a plain class — no ORM write path), `_verifyCapture` is the
  only producer of a verified record, verification precedes every write in `main`, and args arrive
  unmodified through `index.ts`. It independently re-derived the open-registration finding. New, all
  verified here: the gate covers the row and not the bytes — presigning (`generateUploadUrl`) and the
  `.upload` trigger into `processUploadedImage` run with no record at all; `photoHash` binds nothing;
  `lat`/`lon` are unsigned; nothing caps volume. Recorded in the ticket's Boundaries and in
  `_bmad-output/deferred-work.md`; no code change authorized for these, since each needs an app-side
  signing change or would break the offline retry queue.
- 2026-12-04, third review — a probe agent driving the real controller with a stubbed DB and hostile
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

## Code Review

### Code review (2026-12-05) — device-bound capture, range `9eedbf6..1a3ec33`

Four lenses (blind-hunter, edge-case, verification-gap, intent-alignment) on the four-commit stack. 32 raw findings, 1 rejected as false, deduped to 23. Routes below; verdicts and evidence in the run's triage file.

- [x] [Review][Patch] Rollback drops the device anchors and strands every installed device (high) — user decision 2026-12-05: keep `DROP TABLE` in `down()` and document the hazard instead — state the consequence in the migration's `down()` comment and add a rollback section to this plan's operator commands (undo strands every installed device; recovery needs re-registration on each one).
- [x] [Review][Patch] New tables violate the repo's own migration conventions with no recorded exception (medium) — user decision 2026-12-05: rename both tables to PascalCase plural (`DeviceSecrets`, `CaptureNonces`) before any deploy, and record a written exception for the deliberate deviations — TEXT primary keys (PG's `uuid` type would reject valid nonces, which `NONCE_RE` allows as non-UUID strings) and BIGINT epoch-ms timestamps instead of Sequelize `DATE` (the capture window is compared in exact milliseconds). No decorative `DATE` columns are added.
- [x] [Review][Patch] Replay and ban-scan reads ignore `"active"` (medium) — user decision 2026-12-05: `_replayedPhoto` filters `"active" = true`, so a retry racing a soft delete fails loudly instead of reporting success for a photo no feed will show; pinned by a new case.
- [x] [Review][Defer] Verification surface mismatch is real and unclosed (medium) — user decision 2026-12-05: accepted as-is — the stubbed suite plus the recorded operator leg (one real create, one replay, one unregistered refusal against the live test stack) is the verification bar for this change; no local-Postgres harness is added.
- [x] [Review][Patch] Device-id casing is not normalized (low) — user decision 2026-12-05: device ids are normalized to lowercase at registration and at lookup, pinned by a test, so casing drift cannot create an anchor that is permanently unusable.
- [x] [Review][Patch] Deferred items assume DDL that does not exist (low) — user decision 2026-12-05: add the `capture_nonces` created-at index inside the original migration — nothing is deployed yet, so no second migration is needed — to back the recorded nonce-pruning follow-up.
- [x] [Review][Patch] Refusals leave no trace while the change's own risk model depends on seeing them (medium) [`lambda-fns/controllers/photos/create.ts` (throw paths), `_bmad-output/deferred-work.md` (Option B trigger)] — one structured refusal log (`reason`, photoId, uuid — never secret/hmac) on each throw path; no new public surface.
- [x] [Review][Patch] The dominant post-deploy exit path skips the only backend-shedding call (medium) [`lambda-fns/controllers/photos/create.ts:198` + throw paths; `node_modules/serverless-postgres/src/index.js:140`] — clean the pooled client before rethrowing on every rejection path; matches what success and replay paths already do.
- [x] [Review][Patch] The schema→dispatcher→resolver legs of the new operation are pinned by nothing (medium) [`lambda-fns/index.ts:266-271`, `:297-300`, `lib/resources/resolvers.ts:44`, `graphql/schema.graphql:405-408,449-452`] — tests pinning schema arg names → dispatcher getArgs → controller record, and resolver registration for both new operations; mirrors the repo's existing schema-reading test precedent.
- [x] [Review][Patch] Nothing pins verification ahead of the abuse read and the billed geocode (medium) [`lambda-fns/controllers/photos/create.ts:201-236`, `tests/device-bound-capture.js` refusal cases] — assert in an existing refusal case that the first statement is the device_secrets lookup and that no abuse COUNT or GeoPlaces call happens for a rejected record.
- [x] [Review][Patch] The accept log line is not asserted to exclude the secret or the hmac (medium) [`lambda-fns/controllers/photos/create.ts:275`, `tests/device-bound-capture.js:420-435`] — extend the existing accept-log assertion to exclude the hmac and secret values.
- [x] [Review][Patch] Guards and criteria with no committed case (medium) [`lambda-fns/utilities/captureRecord.ts` (capturedAt bounds, NONCE_RE), criterion 3's tampered photoId/file hash] — committed cases for capturedAt bounds, NONCE_RE shape, and criterion 3's tampered photoId / tampered file hash.
- [x] [Review][Patch] Records were not re-synced after the review-fix commits (low) [narrative anchors (#L38/#L75/#L92/#L271 vs 44/81/98/275), Block 5 "three call sites" vs four (create.ts:204,266,284,291), plan Verification "21 passing" and Block 9 "21 cases" vs 28, target metadata "12 files +1084/-32" vs 14/+1431, log entry 4's "anchors unchanged"] — re-sync walkthrough anchors, call-site count, test counts and target metadata; corrections only, through the review scribe so the log stays append-only.
- [x] [Review][Patch] Records dated events against the wrong side of midnight (low) [13 occurrences across ticket, plan and narrative] — resolved: this session crossed 00:00, so the second/third review rounds (commits 294b2d3, 584b263, 1a3ec33) are dated 2026-12-04 and the formal review with its decisions and patch round is dated 2026-12-05. The walkthrough log's own timestamps were already right.
- [x] [Review][Patch] Three intra-`_bmad-output` links point one level too high (low) [`../../../backlog/...` (x2), `../../../deferred-work.md` in the narrative] — three relative-link depth fixes in the narrative.
- [x] [Review][Patch] 23505 classification is looser than its comments and less covered than before (low) [`lambda-fns/controllers/photos/create.ts:283-292`, `watch()` inside the same try, removed per-id diagnostic message] — scope the duplicate-photo branch to the Photos table and align comments with what the code distinguishes.
- [x] [Review][Patch] The hash ceiling runs after decoding (low) [`lambda-fns/utilities/captureRecord.ts:49-58`] — reject over-long base64 by string length before regex and decode.
- [x] [Review][Patch] Plan Actions item 4 overstates the abuse check (low) [create.ts:204 returns before the COUNT at :208] — plan Actions item 4 wording correction via the review scribe.
- [x] [Review][Patch] The response shape promised by criterion 1 is unpinned (low) [`tests/device-bound-capture.js` (asserts `photo.id` only) vs ticket AC1 "the caller gets back the same photo shape it got before this change"] — assert the returned Photo's field set so a shape regression cannot pass silently.
- [x] [Review][Defer] Criterion 8's stated pass condition is unmet in this checkout (medium) [`_bmad-output/backlog/story-device-bound-photo-capture.md` (AC8) vs plan Verification line 81] — deferred: fix is a ticket-file edit (AC8 wording vs the six known failures); correct at the next refinement rather than inside this review.
- [x] [Review][Defer] Cleartext anchors entered the backup path with no handling note (low) [`device_secrets.secret` plaintext; ticket Boundaries silent on who may read it] — deferred: fix is a Boundaries line in the ticket file; record at next refinement.
- [x] [Review][Defer] The signed set is broader than the intent's wording (low) [intent lists four values; the record carries five including client-reported `type`] — deferred: fix edits the ticket Description, which accepted walkthrough Block 1 quotes verbatim; correct at next refinement.
- [x] [Review][Defer] Some acceptance claims exist only as prose (low) [criterion 4's foreign-row variant, criterion 8's "fails before / passes after" demonstration] — deferred: partly closed by 294b2d3's committed cross-device cases; the remainder is ticket prose about how verification was demonstrated.

**Rejected:** R19 `false` — the claim that `serverless-postgres` `clean()` releases our pooled connection is refuted by its own source (`node_modules/serverless-postgres/src/index.js:140`): it counts backends for the database and kills *surplus* ones, never ours; the shedding loss it would cause is real and is captured separately as F3.

### Addendum — a defect this review's own patch round introduced (2026-12-05)

- [x] [Review][Patch] Table rename left the 23505 classifier naming a relation that no longer exists (high) [`lambda-fns/controllers/photos/create.ts:344`, `tests/device-bound-capture.js`] — found by the walkthrough's second opinion on Block 4, not by this review. Renaming `capture_nonces` → `CaptureNonces` updated every SQL string but not the classification literal, so the nonce-race branch could never fire in production: a concurrent double-submit, or the wrapper's re-send of a committed INSERT after a connection error, returned a raw Postgres error to the client and was logged as an ordinary refusal. The test that appeared to cover it used a fabricated constraint name (`capture_nonces_pkey`), and fixing only the code turns the suite red — the fixture had to be corrected too. Fixed with the real relation name, case-insensitive matching against `constraint`/`table`/message, three pinned error shapes, plus new cases pinning that the nonce insert stays unconditional (`ON CONFLICT DO NOTHING` previously kept the suite green while committing a photo with no fresh nonce) and that a post-commit failure is not logged as a refusal. Lesson recorded: a rename is only complete when the literals that *describe* the relation are updated too, and a fixture must use the name the database actually generates.
