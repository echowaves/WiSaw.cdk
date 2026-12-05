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

## 9 — Block 3 accepted; 1a3ec33 committed; Block 4 current

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-04T22:09:44-05:00

- Action: User accepted Block 3 · The gate. Committed 1a3ec33 (hash ceiling + truncated log line + records from that review); tree clean; stack on main is 145ca00, 294b2d3, 584b263, 1a3ec33, nothing pushed.
- Result: Suite at last run: 457 passing / 6 failing (documented baseline); three of the new cases verified to fail against stashed pre-fix sources.
- Next: Block 4 · One statement for the photo and its nonce now current; Formal review proposed there as the next move. Migrations and deploys remain operator steps.

## 10 — Block 4 · Formal review invoked; findings triaged

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T08:15:11-05:00

- Action: Formal review invoked (bmad-code-review, full mode) on range 9eedbf6..1a3ec33 — four lenses in parallel over diff + claims.
- Result: 32 raw findings triaged by hand against source; 1 rejected as false (psql.clean() does not release our pooled connection: it kills surplus backends); grouped to 23.

## 11 — Formal review routing and user decisions

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T08:15:11-05:00

- Decisions (5 decision-needed items resolved): rollback stays DROP with a documented hazard; tables renamed DeviceSecrets/CaptureNonces with written TEXT-PK + epoch-ms exceptions in the migration instructions; recovery reads filter "active" = true; device ids case-folded at register and lookup; nonces createdAt index added pre-deploy.
- Open: Verification against a real Postgres deferred to the operator leg.

## 12 — Patch round applied; records re-synced

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T08:15:11-05:00

- Applied: Refusal logging (reason only, never secret/hmac), psql.clean() on rejection paths, 23505 branches scoped by table, base64 length guard before decode, rollback runbook in the plan, records re-synced (anchors, links, dates, counts). tests/device-bound-capture.js now 44 cases; the four behaviour cases fail against pre-fix sources.
- Also: Narrative anchors/links/dates corrected in place — three intra-_bmad-output links were one level too high; thirteen 2026-12-05 dates were a date that had not happened.

## 13 — Correction to entry 12's dating note

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T08:18:17-05:00

- Correction: Entry 12's "thirteen 2026-12-05 dates were a date that had not happened" line was itself wrong — the session crossed midnight; it is now 2026-12-05.
- Correct dating now recorded: walkthrough second/third review rounds and their commits (294b2d3, 584b263, 1a3ec33) are 2026-12-04; the formal code review, its five user decisions and the patch round are 2026-12-05. The log's own timestamps were already correct.

## 14 — Block 4 · Second opinion refutes two claims; live defect fixed

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T08:44:06-05:00

- Action: Second opinion on Block 4 (fresh agent, read-only, runtime harness in $TMPDIR) refuted two claims and caught a live defect introduced by the review's own patch round: the 23505 classifier named `capture_nonces` after the table became `CaptureNonces`, so the nonce-race branch never fired — duplicate submits returned a raw Postgres error to the client, logged as an ordinary refusal; the covering test used a constraint name Postgres cannot generate.
- Also refuted: the BEGIN/COMMIT rationale (serverless-postgres keeps one client per instance).
- Result: Fixed in 8ce53a7 with three reporting shapes pinned, ON CONFLICT and outcome.written now asserted, cleanup routed through _discardConnection; 48 cases, three fail pre-fix. Block 4 remains current.

## 15 — Block 4 accepted; Block 5 current

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T08:58:07-05:00

- Action: User accepted Block 4 on 2026-12-05, explicitly because the second opinion converted prose claims into pinned behaviour (replay verdict across all three Postgres error shapes, unconditional nonce insert, post-commit vs refusal).
- Result: Narrative anchors re-pointed to current sources after the fix commit; remaining unproven items named as operator checks. Block 5 (replays and honest retries) is now CURRENT.

## 16 — Block 5 accepted with two recorded soft spots

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T09:13:17-05:00

