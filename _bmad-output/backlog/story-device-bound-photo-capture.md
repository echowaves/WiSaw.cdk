---
type: "story"
title: "A photo upload is only accepted with a capture record its device signed"
parent: none
covers: []
after: []
assignee: ""
refined: true
hitl: true
risk: high
status: done
---

<!-- status: done set by the user 2026-12-05, who accepted that the live leg (migrations, deploy, and one photo / one video / one replay / one unregistered refusal) stays owed on their side. -->

# A photo upload is only accepted with a capture record its device signed

## Description

Every createPhoto now carries the capture record the app minted at capture time — nonce, capture timestamp, file hash, and the signature over all four — and the backend accepts the upload only when that signature comes from the secret that device registered. A caller that does not hold a registered secret cannot create photo rows, whatever device id it claims.

This closes the hole where any client could post photos with no consequence attached to the device id it claims: before this change that id was a bare idempotency key, and nothing checked it. Registration happens lazily — a device registers its secret at its first upload, and re-registering replaces the anchor after a re-mint — so no enrollment step stands between a fresh install and its first photo.

What this does **not** buy is device authenticity. Registration asks for no proof of possession, and the API's only authorization is the key that ships inside the app bundle, so anyone holding that key can install or overwrite the anchor for any device id and then sign records that verify cleanly. Option A raises the cost of forging uploads from "trivial" to "deliberate"; it does not prove a real device with a real camera made the capture. See Boundaries and `deferred-work.md`.

## Acceptance Criteria

1. **A registered device's upload is accepted**
   **Given** a device whose secret is on file, and a capture record signed with that secret at capture time
   **When** its photo create arrives
   **Then** the photo row exists, the nonce it carried is recorded, and the caller gets back the same photo shape it got before this change

2. **An unregistered device is refused**
   **Given** a device id with no secret on file, presenting a complete and well-formed capture record
   **When** its photo create arrives
   **Then** the create is refused, and afterwards neither a photo row nor a nonce exists for it

3. **A signature from any other secret, or an altered record, is refused**
   **Given** a capture record signed with a different device's secret, or one whose photo id, nonce, timestamp, file hash or media type was changed after signing
   **When** its photo create arrives
   **Then** the create is refused and nothing at all is written for it

4. **A recorded nonce buys nothing a second time**
   **Given** a capture record whose nonce has already been recorded, presented for a photo that is not already that device's own
   **When** its photo create arrives
   **Then** the create is refused and no second photo row or nonce appears

5. **A client that never got its answer can retry**
   **Given** a verified record whose nonce was recorded together with a photo row belonging to that same device
   **When** the identical create is sent again because the response was lost
   **Then** the existing photo comes back unchanged rather than an error, so the upload queue drains

6. **The photo and its nonce are one unit**
   **Given** any failure at the moment of writing — the nonce taken by a concurrent copy of the same upload, or the process dying mid-write
   **When** that create ends
   **Then** either both the photo row and its nonce exist or neither does, and no path opens a multi-statement transaction on a connection shared with other concurrent creates

7. **Registration is repeatable and leaks nothing**
   **Given** a device registering its secret for the first time, or re-registering after minting a new one
   **When** the registration returns
   **Then** only the device id comes back, the secret on file for that id is the newest one sent, and neither the secret nor any signature over it appears in a response or a log line

8. **The suite proves the refusals**
   **Given** the test suite
   **When** it runs
   **Then** cases that fail before this change and pass after cover criteria 2, 3, 4 and 6, and `npm test` reports no failures beyond the five known getSeasonBoundaries ones

Verify: run `npm test`; then, on the deployed test environment once someone has applied the migrations and deployed, upload one photo and one video through the real app and repeat that upload's create — accepted once, the same photo handed back on the retry, and refused outright for a device that never registered.

## Boundaries

