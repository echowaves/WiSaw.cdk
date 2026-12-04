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
---

# A photo upload is only accepted with a capture record its device signed

## Description

Every createPhoto now carries the capture record the app minted at capture time — nonce, capture timestamp, file hash, and the signature over all four — and the backend accepts the upload only when that signature comes from the secret that device registered. A caller that does not hold a registered secret cannot create photo rows, whatever device id it claims.

This closes the hole where any client could post photos as anyone's device: the device id the client sends is an idempotency key and nothing more, so before this change it carried no consequence at all. Registration happens lazily — a device registers its secret at its first upload, and re-registering replaces the anchor after a re-mint — so no enrollment step stands between a fresh install and its first photo.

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
- Out of scope and recorded as deferred work: hardware attestation (Option B), how long a nonce must be kept and who prunes them, and revoking a secret for a device that no longer holds it.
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
- Decision 2026-12-04 (Agent): photo row and nonce go out in a single statement rather than an explicit transaction, because the pooled serverless connection cannot pin a transaction id — statements from another concurrent create could otherwise be committed by it. Criterion 6 is what keeps that honest.
- Assumption: a client retrying after a lost response is the only legitimate reason to meet a recorded nonce twice; anything else is treated as a replay. Worth revisiting if uploads start failing with "already used" in the field.
- Open question: nonces are never expired or pruned, so that table grows for the life of the deployment — who trims them, and how far back must they be kept to stay ahead of a client's retry window?
- Open question: nothing revokes a registered secret. A wiped device re-registers over itself, but a stolen one keeps a working anchor until its owner reinstalls.
