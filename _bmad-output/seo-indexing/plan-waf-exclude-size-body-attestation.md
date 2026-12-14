---
title: 'Exclude WAF SizeRestrictions_BODY so recordDeviceAttestation proofs reach AppSync'
type: bugfix
ticket: ''
created: '2026-12-14'
status: built
baseline_revision: '65381e0a536fb3ebc3443660f3673564635223a3'
route: 'oneshot'
route_source: 'pinned'
risk: 'low'
review: 'quick'
review_source: 'pinned'
lenses_ran: ['quick']
review_loop_iteration: 0
context:
  - AGENTS.md
  - _bmad-output/incident-2026-12-11-launch-attestation-prod-outage.md
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Prod launch attestation is blocked at the WAF. `recordDeviceAttestation` carries the base64 App Attest proof (CBOR + Apple cert chain, ~12 KB JSON envelope) — the app's only >8 KB request — and `AWSManagedRulesCommonRuleSet#SizeRestrictions_BODY` (hard 8192-byte cap) answers it with a bare HTTP 403 before AppSync ever sees it. Elimination is complete and evidenced: the challenge passes from the same client/key/IP, `createPhoto` passes moments after the 403, and a curl A/B against prod differs only in body size (small → 200, ~12 KB → 403).

**Approach:** Exclude `SizeRestrictions_BODY` from the CommonRuleSet statement in `lib/resources/waf.ts` (decision already made by the user — not wire-contract restructuring, not removing the whole rule group), with a WHY comment so it is not "fixed" away later. Record the incident/diagnosis in `_bmad-output/` following the 2026-12-11 precedent, and update the AGENTS.md `bmad:context` block.

</frozen-after-approval>

## Implementation Notes

Oneshot route: single-file infra change with a user-decided design, plus records. Risk `low`: the shipped exclusion name matches the AWS CommonRuleSet rule table exactly (case-sensitive), the rest of CommonRuleSet's content inspection (XSS/RFI/SQLi) stays active, and DoS exposure stays bounded by AppSync's own request-size limit plus the per-IP rate-limit rule. Caveat (corrected after review): CFN deploy does NOT validate excluded-rule names — per AWS docs, invalid override names against managed rule groups are silently ignored — so the post-deploy curl A/B checklist is the real guard against a no-op exclusion. The exclusion applies to every `deployEnv()` — same code path, correct, since dev deploys carry the same attestation traffic.

- `lib/resources/waf.ts` — added `excludedRules: [{ name: 'SizeRestrictions_BODY' }]` to the `${deployEnv()}-aws-common-rule-set` (priority 20) CommonRuleSet statement, with the WHY comment (only >8 KB body, JSON-only POST /graphql, parameterized SQL, AppSync size limit, content rules remain). Rate-limit and IP-reputation rules untouched. No complexity impact (data literal, no branches).
- `_bmad-output/incident-2026-12-14-waf-blocks-record-attestation.md` — new incident record: symptom, elimination chain, curl A/B, root cause, fix, risk note, user-performed post-deploy checklist, and the `APP_ATTEST_ALLOW_DEVELOPMENT` follow-on constraint (explicitly out of scope). Cross-references the app-repo plan `../WiSaw/_bmad-output/initiative-feed-targeting-from-lists/plan-attestation-reset-on-secret-change.md` and the 2026-12-11 incident record.
- `AGENTS.md` `bmad:context` block — one new Known-pitfalls bullet: the WAF exclusion exists, why, and do-not-remove.
- Baseline `npm test` before any edit: 548 passing / 6 failing — exactly the 6 known failures documented in AGENTS.md (5 `getSeasonBoundaries` timezone cases + `edge-detail-truthfulness › names production…`). Post-change run: identical, 548 passing / 6 failing. `tsc`: one pre-existing error in `lambda-fns/controllers/attestation/recordDeviceAttestation.ts` (present at baseline, file untouched); `lib/resources/waf.ts` clean. `ts-standard` on waf.ts: one pre-existing `no-new` (present at baseline); no new lint issues.

## Review Triage Log

Quick review pass (lens `quick`, 1 reviewer): 2 findings, both verified real, both `low`, both patched in place (trivial record corrections; no code change).

- Finding 1 (records accuracy) — **low, patched**. Claim: the "a wrong excluded-rule name fails loudly at CFN deploy time" rationale (this plan's Implementation Notes + incident record Fix section) is unsupported; AWS docs say invalid override names against managed rule groups are **silently ignored**, and `ExcludedRules` is the legacy Count-override mechanism. Evidence checked: AWS WAF API reference (`ManagedRuleGroupStatement.ExcludedRules`, `RuleActionOverrides` note), AWS CloudFormation reference, AWS developer guide ("RuleActionOverrides replaces ExcludedRules"). Mitigating facts the reviewer verified: shipped name `SizeRestrictions_BODY` matches the AWS CommonRuleSet rule table exactly; CDK shape valid in pinned aws-cdk-lib. Action: corrected the rationale in both records — CFN does not guard typos; the post-deploy curl A/B is the real guard. Kept the user-decided `excludedRules` shape (not re-litigated); noted the modern `RuleActionOverrides` alternative in the incident record for future maintainers.
- Finding 2 (records accuracy) — **low, patched**. Claim: `consumeChallenge` is not the record resolver's first act. Evidence checked: `lambda-fns/controllers/attestation/recordDeviceAttestation.ts` lines 161–173 — `record()` runs the FMT-1 shape preamble (`attestContext` → `decodeAttestationBytes` → `assertAttestationKeyId` for iOS) before `consumeChallenge`, per the code's own comments. Diagnostic substance unaffected (rows stay unconsumed because the WAF 403'd before AppSync). Action: corrected the symptom parenthetical in the incident record.

## Verification

**Commands:**
- `npm test` -- expected: suite green (baseline captured pre-change; no new failures)
- `npx tsc --noEmit -p tsconfig.json` (or `npm run lint`) -- expected: no new type/lint errors in `lib/resources/waf.ts`

**Manual checks (post-deploy, user-performed — checklist carried into the incident record):**
- Re-run the curl A/B against prod: both small and ~12 KB bodies answer 200 (big one returns a GraphQL "unknown, expired, or already-used attestation nonce" error body — harmless, fake nonce consumes nothing).
- Relaunch the app (TestFlight/distributed build): client log shows `Device attestation recorded for platform ios`; `DeviceAttestations` gains a row with `environment = production`; the queued photo flows through the mutation gate.
- Out of scope: `APP_ATTEST_ALLOW_DEVELOPMENT` for dev-signed builds against prod is a separate user-owned decision — not set here.