# Review: device-bound photo capture

Target: commit `145ca00` — "feat(photos): accept an upload only with a capture record its device signed" (12 files, +1084/−32), plus the three review follow-ups on top of it — range `9eedbf6..1a3ec33`, 14 files, +1431/−46.
Ticket: [backlog/story-device-bound-photo-capture.md](../../backlog/story-device-bound-photo-capture.md) · Plan: [its plan file](../../backlog/story-device-bound-photo-capture-plan.md)

Walk it block by block. Say "done" when a block is accepted — nothing is accepted because I finished explaining it. Stop any time to inspect, edit, or run something.

## Blocks

- [x] **1 · Intent**
- [x] **2 · Broad strokes**
- [x] **3 · The gate: who may write at all**
- [ ] **4 · One statement for the photo and its nonce** — current block
- [ ] **5 · Replays and honest retries**
- [ ] **6 · What the app signed vs. what we rebuild**
- [ ] **7 · Registration that cannot leak the anchor**
- [ ] **8 · Wiring, and arguments that are now required**
- [ ] **9 · Periphery: tests, migrations, records**

---

## 1 · Intent — accepted

From the ticket's Description, which states this change's intent, quoted verbatim:

> Every createPhoto now carries the capture record the app minted at capture time — nonce, capture timestamp, file hash, and the signature over all four — and the backend accepts the upload only when that signature comes from the secret that device registered. A caller that does not hold a registered secret cannot create photo rows, whatever device id it claims.
>
> This closes the hole where any client could post photos as anyone's device: the device id the client sends is an idempotency key and nothing more, so before this change it carried no consequence at all. Registration happens lazily — a device registers its secret at its first upload, and re-registering replaces the anchor after a re-mint — so no enrollment step stands between a fresh install and its first photo.

Where this came from: the ticket and plan were written in this repo after the code, from the same session that built it; the requirement itself is the user's Option A brief, and the app-side half shipped first in `../WiSaw` at 445ea055. Nothing here was invented for the review.

The consequence worth holding in mind for every block after this: the app already sends these arguments and will fail against a backend that does not check them, so this change is what unblocks a released client.

Accepted 2026-12-04 after a second opinion; the review's two code fixes and the sharpened threat framing landed in follow-up commit 294b2d3, so the intent quoted above is what now ships.

## 2 · Broad strokes — accepted

The change is one gate placed in front of an existing write path, plus the two tables and the registration call that make the gate answerable. Five places explain the mechanism:

