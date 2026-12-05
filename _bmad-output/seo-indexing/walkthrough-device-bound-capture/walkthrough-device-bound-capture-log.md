# Review log: device-bound photo capture walkthrough

Target: commit `145ca00` in echowaves/WiSaw.cdk (12 files, +1084/−32) — device-bound photo capture Option A.

## 1 — orientation — target and intent established

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-04T16:05:00-05:00

- Action: Confirmed target with user (whole commit, not just `lambda-fns/controllers/photos/create.ts`). Read covering ticket and plan in full; both were authored in this repo by the same session that built the change, so intent is sourced rather than inferred.
- Result: Intent taken verbatim from ticket Description. Nine blocks set: intent, broad strokes, five mechanism slices (verification gate / single-statement atomicity / replay-vs-retry / byte contract / registration hygiene), wiring, periphery. No findings yet — nothing inspected beyond orientation.
- Evidence: `_bmad-output/backlog/story-device-bound-photo-capture.md`, `_bmad-output/backlog/story-device-bound-photo-capture-plan.md`; `git show --stat 145ca00`.
- Open: Ticket state is built/review; migrations, deploys and the live app-upload check remain human steps. Nonce pruning and device revocation deferred to `_bmad-output/deferred-work.md`.

## 2 — Block 1 · Intent — second opinion; findings verified

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-04T18:29:20-05:00

- Action: Fresh no-context subagent tried to falsify the ticket's intent claims; I re-verified the load-bearing ones.
- Confirmed: AppSync default auth is API_KEY only (`lib/resources/app-sync.ts`); no controller uses caller identity, so `registerDeviceSecret` lets any holder of the app-bundled key install/overwrite the anchor for ANY uuid. "No registered secret ⇒ no photo row" holds mechanically, but forging needs only the public key — records must not imply device authenticity.
- Confirmed: nonce-CTE `WHERE EXISTS` redundant (data-modifying CTEs always execute); a conflict raises 23505, not a null row, so that comment misstates mechanism. Two recovery reads use `WHERE id = $1` without uuid filter; `_replayedPhoto` re-checks — impact limited to an ownership/existence oracle.
- Open risk (unverified on device): signed `type` is raw expo `assets[0].type` (`../WiSaw/src/hooks/useCameraCapture.js:80`) vs server value derived from `video`; anything outside image/video — incl. undefined, dropped by JSON.stringify — leaves that capture permanently unverifiable (STALE_CAPTURE_RECORD).
- Not verified by either review: real-Postgres CTE atomicity (tests stub psql); AppSync `Float` rendering of `capturedAt`.
- Result: findings presented to user; dispositions pending. Block 1 not accepted.

## 3 — Block 1 · Intent — dispositions applied; fixes coded, rest recorded

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-04T18:50:47-05:00

- Action: User dispositions on the second opinion — fix now: correct the misleading null-row comment, add the missing device filter to idempotent recovery reads; everything else recorded, not coded.
- Applied in `lambda-fns/controllers/photos/create.ts`: both recovery reads (banned-device branch, duplicate-photoId path) now require `"uuid" = $2`; duplicate-photoId delegates to `_replayedPhoto` instead of duplicating an unowned read; null-row comment rewritten — a duplicate nonce arrives as 23505, so that branch is defensive only.
- Evidence: two new cases in `tests/device-bound-capture.js` fail against the stashed pre-fix controller, pass with it; file now 24 passing; `tsc --noEmit` clean; ts-standard findings on the controller down from 17 to 15 lines.
- Recorded not coded: ticket Description/Boundaries state plainly that registration proves nothing about the caller (API_KEY-only AppSync) and signed `type` is unpinned against server derivation; two new `_bmad-output/deferred-work.md` entries (authenticated registration, app-side type pinning).
- Block 1 still open — awaiting user acceptance.

## 4 — Block 1 · Intent accepted and committed; Block 2 presented

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-04T19:01:08-05:00

