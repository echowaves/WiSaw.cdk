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