1. [create.ts `main`](../../../lambda-fns/controllers/photos/create.ts#L225) — the photo create path every upload runs through; verification now happens before anything is written.
2. [captureRecord.ts](../../../lambda-fns/utilities/captureRecord.ts#L44) — the byte-level contract shared with the app: canonical bytes, HMAC comparison, decoding rules.
3. [create.ts `_insertPhotoWithNonce`](../../../lambda-fns/controllers/photos/create.ts#L155) — where the photo row and its nonce go out as one unit.
4. [registerDeviceSecret.ts](../../../lambda-fns/controllers/devices/registerDeviceSecret.ts#L13) — where a device's signing secret becomes the trust anchor.
5. [tests/device-bound-capture.js](../../../tests/device-bound-capture.js#L68) — the app's own construction, transcribed, used to check our half against theirs.

**What this gate does not gate** — added after a second opinion on this block. The signature reaches the photo row and nothing more. [generateUploadUrl](../../../lambda-fns/controllers/photos/generateUploadUrl.ts#L6) presigns a PUT for any client-chosen key with no capture argument ([schema.graphql:242](../../../graphql/schema.graphql#L242)), and the `.upload` suffix trigger ([buckets.ts:61](../../../lib/resources/buckets.ts#L61)) runs `processUploadedImage` — thumbnails, webp, `Recognitions` rows, SEO sidecars, wave grouping — before any record exists. Inside the signed bytes there is no binding to content or place either: [canonicalCaptureBytes](../../../lambda-fns/utilities/captureRecord.ts#L44) covers `{ photoId, nonce, capturedAt, photoHash, type }`, so `lat`/`lon` are unsigned and `photoHash` is never re-checked against the stored object. And nothing caps volume once a record verifies — free-form nonce, no freshness bound, no throttle. All four are recorded in the ticket's Boundaries and `_bmad-output/deferred-work.md`; none was patched during review, because each needs an app-side signing change or a decision about the offline retry horizon. The schema, resolver and `index.ts` legs this map leans on are Block 8. Accepted 2026-12-04, with the scope paragraph above standing as the correction a second opinion forced: this is a gate on the photo row, and the map is only honest if it says so.

## 3 · The gate: who may write at all — accepted

Nothing about a client-claimed device id is trusted. The uuid selects a row in `device_secrets`; that row's secret is the only thing that can authorize a write, and a missing row is a rejection rather than a skip — so "no signature required" cannot be reached by claiming a known or empty id.

- [`_lookupDeviceSecret`](../../../lambda-fns/controllers/photos/create.ts#L65) — returns key bytes or null; an unusable stored secret throws with its own reason instead of masquerading as "unregistered".
- [`_verifyCapture`](../../../lambda-fns/controllers/photos/create.ts#L84) — the only producer of a verified record: missing secret, malformed args, and signature mismatch all throw here, so everything downstream can assume verification happened.
- [`buildCaptureRecord`](../../../lambda-fns/utilities/captureRecord.ts#L104) — validates what arrived off the wire before any comparison: nonce shape, integer timestamp in range, hash long enough to be a digest.
- [`verifyCaptureHmac`](../../../lambda-fns/utilities/captureRecord.ts#L87) — Node's RFC 2104 HMAC compared with `timingSafeEqual`; a non-base64 or wrong-length hmac is refused before comparison.
- [The call site](../../../lambda-fns/controllers/photos/create.ts#L261) — one line, ahead of the abuse check, the geocoder, and every insert.

**What the gate does and does not prove** — added after a runtime probe of this block (a fresh agent driving the controller with a stubbed DB, hostile inputs through the real util). The mechanism held under attack: no `uuid` shape reaches an insert (`assertValidUuid` refuses quotes, whitespace and SQL-ish text; an uppercase uuid is a *separate* anchor row, not a collision), every hostile wire value was refused (`1733000000000.5`, `1e21`, `NaN`/`±Infinity`, string-typed numbers, timestamps past the ceiling), twenty malformed hmacs returned false without ever reaching `timingSafeEqual`, and a malformed stored anchor refuses cleanly instead of signing with a wrong-length key. For a caller whose record never verified, the statement log is exactly: connect → `SELECT secret FROM device_secrets` → nothing written.

What it proves is narrower than that sentence suggests. The probe overwrote a victim's anchor with `registerDeviceSecret(victimUuid, attackerSecret)` and then had a self-signed create **accepted** — row written, watcher counted. And "no verified record ⇒ no photo row" covers `"Photos"` only: the presigned PUT still accepts any key, including the `<id>.json` sidecars the [edge reader](../../../lambda-fns/lambdas/injectMetaTagsLambdaFunction/sidecar.js) renders as crawler-visible SEO text.

Two consequences of that run were fixed here rather than deferred, because we authored both: `capturePhotoHash` now has an upper bound through SHA-512 ([MAX_HASH_BYTES](../../../lambda-fns/utilities/captureRecord.ts)) and the [accept log line](../../../lambda-fns/controllers/photos/create.ts) truncates it — before this, a 200 KB hash was accepted and echoed whole, turning one request into a 273 KB log write. Separately, product decided on 2026-12-04 that `deletePhoto`'s missing ownership check is acceptable (anyone may mark any photo deleted; the delete is reversible), so this gate stands alone as the only device-scoped write in the mutation set. Recorded in `_bmad-output/deferred-work.md`, not re-litigated.

Accepted 2026-12-04 on runtime evidence: the mechanism survived a probe that could not break it, and the two things the probe did expose were ours and are now bounded.

## 4 · One statement for the photo and its nonce — accepted

Both inserts are data-modifying CTEs of a single query, so Postgres runs them as one implicit transaction: a conflict on either rolls back both, and a crash mid-write cannot leave a nonce with no photo or a photo with no nonce. An explicit `BEGIN`/`COMMIT` is deliberately not used — an early return would leave this warm container idle-in-transaction for the next invocation to inherit, Postgres does not report such a session as idle so `psql.clean()` can never reclaim it, and the wrapper's reconnect-and-retry would replay a statement outside the dead transaction. (The reason originally written in this block — that another concurrent create could commit inside our open transaction — was wrong: `serverless-postgres` keeps one `pg.Client` per instance and the wrapper serializes queries.)

- [`_insertPhotoWithNonce`](../../../lambda-fns/controllers/photos/create.ts#L155) — the whole unit. Worth stating precisely: `nonce_recorded` runs whether or not the outer `WHERE EXISTS` passes, because data-modifying CTEs always execute; the guarantee is that a unique violation on **either** CTE aborts the one statement and rolls back both. The `WHERE EXISTS` only decides whether a row is handed back.
- [Refusal paths](../../../lambda-fns/controllers/photos/create.ts#L203) — added by the formal review, not by the first commit: every rejection now releases pooled backends like the success path does and logs its reason, because after this deploys a refusal is the most common thing this controller does.
- [Both 23505 branches](../../../lambda-fns/controllers/photos/create.ts#L344) now name the table they mean — a nonce race versus the duplicate-`photoId` idempotency path — instead of the last one catching any unique violation.
- [Pre-check `_nonceAlreadyRecorded`](../../../lambda-fns/controllers/photos/create.ts#L105) answers early for the common case; the unique key stays the real gate.
- [`_uniqueViolationOn`](../../../lambda-fns/controllers/photos/create.ts#L138) and its [use in the catch](../../../lambda-fns/controllers/photos/create.ts#L344) — distinguishes a nonce race from today's duplicate-`photoId` idempotency path, which must keep working.
- [Test for the shape](../../../tests/device-bound-capture.js#L288) — asserts exactly one statement containing both inserts, and no `BEGIN` anywhere.

**Second opinion on this block (2026-12-05)** — a fresh agent was told to refute it, and refuted two claims plus exposed one live defect that the formal review's own patch round had introduced:

- **The nonce-race branch was dead code.** It asked whether the error came from `capture_nonces`, a relation that stopped existing when the table became `CaptureNonces`; Postgres names the key `CaptureNonces_pkey`. So every concurrent double-submit — and every re-send of the INSERT by [`psql.ts`'s connection-error retry](../../../lambda-fns/psql.ts#L126), which is routine rather than exotic — returned a raw 23505 to the mobile client instead of the idempotent replay, logged as an ordinary `capture rejected` and indistinguishable from a forged record. The one test that seemed to prove this path used a constraint name Postgres cannot generate; correcting only the code makes the suite go red, so the fixture was wrong too. Both fixed, with all three ways node-postgres can report a conflict pinned (`constraint`, `table`, message-only).
- **`WHERE EXISTS` is decorative** — confirmed by mutation: rewriting it against `new_photo` keeps 48/48 green. Its consequence is now stated above rather than assumed.
- **The `BEGIN`/`COMMIT` rationale was wrong** and is corrected above; the decision survives, the mechanism did not.
- **Two safety properties were asserted by nothing.** Adding `ON CONFLICT DO NOTHING` to the nonce insert kept the whole suite green while committing a photo that no fresh nonce backs, and `outcome.written` had no test at all — so "a post-commit failure is not reported as a refusal" was a comment. Both are pinned now, along with `_replayedPhoto`'s cleanup, which used to be able to replace the refusal reason with a connection error.

48 cases in [`tests/device-bound-capture.js`](../../../tests/device-bound-capture.js); three of them fail against the pre-fix sources.

What this block still does **not** prove: that a real Postgres rolls both CTEs back together, and that the deployed names are the ones this code matches on — `CaptureNonces_pkey` (which [the classifier](../../../lambda-fns/controllers/photos/create.ts#L344) reads) and `idx_CaptureNonces_createdAt`. Both are now verification steps in the plan's operator section. The suite stubs `psql`, so this rests on documented CTE transaction semantics until the operator leg runs it — decided 2026-12-05 to stay out of this repo's suite rather than add a local-Postgres harness.

Accepted 2026-12-05 — accepted *because* of the second opinion, not despite it: it turned a block resting on my prose into one where the replay verdict, the unconditional nonce insert and the post-commit-versus-refusal distinction are each pinned by a case that fails without them.

## 5 · Replays and honest retries — accepted

A nonce can buy exactly one photo row. But a verified record whose nonce is already recorded has one innocent explanation: the client sent it, the write committed, and the response was lost. That case must return the photo or the app's upload queue never drains; anything else wearing the same record is a replay.

- [`_replayedPhoto`](../../../lambda-fns/controllers/photos/create.ts#L116) — hands back the row only when that photo belongs to the same device, and throws otherwise.
- [Four call sites](../../../lambda-fns/controllers/photos/create.ts#L264): early pre-check, a statement that committed without producing a row, the nonce-race catch, and the duplicate-`photoId` path — all four land in the same verdict, and since the formal review none of them will hand back a soft-deleted row.
- [Retry test](../../../tests/device-bound-capture.js#L349) and [replay test](../../../tests/device-bound-capture.js#L343) pin both outcomes; the second asserts nothing was written.

Two soft spots were named here rather than argued away, and both stay open on purpose. The innocence assumption — "the response was lost" — is only as safe as registration, and registration is open to anyone holding the API key (Block 3's accepted gap, recorded as deferred work). And no test drives two genuinely concurrent invocations: the four call sites are pinned one at a time, so their equivalence rests on reading until the live leg runs against a real Postgres.

Accepted 2026-12-05 as it stands, with both of those recorded rather than papered over.

## 6 · What the app signed vs. what we rebuild — accepted

The two halves have to agree byte for byte, so this side never derives the signed text from caller key order or a lenient decoder: fixed key order in an object literal, `capturedAt` as a JSON number, and base64 that must re-encode identically to be accepted.

- [`canonicalCaptureBytes`](../../../lambda-fns/utilities/captureRecord.ts#L44) — the contract, with [media type folding](../../../lambda-fns/utilities/captureRecord.ts#L50) from the `video` flag exactly as the app does.
- [Strict base64 rule](../../../lambda-fns/utilities/captureRecord.ts#L24) and its [re-encode check](../../../lambda-fns/utilities/captureRecord.ts#L58) — Node's decoder silently drops bad characters; a secret or hmac that does not round-trip is refused.
- [Nonce and timestamp bounds](../../../lambda-fns/utilities/captureRecord.ts#L27) — narrow enough to reject garbage, wide enough not to depend on the app's current uuid-v4 choice.
- [The app's own half, transcribed in the test](../../../tests/device-bound-capture.js#L68) — canonical text built by string template and HMAC assembled from ipad/opad by hand, plus an RFC 4231 vector, so a passing suite is not merely our implementation agreeing with itself.

Two things re-read in the app source rather than recalled, so this block is not just a claim about the past:

1. **`capturedAt` is not capture time.** In [photoUploadService.js:538](../../../WiSaw/../WiSaw/src/screens/PhotosList/upload/photoUploadService.js#L538) it is `Date.now()` taken while the item is being *enqueued*, right after the file is copied to durable storage; the signed record then rides the offline queue unchanged. So the field means "signed at", not "shutter at" — which is exactly why a server-side freshness bound would reject legitimately queued uploads, and why that idea is recorded as deferred work instead. This ticket's prose saying "capture time" is loose wording; the field itself is fine.
2. **Our base64 rule is stricter than the app's.** The app strips trailing `=` and validates only the alphabet ([deviceCredential.js:45](../../../WiSaw/src/utils/deviceCredential.js#L45)), so it would accept an unpadded value; we require an exact padded round-trip. Both sides emit padded base64 today, so this is latent — but a future path emitting unpadded or URL-safe text would make those captures permanently unverifiable, and the user would only see "re-capture required".

Accepted 2026-12-05 with both noted rather than changed: no code moves, and the wording fix belongs to the ticket's next refinement.

## 7 · Registration that cannot leak the anchor — accepted

The secret arrives once, in clear, over AppSync, and is never asked for again — so the shape of this call matters more than its logic.

- [`registerDeviceSecret`](../../../lambda-fns/controllers/devices/registerDeviceSecret.ts#L13) — validates the secret's shape before touching the database, and returns only `{ uuid }`.
- [The upsert](../../../lambda-fns/controllers/devices/registerDeviceSecret.ts#L26) — re-registering replaces the anchor, which is what lets a wiped-and-restored device recover without an operator step.
- [`DeviceRegistration`](../../../graphql/schema.graphql#L47) — a return type with no secret field, so nothing can echo it back by accident.
- [The one log line in the create path](../../../lambda-fns/controllers/photos/create.ts#L336) — records which record was accepted and its file hash for forensics; never the secret, never the signature. Since Block 6, the anchor key is case-folded here and at lookup, so casing drift cannot strand a device.

Three limits on this block, verified rather than asserted:

1. **Nothing authenticates the caller.** [`app-sync.ts:19`](../../../lib/resources/app-sync.ts#L19) authorizes with an API key alone, so any key-holder can register or overwrite any device's anchor — and the app skips re-registration while its stored fingerprint matches, leaving the victim on "Unregistered device". That is Block 3's accepted gap, recorded as deferred; fixing it needs an authenticated authorization mode, not a change here.
2. **"Nothing leaks" describes code, not infrastructure.** What is provable is that no application path returns or logs the secret. CloudWatch request bodies and RDS dumps are outside that claim; cleartext anchors in backups is already deferred work.
3. **Raised, not fixed:** a re-registration silently replaces the anchor, and the log lines cannot show it — Block 7's own log line only covers creates. An innocuous "anchor for uuid X replaced" line would be useful precisely because of limit 1, but changing registration logging is a decision, not a tidy-up, so it stays open.

Accepted 2026-12-05 with those three on the record.

## 8 · Wiring, and arguments that are now required — accepted

Four files must agree for a GraphQL operation to exist at all in this repo; the record travels as one object rather than four positional arguments so a missing field cannot silently shift what follows it.

- [`createPhoto` dispatcher entry](../../../lambda-fns/index.ts#L262) — capture record as an object; note `width`/`height` were never read by the controller and are gone from this call.
- [`registerDeviceSecret` dispatcher entry](../../../lambda-fns/index.ts#L297) and [resolver mapping](../../../lib/resources/resolvers.ts#L44) — without the resolver line AppSync returns null silently and the Lambda is never invoked.
- [Required capture arguments on `createPhoto`](../../../graphql/schema.graphql#L405) — required, not optional: older installed app builds fail from the moment this deploys. That is Option A's intent, recorded in the ticket's Boundaries rather than designed around.
- The failure mode this block defends against is real and was unpinned by the original suite: a dropped line in [resolvers.ts](../../../lib/resources/resolvers.ts#L4) never throws — AppSync just returns null and the Lambda is never invoked. So the [wiring cases](../../../tests/device-bound-capture.js) added in the review round read both the schema text and the resolver list, and assert the four capture args map through the dispatcher by name. Required-ness is enforced by the schema, not by application code.

Accepted 2026-12-05, with one limit named: these cases prove the repo's four files agree; that the *deployed* schema carries the required args is a live-stack check. An old build getting a validation error on every upload is Option A working, not a defect.

## 9 · Periphery: tests, migrations, records — accepted

- [Two migrations](../../../migrations/20261204120000-create-device-secrets.js) and [their sibling](../../../migrations/20261204120001-create-capture-nonces.js) — the tables are `DeviceSecrets` and `CaptureNonces`, so their names DO follow this repo's PascalCase-plural rule (renamed during the review's patch round). What stays off the defaults are the two things the contract actually forces: TEXT keys (Postgres' `uuid` type rejects valid nonces, which `NONCE_RE` admits as non-UUID strings) and BIGINT epoch-millisecond timestamps, because the window is compared in exact integers. Both departures now live in `.github/instructions/db-migrations.instructions.md` under **Documented exceptions** rather than in a migration comment, so nobody 'corrects' them blind. `CaptureNonces` carries `idx_CaptureNonces_createdAt` for the recorded pruning follow-up. Both reverse — but undoing the first strands every installed device, and the review's decision was to keep the plain `DROP TABLE` and document it: the hazard is stated in its `down()` and the plan's Rollback section carries the dump-first procedure.
- [tests/device-bound-capture.js](../../../tests/device-bound-capture.js) — 48 cases: byte contract, every refusal asserting no insert reached the database, success asserting one statement with both writes, plus the wiring cases and the replay verdict in each of its three Postgres error shapes. Seven of them were re-run against pre-fix sources and fail there, so they pin behaviour rather than restate it.
- [Deferred work](../../deferred-work.md) — nonce retention, device revocation, and Option B attestation parked with reasons, plus the formal review's five deferred findings and the base64 strictness asymmetry noted at Block 6.

Not verified in this repo, by policy and capability: no migration was run against a live database and nothing was deployed, so the single-statement atomicity rests on documented CTE semantics rather than an observed rollback. That is the live leg of the ticket's criterion 8.

Accepted 2026-12-05. With this block, all nine are accepted. The walkthrough's remaining work is entirely the operator leg: migrations per environment, the name checks, the deploy, and the live create/replay/refusal run. Nothing here was pushed or deployed by this session.
