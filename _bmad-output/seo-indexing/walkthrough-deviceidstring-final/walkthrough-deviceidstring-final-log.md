# Review log: walkthrough-deviceidstring-final

Target: branch `feat/device-bound-capture` @ WiSaw.cdk 43055da / WiSaw 71bb4c70 (PR #19, both repos) — the built deviceIdString attestation model.

## 1 — whole review — kickoff

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T09:45:00-05:00

- Action: Opened walkthrough of the final state (post-build, post-Quick-review) with one user-supplied investigation question: why is nick+secret persisted on the device (option A)?
- Result: Narrative created with 8 blocks; block 7 carries the investigation. Preliminary finding: stored credentials are only consumed when a device's server row is gone but it keeps the uuid (cap-trim/loss) — gate case 1 covers all normal re-attestation without credentials. User's model (human-held secret, reset from an attested device) is not what updateSecret implements today — rotation is old-secret-knowledge-authorized; proof-based authorization belongs to the later validation initiative. Fork presented: keep / drop / defer option A.
- Evidence: WiSaw.cdk lambda-fns/controllers/attestation/_attestation.ts (gate cases), migrations/20261206120001+2, lambda-fns/controllers/secrets/update.ts (UPDATE matches _hash(old secret)); WiSaw src/screens/Secret/reducer.js storeSecret L288, src/utils/deviceAttestation.js getStoredCredentials L136.
- Open: user decision on block 7 (keep / drop / defer option A).

## 2 — block 1 — accepted

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T10:26:00-05:00

- Action: Presented block 1 (Intent, from the plan's frozen intent block); user accepted.
- Result: Block 1 done, no changes. Tree dirtiness at this point is only the new walkthrough folder itself (untracked); prior walkthrough artifacts are committed in this repo (bc10339), so this one commits at wrap-up.

## 3 — block 2 — Draw move

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T10:28:00-05:00

- Action: Drew the launch-attestation flow as a Mermaid sequence diagram (App → getChallenge Lambda → record Lambda → Postgres), step order verified against the controllers, not memory.
- Result: Source saved to draw-launch-attestation.mmd in this folder; rendered in chat. Verified orderings: getChallenge hashes then gates BEFORE minting (getChallenge.ts L33/L37/L48/L52); record consumes the challenge (hash match + expiry) BEFORE re-running the gate (L148/L153), then verifies, upserts, trims (verifyAndRecord L109/L117); refund path deletes the challenge on infra failure only (L168).
- Evidence: lambda-fns/controllers/attestation/getChallenge.ts, recordDeviceAttestation.ts lines cited above.

## 4 — block 2 — accepted

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T10:30:00-05:00

- Action: Presented block 2 (five entry points); user selected Draw; sequence diagram rendered and saved.
- Result: Block 2 done, no changes to code or narrative content.

## 5 — block 3 — accepted

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T10:32:00-05:00

- Action: Presented block 3 (hash-keyed table, BIND-1 challenge binding, documented TEXT-uuid departure); user accepted without moves.
- Result: Block 3 done, no changes.

## 6 — block 4 — accepted after Formal review

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T14:16:00-05:00

- Action: Presented block 4; user selected Formal review. Ran full code-review workflow with all four lenses sequentially, produced 14 raw findings deduplicated to 6, then applied D1-D3 fixes and added D4 mixed-case uuid test. Tests 51/51 passing.
- Result: Block 4 done after fix pass. Changes: D1 (uuid case normalization in gate), D2 (live-challenge cap scoped by device), D3 (deterministic trim + bound OFFSET), D4 (trim best-effort). Commit dcc31c9.
- Evidence: /var/folders/gq/zxnwqjwd75d_2rhgbzzc_0n00000gn/T/gate-triage.md (normalization list); tests/device-attestation.js 51 passing.

## 7 — block 5 — Draw move

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T14:18:00-05:00

- Action: Drew the DeviceAttestations row lifecycle as a Mermaid state diagram: recorded via upsert (ROT-1 in-place attribute updates, no supersession), trimmed beyond N=3 per (uuid,platform) with deterministic tie-breaker and best-effort semantics (D4 patch), per-device revoke (REVOKE-1/2), and the rejoin path for a trimmed device (gate case 2/4 — the link to block 7's secret-storage question).
- Result: Source saved to draw-record-cap-revoke.mmd in this folder; rendered in chat.

## 8 — block 5 — accepted

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T14:18:00-05:00

- Action: Presented block 5; user requested Draw; state diagram rendered and saved; user accepted.
- Result: Block 5 done, no code changes.

## 9 — block 6 — accepted

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T14:18:00-05:00

- Action: Presented block 6 (client lifecycle); user accepted without moves.
- Result: Block 6 done, no changes.

## 10 — block 7 — Drop persistence

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T14:19:00-05:00

- Action: Presented the investigation (option A cost/benefit). User chose "Drop persistence". Implemented client changes: removed storeSecret + getStoredCredentials; attestation mutations now pass nickName:null, secret:null; tests updated. Verified 31/31 targeted tests pass.
- Result: Block 7 narrative updated. Client tree dirty with 6 files changed; needs commit. Open follow-up: server-side updateSecret/registerSecret still store raw uuid for Secrets, but gate now lowercases; that was fixed in the cdk patch (dcc31c9).
- Evidence: /var/folders/gq/zxnwqjwd75d_2rhgbzzc_0n00000gn/T/gate-triage.md; targeted jest 31/31.
- Open: commit WiSaw changes; update WiSaw AGENTS.md stale bullet (deferred earlier); decide whether to update the plan frontmatter to capture this post-build scope change.

## 11 — block 7 — accepted

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T14:20:00-05:00

- Action: Block 7 decision "drop persistence" implemented and committed in WiSaw (21c3faf8). Targeted client tests 31/31.
- Result: Block 7 done.

## 12 — block 8 — accepted; review complete

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-10T14:24:00-05:00

- Action: Presented block 8 (periphery); user accepted and selected Wrap-up.
- Result: All 8 blocks done. Commits ready to push: cdk dcc31c9 (gate fixes D1-D4 + mixed-case test), WiSaw 21c3faf8 (drop secret persistence).
- Evidence: git status clean except walkthrough artifacts (about to be committed with the review).
- Open: push both branches; remind user of NODEJS_24_X note for PR #19 and deploy commands (user runs, never me); stale WiSaw AGENTS.md bullet still deferred in deferred-work.md.
