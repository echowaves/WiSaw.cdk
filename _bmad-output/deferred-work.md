- source_plan: `_bmad-output/plan-seo-sidecar-lifecycle.md`
  summary: Original photo media is never deleted — `processDeletedImage` deletes S3 key `<id>` while every reader uses `<id>.webp`.
  evidence: Discovered while planning sidecar cleanup (`lambda-fns/lambdas/processDeletedImage/index.ts:16,46` vs `lambda-fns/models/photo.ts:25`, `lambda-fns/lambdas/processUploadedImage/index.ts:55`). Left out by the human at planning: it is storage hygiene with its own blast radius (videos are `.mov`/`.mp4`, and actually deleting originals makes user media loss irreversible), so it needs its own change and product sign-off.

- source_plan: `_bmad-output/backlog/story-device-bound-photo-capture-plan.md`
  summary: OPEN — nothing prunes `capture_nonces`, so it grows for the life of the deployment (one row per accepted upload, forever). A retention window needs deciding against the app's real retry horizon: its offline queue can hold an unsigned-but-recorded upload for as long as a device stays offline, and pruning below that window turns a legitimate retry into a refusal. Likely a small scheduled trim or a `createdAt` index plus a periodic delete, not a new service.
  evidence: Table created by migration `20261204120001-create-capture-nonces.js`; the create path inserts one row per accepted capture and no code reads `createdAt`.

- source_plan: `_bmad-output/backlog/story-device-bound-photo-capture-plan.md`
  summary: OPEN — a registered device secret can never be revoked. A wiped device recovers by re-registering over itself, but a stolen or sold device keeps a working signing anchor until its owner reinstalls the app, and there is no operator path to drop one. Needs a product call on who may revoke (the user from another device? a facilitator? an operator?) before there is anything to build; until then Option A's guarantee is "cost of forging uploads goes up", not "a stolen device can be locked out".
  evidence: `device_secrets` has no active/revoked column and `registerDeviceSecret` only ever inserts or replaces; the app's own re-registration flag (`DEVICE_SECRET_REGISTERED_KEY`) means a client that still holds the secret never re-registers, so an operator-side delete would resurface on that device's next upload.

- source_plan: `_bmad-output/backlog/story-device-bound-photo-capture-plan.md`
  summary: PARKED — hardware attestation (Option B) was declined for this change in favour of Option A (device-held secret + HMAC, no attestation). Revisit only if forged uploads survive monitoring, since the current anchor lives in SecureStore and a rooted device can read it; it would mean per-platform attestation services and an enrollment flow the app does not have today.
  evidence: User decision 2026-12-04 recorded in `_bmad-output/backlog/story-device-bound-photo-capture.md`, Notes.