- Touch point: the photo create path — gains verification ahead of any write; owner: this ticket.
- Must not change: the device id stays the idempotency key and the user-visible identity; it earns no trust from being well-formed or from matching a known device.
- Must not change: an upload whose row already exists for that device still returns that row — the idempotent-retry contract that predates this work.
- Must not change: `deletePhoto` stays a soft delete; nothing here touches storage removal.
- The file hash inside the record is forensic only — the backend has no bytes to re-hash, so it verifies the signature over the hash, never the hash itself.
- Older installed app builds fail createPhoto from the moment these arguments are required. That is Option A's intent, not a regression to design around.
- Accepted gap, reviewed 2026-12-04: `registerDeviceSecret` proves nothing about the caller, and `lib/resources/app-sync.ts` authorizes with an API key alone (no user identity is available to any resolver). So the anchor a photo is verified against can be installed by whoever asks first for that device id. Fixing it needs an authenticated authorization mode, not a tweak here — recorded as deferred work.
- Accepted risk, reviewed 2026-12-04: the signed `type` is whatever the client's capture API reported, while this server rebuilds `'image' | 'video'` from the `video` flag. Any other value — including one `JSON.stringify` drops as undefined — makes that capture permanently unverifiable and the user sees only "re-capture required". Pinning it belongs on the app side; recorded as deferred work.
- Accepted scope, reviewed 2026-12-04: what this gate reaches is the photo **row**, not the bytes. `generateUploadUrl` presigns a PUT for any client-chosen key with no capture argument (`graphql/schema.graphql:242`, `lambda-fns/controllers/photos/generateUploadUrl.ts`), and the `.upload` suffix trigger (`lib/resources/buckets.ts:61`) runs `processUploadedImage` — thumbnails, webp, `Recognitions` rows, SEO sidecars, wave grouping — with no capture record in existence yet. "Accepted only with a signed record" therefore describes the create, never the object store; gating presigning is recorded as deferred work.
- Accepted limit, reviewed 2026-12-04: the signature covers `{ photoId, nonce, capturedAt, photoHash, type }` and nothing else. `lat`/`lon` — which drive geocoding, wave grouping and public feeds — are not bound to the capture, and `photoHash` is never compared against the stored object (see the forensic-only boundary above). Both follow from the byte contract the app signed first; changing either is an app-side signing change, not a backend tweak.
- Accepted limit, reviewed 2026-12-04: nothing caps volume once a record verifies — the nonce is any `[A-Za-z0-9_-]{8,128}` string, `capturedAt` is only checked to be a sane integer, and neither create nor registration is throttled. Recorded as deferred work, together with why a naive freshness bound would break the app's offline queue.
- Out of scope and recorded as deferred work: hardware attestation (Option B), how long a nonce must be kept and who prunes them, revoking a secret for a device that no longer holds it, and putting any freshness bound on `capturedAt`.
- No mobile app change lives here; the byte-level contract sits with the app's own credential module, and both sides are pinned by the same tests in this repo.

## References

- app — `../WiSaw/src/utils/deviceCredential.js`: canonical record bytes, the hand-rolled HMAC-SHA256, lazy secret registration
- app — `../WiSaw/src/screens/PhotosList/upload/photoUploadService.js`: what each createPhoto carries, and when a device registers
- tests — `tests/device-bound-capture.js`: the byte-level contract checked against the app's own construction, plus every refusal path
- policy — `AGENTS.md`, Running and verifying: migrations and deploys are run by a person, not here

## Notes

- Risk high: this sits in front of every photo upload. Rejecting wrongly stops users publishing; accepting wrongly lets an unregistered caller write as any device. Beyond the criteria, the check that matters is criterion 8's live leg — one real app upload and one repeated create on the test environment — because only a real client proves the two sides agree byte for byte.
- hitl: a person runs the migrations against each environment and deploys both stacks; this agent runs neither.
- Decision 2026-12-04 (User): Option A — device-held secret and signature, no hardware attestation; the capture arguments are required rather than optional.
- Decision 2026-12-04 (Agent): photo row and nonce go out in a single statement rather than an explicit transaction, because an open transaction here can be abandoned by an early return and inherited idle-in-transaction by the next invocation of the same warm container — which `psql.clean()` cannot reclaim. Criterion 6 is what keeps that honest. (Rationale corrected 2026-12-05: the original wording claimed another concurrent create could commit inside our transaction; `serverless-postgres` keeps one client per instance, so it cannot.)
- Assumption: a client retrying after a lost response is the only legitimate reason to meet a recorded nonce twice; anything else is treated as a replay. Worth revisiting if uploads start failing with "already used" in the field.
- Open question: nonces are never expired or pruned, so that table grows for the life of the deployment — who trims them, and how far back must they be kept to stay ahead of a client's retry window?
- Open question: nothing revokes a registered secret. A wiped device re-registers over itself, but a stolen one keeps a working anchor until its owner reinstalls.
- Review 2026-12-04 (second opinion, then verified here): the two idempotent recovery reads selected by photo id alone, so a caller could be handed another device's row — one of them inside the banned-device branch. Both now filter on device id as well; `tests/device-bound-capture.js` has cases that fail before that fix and pass after. Same review found the null-row branch in the write path described as "nonce already recorded" when a duplicate nonce actually raises 23505 and is caught below — comment corrected, behaviour unchanged.
- Accepted: refusals name their reason ("Unregistered device" vs "Capture signature mismatch"), which tells a caller whether a device id is registered. With the anchor open to anyone holding the API key anyway, unifying the message buys nothing today; revisit alongside authenticated registration.
- Not proven by the suite, only by the live leg: that the single statement really rolls back both rows on a real Postgres (the tests stub `psql`), and that AppSync renders the float timestamp with the same digits the client signed.
- Wording, reviewed 2026-12-04: "upload" in this ticket's title and Description means the createPhoto row create — all the gate can reach — while the presigned PUT that moves the bytes sits outside it (Boundaries). Left as written on purpose: Block 1 of the walkthrough quotes this Description verbatim and was accepted against it, so the wording gets corrected at the next refinement rather than mid-review.
- Formal review 2026-12-05 (`bmad-code-review`, range `9eedbf6..1a3ec33`, four lenses): 23 findings after
  dedup, 18 patched here, 5 deferred, 1 rejected as false. Full list in the plan's Code Review section.