- Action: User accepted Block 5 (replays and honest retries) on 2026-12-05 as it stands, with two soft spots recorded rather than resolved: the "response was lost" innocence assumption is only as safe as registration, which remains open to any API-key holder (Block 3 gap, deferred work); and no test drives genuinely concurrent invocations, so the four call sites' equivalence rests on reading until the live Postgres leg runs.
- Next: Block 6 (the byte contract shared with the app) is now CURRENT.

## 17 — Block 6 accepted with two findings recorded

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T09:27:00-05:00

- Action: User accepted Block 6 on 2026-12-05. Two findings recorded, no code changes: `capturedAt` is signature time rather than capture time (the app sets `Date.now()` when the item is enqueued and the signed record rides the offline queue unchanged), so a server-side freshness bound would reject legitimately queued uploads; and our base64 acceptance is deliberately stricter than the app's (exact padded round-trip here, trailing `=` stripped there).
- Next: Wording noted for the ticket's next refinement, the asymmetry parked as deferred work. Block 7 now CURRENT.

## 18 — Blocks 7 and 8 accepted with three limits on the record

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T09:27:00-05:00

- Action: User accepted Block 7 on 2026-12-05 with three limits on the record: nothing authenticates the caller (API-key-only, so any key-holder can overwrite any device's anchor), "nothing leaks the secret" describes application code and not CloudWatch request bodies or RDS dumps, and silent anchor replacement on re-registration has no log line — raised, deliberately not fixed.
- Result: Block 8 then accepted in the same pass.

## 19 — Blocks 7 and 8 closed in 140c362; Block 9 current

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T09:27:00-05:00

- Action: Blocks 7 and 8 closed 2026-12-05 in commit 140c362. Block 8's silently-null resolver failure mode is now pinned by the review round's wiring cases; the deployed schema carrying the required args stays a live-stack check.
- Next: Block 9 (periphery: tests, migrations, records) is now CURRENT. Note the standing scribe agent failed on a model error; these three entries were written by a replacement.

## 20 — Scribe handoff recorded

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T09:27:20-05:00

- Note: The standing scribe agent was lost to a model error after entry 16, so entries 17 onward were written by a replacement scribe.
- Result: Nothing about entries 1–19 changed; the log remains append-only.

## 21 — Blocks 6, 7 and 8 accepted and logged; Block 9 remaining

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T09:27:20-05:00

- Action: Blocks 6, 7 and 8 accepted and logged on 2026-12-05 (entries 17–19).
- Next: Remaining in the walkthrough is Block 9 (periphery — tests, migrations, records), plus closing the operator leg: both migrations per environment, deploy, then one photo, one video, a repeat create and an unregistered refusal against the live test stack.

## 22 — Block 9 accepted; walkthrough closed, operator leg remains

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T09:28:49-05:00

- Action: User accepted Block 9 on 2026-12-05, closing the walkthrough — all nine blocks accepted. Commit 6253ec5 recorded the acceptance.
- Next: What remains is entirely the operator leg, owed by a person: apply both migrations per environment, check the deployed constraint and index names (CaptureNonces_pkey, idx_CaptureNonces_createdAt), deploy, then run the live app leg — one photo, one video, a repeat create, and one unregistered refusal. Nothing was pushed or deployed by this session; the branch is 19 commits ahead of origin/main.

## 23 — Walkthrough closed for good; ticket done

Session: bbebfa3c-af7f-470d-9d16-15159eaff9bc · Timestamp: 2026-12-05T09:30:24-05:00

- Action: User accepted Block 9 and marked the ticket done 2026-12-05; status recorded in the frontmatter and Notes, with the live leg still owed on their side (migrations per environment, the constraint/index name checks, the deploy, and one photo / one video / one repeated create / one unregistered refusal against the test stack).
- Note: AC8's live condition belongs to them — nothing was deployed or verified against a real database. Branch is 22 commits ahead of origin/main, unpushed by choice.