- Action: User accepted Block 1 · Intent and authorized committing the review fixes.
- Result: Committed 294b2d3 on main (unpushed): controller hardening + tests + BMad record updates + this walkthrough's narrative and log. Full suite at commit time: 453 passing / 6 failing, matching baseline.
- Next: Block 2 · Broad strokes presented — five places: create.ts `main` L187, captureRecord.ts L38, `_insertPhotoWithNonce` L141, registerDeviceSecret.ts L13, tests/device-bound-capture.js L73; anchors re-checked and unchanged after the hardening commit.

## 5 — Block 2 · Broad strokes — map refutation attempt; scope findings

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-04T19:32:24-05:00

- Action: Fresh agent asked to REFUTE the map (this repo only; `../WiSaw` excluded so I checked the cross-repo half myself).
- Corroborated (I re-checked): `create.ts` is the only `INSERT INTO "Photos"` (plain class, no ORM write path); `_verifyCapture` sole record producer, `captureRecord.ts:38` sole byte builder; verification at create.ts:201 precedes all writes; args unmodified via index.ts:264-271. Cross-repo: app `canonicalRecordBytes`/`hmacSha256` match our bytes and the test transcription; our base64 decode stricter (padded-only) — safe.
- New, verified here: gate covers the row, not the upload — presigned PUT for any key (`schema.graphql:242`), `.upload` suffix (`buckets.ts:61`) fires processUploadedImage (thumbnails/webp, Recognitions, SEO sidecars, waves) with no capture record; `photoHash` binds no bytes; `lat`/`lon` unsigned yet drive geocoding/waves/feeds; no volume cap (free-form nonce, no freshness bound, no rate limit).
- Result: presented to user, dispositions requested; no code changes authorized. Block 2 open.

## 6 — Block 2 · Broad strokes — scope paragraph written, gaps recorded

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-04T19:47:02-05:00

- Action: User dispositions on Block 2's second opinion — add the honest scope paragraph to the narrative; record all four gaps; no code today.
- Written, not coded: ticket Boundaries gained three bullets (row-not-bytes gate incl. presign + `.upload` trigger; unsigned lat/lon and unverified photoHash; no volume cap), plus a Notes line clarifying "upload" in the title means the create — left unrewritten because accepted Block 1 quotes that Description verbatim.
- `_bmad-output/deferred-work.md` gained: gate the presigned PUT / bind bytes to the record, and volume capping with why a blanket capturedAt freshness bound would break offline retries. Plan's Review section records this second opinion and its corroborations.
- Block 2 remains open pending user acceptance.

## 7 — Block 2 accepted; record updates committed

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-04T19:51:31-05:00

- Action: User accepted Block 2 · Broad strokes and asked for the record updates to be committed now.
- Result: Committed as a docs-only follow-up on main (unpushed): ticket Boundaries + Notes wording line, plan Review section, two deferred-work entries, Block 2's scope paragraph, log entries 5–6. No code in that commit; suite state unchanged from 294b2d3 (453 passing / 6 failing baseline).
- Next: Block 3 · The gate: who may write at all is now current.

## 8 — Block 3 · The gate — runtime probe; two self-authored fixes

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-04T22:01:57-05:00

- Action: Second opinion at Block 3 by a probe agent with runtime evidence. Gate held (uuid shapes, wire values, hmac robustness, malformed anchors, no pre-verification writes); takeover reproduced end to end; presign reaches SEO sidecar keys.
- Fixed here because self-authored: `MAX_HASH_BYTES` ceiling on `capturePhotoHash` and truncated hash in the accept log line. Three new tests; all three fail against stashed pre-fix sources. File 28 passing; full suite 457 passing / 6 failing (baseline); tsc clean; ts-standard findings unchanged at 13.
- Recorded not coded: presign entry sharpened to name sidecar/SEO poisoning; new DECLINED entry for `deletePhoto`'s missing ownership check per user decision 2026-12-04. Block 3 stays open pending acceptance.