- Decision 2026-12-05 (User): `down()` on the device-secrets migration stays a plain `DROP TABLE` and the
  rollback hazard is documented instead — undoing it strands every installed device, so the plan now
  carries the dump-first procedure under **Rollback**.
- Decision 2026-12-05 (User): tables renamed to `DeviceSecrets` / `CaptureNonces` to follow the migration
  convention, with the TEXT-PK and epoch-ms departures written into
  `.github/instructions/db-migrations.instructions.md` so nobody "corrects" them blind. Nonce table gains
  `idx_CaptureNonces_createdAt`.
- Decision 2026-12-05 (User): recovery reads filter `"active" = true`. A retry that races a soft delete now
  fails as an already-used capture instead of reporting success for a photo no feed will show.
- Decision 2026-12-05 (User): the anchor key is case-folded at registration and at lookup, so casing drift
  cannot leave a device with an anchor it can never satisfy. `Photos.uuid` still stores what the client sent.
- Decision 2026-12-05 (User): real-Postgres proof of the single-statement rollback stays out of this repo's
  suite — the stubbed tests plus the operator leg are the bar for this change.
- Regression caught by the Block 4 second opinion 2026-12-05 and fixed the same day: the table rename left `create.ts` classifying nonce conflicts against the old snake_case relation name, so the replay verdict never fired in production and a duplicate submit returned a raw Postgres error to the client. The test that seemed to cover it used a constraint name Postgres cannot generate. Fixed, with the real name and three reporting shapes pinned; `tests/device-bound-capture.js` is at 48 cases.
- Wording, reviewed 2026-12-05: `captureCapturedAt` is not "capture time" — the app sets it with `Date.now()` when the item is enqueued, and the signed record is then unchanged through the offline queue. The signed field is what matters for verification; nothing here needs renaming. Noted at the next refinement rather than mid-walkthrough, because Block 6 was accepted against the current wording.
- Compat note, reviewed 2026-12-05: our base64 rule is stricter than the app's — `decodeBase64OrNull` requires an exact padded round-trip, while `base64ToBytes` in the app strips trailing `=`. Both sides emit padded base64 today, so this is latent; it only bites if a future app path emits unpadded or URL-safe text, and then those captures are permanently unverifiable client-side too. Deliberate asymmetry, recorded so nobody "relaxes" one side blind.
- Also patched in that round: refusals log a reason (never the secret or signature) and release pooled
  backends like the success path does; over-long base64 is refused by length before decoding; the two 23505
  branches name the table each one means; `tests/device-bound-capture.js` grew to 44 cases, including ones
  that pin the schema → dispatcher → resolver legs and assert verification runs before the abuse count and
  the billed geocode.
- Status set to `done` by the user 2026-12-05 — with the live leg still owed on their side: migrations per environment, the constraint/index name checks, the deploy, and one photo / one video / one repeated create / one unregistered refusal against the test stack. AC8's live condition is theirs to confirm; nothing here was deployed or verified against a real database.
