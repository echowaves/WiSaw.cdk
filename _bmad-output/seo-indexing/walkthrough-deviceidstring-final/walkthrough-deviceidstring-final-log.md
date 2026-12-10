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
