# Review log: device attestation at launch — verify against main

Target: branch `feat/device-bound-capture` vs `main` (40 commits; implementation surface 15 files, +1309/−1) — PR #19. Re-verification requested by the user ("verify the current branch implementation again as [against] main"); an earlier walkthrough covered the original capture-gate commit (`walkthrough-device-bound-capture/`, now rolled back).

## 1 — orientation — target and intent established

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-08T20:35:03-05:00

- Action: Identified target as the whole branch diff vs `main` (PR #19, base main @ 9eedbf6). Read covering record `_bmad-output/device-attestation-at-launch-record.md` and paired plan `_bmad-output/plan-attestation-reset-on-secret-change.md` in full; read PR #19 body. The record covers through `476b588`; five commits post-date it (`8f9beb3` keyId charset fix, `51c810d` review hardening, `d65cef1` nonce refund, `3afc3a6`+`1453edf` schema-only ASCAN autofixes).
- Result: Intent sourced from PR body + plan (verbatim in narrative Block 1). Nine blocks set. No findings accepted yet — orientation only.
- Evidence: `git log --oneline main..HEAD`; `gh pr view 19`; the two record/plan files above.
- Open: The six post-record commits are not reflected in the implementation record; block 8 is dedicated to the two schema-only autofixes.

## 2 — narrative created — verification evidence gathered

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-08T20:36:30-05:00

- Action: Read all implementation files (schema diff, 5 attestation controllers/helpers, wiring diffs, migrations, tests) before writing the narrative; ran the pinning suite.
- Result: `tests/device-attestation.js` 37/37 passing under `npx mocha --exit --require @babel/register`. Rollback verified mechanically: empty diff on `lambda-fns/controllers/photos/create.ts` vs main; gate files absent from branch tree. **Finding (open, block 8):** commits `3afc3a6`+`1453edf` added required `deviceSecret: String!` to all three attestation mutations in the schema only — no controller accepts it (`lambda-fns/index.ts` getArgs unchanged), no verifier checks it, and the app client `../WiSaw/src/utils/deviceAttestation.js` sends no such argument. Pushing this schema to AppSync would make every attestation call fail argument validation; the ownership-proof design was deliberately deferred (plan "Follow-ups"). Disposition pending user in block 8.
- Evidence: `git diff main...HEAD -- graphql/schema.graphql`; grep for `deviceSecret` across lambda-fns/lib/tests (zero hits); `grep deviceSecret ../WiSaw/src/utils/deviceAttestation.js` (zero hits).
- Open: Block 8 disposition (revert the autofix vs implement ownership proof vs coordinate with app repo); whether to update the implementation record with the six post-record commits.

## 3 — Block 1 · Intent — second opinion; findings verified

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-08T20:52:00-05:00

- Action: Fresh general-purpose subagent (no review context, told to ignore _bmad-output/.agents) fetched PR #19 itself and falsified each claim against git reality.
- Result: Claims 1, 3, 4 confirmed; deviceSecret gap independently re-found. Claim 2 nuance: the deleted gate files never existed on main — rollback undoes branch-local work (net state = main shape, so PR wording stands). New findings, all verified by me before logging: (a) `AGENTS.md:22` still references deleted `captureRecord.ts`/`tests/device-bound-capture.js`; (b) `.github/instructions/db-migrations.instructions.md:32-34` cites the rolled-back DeviceSecrets/CaptureNonces migrations as "documented exceptions"; (c) `.codacy.yml` +2 lines unmentioned in PR body; (d) PR body says "two mutations" — three exist (revoke postdates it); (e) PR body's "Node 22.23.5 confirmed" is stale vs final NODEJS_24_X bump. Dispositions: (a)(b) recorded as Block 9 periphery entries; (d)(e) noted in narrative Blocks 1/9; (c) Block 9 entry. Nothing fixed yet — all pending user disposition.
- Evidence: subagent report (this session); `git diff main...HEAD --stat -- .codacy.yml`; greps on AGENTS.md and db-migrations.instructions.md above.
- Open: Block 1 still unaccepted; stale-doc fixes (a)(b) await user disposition in Block 9.

## 4 — Block 1 · Intent — stale docs fixed per user direction

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-08T21:24:00-05:00

- Action: User directed "fix the stale docs now". Removed the dead capture-contract bullet from `AGENTS.md` (referenced deleted `captureRecord.ts`, `tests/device-bound-capture.js`, and app-side `deviceCredential.js` — verified all absent from both repos). Rewrote the "Documented exceptions" section in `.github/instructions/db-migrations.instructions.md`: replaced the rolled-back DeviceSecrets/CaptureNonces entries with the live attestation migrations' real departures (TEXT uuid, natural keys, BIGINT epoch ms), cross-checked against the migration bodies. Also fixed two dangling "same documented exception as the rolled-back DeviceSecrets table" references in the headers of `migrations/20261206120001*` and `20261206120002*`.
- Result: All four files edited; grep confirms no stale refs remain (only the legit branch name `feat/device-bound-capture`). Both migrations still parse (`node --check`); `tests/device-attestation.js` 37/37 passing. Note: the AGENTS.md edit sits inside the bmad-managed block — a future bmad-project-context refresh may regenerate it; content now matches repo state so a refresh should converge on the same text.
- Evidence: `git status --short` (4 modified files); grep + node --check + mocha outputs this session.
- Open: Tree dirty — commit decision pending user (asked in session). Block 1 still unaccepted.

## 5 — Block 2 · Broad strokes — formal review (bmad-review) completed

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-09T14:10:00-05:00

- Action: User invoked /bmad-review on the branch with cross-repo (WiSaw client) scope. Lenses run sequentially per user instruction (parallel launches cancelled): adversarial 15 findings; edge-case 9 incl. kind=assumption-verdict on the uuid-guessability assumption; verification-gap 3. Staged content/claims files under $TMPDIR.
- Result: Top cross-lens overlap = deviceSecret: String! schema drift (all three lenses) — confirms Block 8 finding. UUID assumption verdict: DOES NOT HOLD as stated — uuids are public bearer ids (Photo.uuid in every feed response; getFriendsByUUID), not secrets; brute-force irrelevance moot. User clarified uuid is a USER identifier carried across devices via nick+secret (registerSecret returns existing uuid); multi-device already supported by ON CONFLICT (uuid, platform). Assumption holds only while DeviceAttestations rows carry no security meaning and the assertion epic re-verifies ownership.
- Evidence: three lens JSON arrays presented in chat; direct verification of Photo.uuid (schema.graphql:21), registerSecret carry-over (secrets/register.ts), upsert conflict target (recordDeviceAttestation.ts).
- Open: Block 8 disposition unchanged (deviceSecret revert vs implement); walkthrough continues at Block 2 acceptance.

## 6 — Block 2 · Broad strokes — assumption verdict corrected (user clarification)

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-09T14:45:00-05:00

- Action: User clarified the uuid is a USER identifier carried across devices via nick+secret and may be live on multiple devices per platform. Re-verified the schema against that model.
- Result: Corrects my earlier "multi-device already supported" statement — it holds only cross-platform. `uq_DeviceAttestations_uuid_platform` (migrations/20261206120001:57-60) + upsert ON CONFLICT (uuid, platform) DO UPDATE models replacement, not coexistence: a second iOS device carrying the same uuid overwrites row (uuid, ios, keyId_A) with keyId_iPad; device A's client skip check (stored.uuid+platform match) then never re-attests, so under future assertion-binding A's assertions fail against the stored keyId forever. New finding for Block 8: drop the unique key (one row per attestation, optionally unique on (uuid, platform, keyId)) or change client skip to compare keyId — both-repo change. Assumption verdict otherwise stands: uuids are public bearer ids (Photo.uuid in feed responses), deferral safe only until assertion-binding trusts rows.
- Evidence: migrations/20261206120001-create-device-attestations.js:57-60; recordDeviceAttestation.ts upsert; WiSaw deviceAttestation.js attestOnce skip check; registerSecret carry-over path (reducer.js + secrets/register.ts).
- Open: Block 8 disposition now has four options — revert autofix, implement ownership proof, coordinate with app repo, plus the (uuid, platform) uniqueness fix.

## 7 — Block 2 accepted; narrative revised; Block 3 presented

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-09T14:55:00-05:00

- Action: User accepted Block 2 ("continue the walkthrough narrative first"). Checked it in the narrative silently; wove the bmad-review findings into Blocks 4 (cap TOCTOU, missing index), 5 (lazy-require claim false), 6 (asymmetric freshness window, response.json outside try/catch), 7 (multi-device supersede gap), and 8 (deviceSecret confirmed by all three lenses; open items now numbered: revert/implement/coordinate, ownership-proof honesty vs public-uuid reality, (uuid, platform) uniqueness fix).
- Result: Narrative current through the formal review. Block 3 · Rollback presented with suggested move Test (photo suite + attestation suite for dangling references); no Draw/Drive value on a pure-deletion block.
- Evidence: narrative file edits this turn; log entries 5–6 for the underlying findings.
- Open: Commit decision on dirty tree deferred by user ("continue the walkthrough first"); Blocks 3–9 remain.

## 8 — Block 8 decision recorded early (user), sub-decisions asked

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-09T15:15:00-05:00

- Action: User answered the Block 8 disposition early when asked which decision was pending: deviceSecret IS necessary — (uuid, platform) + deviceSecret is the unique attestation; nick+secret must NOT be required to attest a device (anonymous sharing principle; p2p identity optional, used to carry the uuid between devices).
- Result: Recorded in narrative Block 8: implement, not revert; per-device secret, not credentials. Dissolves the multi-device supersede finding (per-device rows coexist) and the updateSecret doc finding (rotation should not revoke — fix AGENTS.md instead of adding a client call). Asked two sub-decisions by form: triple vs password uniqueness semantics; which mutations take the argument. Assumed pending overrule: client-generated random in SecureStore, hashed server-side.
- Evidence: user message 2026-12-09T15:09; narrative Block 8 edit this turn.
- Open: sub-decisions pending; Block 3 still unaccepted; commit decision on dirty tree still deferred.

## 9 — Block 8 model locked (user sub-decisions)

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-09T15:25:00-05:00

- Action: User answered both sub-decisions by form + take: revoke is per-device (presenting device proves its own secret; stranger knowing uuid cannot wipe); cleanup is cap-N=3 on record per (uuid, platform). Take reframes the key: deviceSecret is per-device and stable for the installation's lifetime (never rotates, unlike uuid); unique key = deviceSecret alone, one row per device; uuid/platform are stored attributes updated on re-attestation after uuid rotation. Verified resetSecret makes no server identity call (reducer.js:187 — revoke + local deletes only), so "uuid changes on a device" is client-side.
- Result: Block 8 narrative now holds the full resolved model incl. residuals for the assertion epic (stranger can add own row; cap-deleted live row strands until next install/reset; cap-exhaustion DoS bounded by 10-min TTL) and the implementation note (real feature, not revert; AGENTS.md reset-semantics correction).
- Evidence: user form response + take (2026-12-09T15:09 turn); narrative Block 8 edit this turn; reducer.js grep.
- Open: Block 3 still unaccepted; commit decision on dirty tree deferred; implementation itself is a follow-up task, not part of this review.

## 10 — Block 8: joining rule added (user clarification), residual (a) closed

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-09T15:45:00-05:00

- Action: User clarified the planted-row residual is not acceptable: a new device (new deviceSecret) may use an existing uuid only by providing that uuid's already-registered nick+secret — which is what restore/carry-over means; no arbitrary device may simply reuse an existing UUID.
- Result: Recorded as a 4-case gate in narrative Block 8 (original-device re-attest → allow; registered uuid → verify credentials; brand-new uuid → anonymous allow; existing-but-unregistered uuid → reject). Consequence noted: anonymous identities are device-bound; registration is what makes an identity portable — consistent with the user's earlier statement that nick+secret exist to carry the uuid. Residual (a) closed; cap-stranding and TTL-bounded cap-exhaustion remain accepted residuals for the assertion epic. Schema note updated: optional nickName/secret args on challenge+record only.
- Evidence: user message 2026-12-09T15:42 turn; narrative Block 8 edit this turn.
- Open: implementation is a follow-up task (both repos); Block 3 still unaccepted; dirty-tree commit deferred.

## 11 — Wrap-up: review closed, dispositions committed

Session: 8464ace3-9851-4b90-a323-e4c86837ba65 · Timestamp: 2026-12-09T16:30:00-05:00

- Action: User closed the review ("close everything… unless open questions") and answered the three closing decisions by form: revert autofixes (deviceSecret as follow-up PR across both repos, reflected in WiSaw BMad structures); fix cheap correctness items now, defer index/TOCTOU/Google tests to the deviceSecret task, keep NODEJS_24_X with recorded decision, SSM move optional; commit dirty tree.
- Result: Committed cdc9609 (doc fixes), 3fde6b7+31b7033 (autofix reverts — schema back to pure additive), 183bd9c (six correctness fixes: response.json try/catch ×2, lazy-require comment, .env.sample wording, migration header invariant, AGENTS.md reset semantics, trailing newline). Verified: node --check on migration, tests/device-attestation.js 37/37. Decision recorded in _bmad-output/deferred-work.md (resolved entry), both paired plans, and the WiSaw app-repo plan (uncommitted there — user's repo workflow). Narrative blocks all checked; Closed section added. Cleaned .review-tmp/ scratch and $TMPDIR staging files.
- Evidence: git log this turn; mocha output 37 passing; schema sed check post-revert.
- Open: branch not pushed (user decision); follow-up implementation task for the deviceSecret model across both repos, design locked in Block 8.

## 12 — Post-close: Codacy PR #19 triage; two gate findings correct Block 8's residual wording

Session: ab3391f9-5d72-43d7-b8da-c46327fb2dce · Timestamp: 2026-12-10T18:45:00-05:00

- Action: Triaged the Codacy PR report (29 new: 5 critical + 19 high security, 5 medium complexity) together with the GitHub Advanced Security AI-scan comments on PR #19. Codacy's per-issue list was unavailable (app requires login; CLI blocked from its `~/.cache` tool paths by the sandbox); complexity reproduced locally with lizard instead (CCN>8 hits in `assertPlayPayload`, the CCN-29 test block, record/challenge/register controllers; `tests/device-attestation.js` also trips the 500-nloc file rule).
- Result: The security findings restate the already-decided ownership-proof model (Block 8–9 dispositions; `deferred-work.md` resolved entry 2026-12-09) EXCEPT two, verified against the code and new as of 2026-12-10: (1) gate case 3 treats an existing unattested anonymous uuid (photos, no `Secrets`/`DeviceAttestations` rows) as fresh, so a stranger can attest it and lock the real owner out via case 4 — this corrects Block 8's claim that a stranger "cannot join an anonymous one at all"; (2) `registerSecret`'s create branch mints a `Secrets` row for any uuid, which then satisfies gate case 2 for an attacker-chosen identity on an attested-but-unregistered uuid. User disposition: record both in `deferred-work.md` (2026-12-10 section) and correct the residual wording here; hardening (case 3 requires no `Photos` footprint; registerSecret refuses attested uuids) plus the complexity/clone cleanup go into a follow-up build on this branch.
- Evidence: `gh api repos/echowaves/WiSaw.cdk/pulls/19/comments` (comments 2026-12-10T19:25/20:21/23:22Z); `_attestation.ts` `assertAttestationJoiningAllowed` and `register.ts` create branch read in full; lizard run over the changed files; `deferred-work.md` 2026-12-10 entries.
- Open: follow-up build (hardening + complexity/clones) — see the session's build ticket; Block-8 residual wording corrected in the narrative this turn.
