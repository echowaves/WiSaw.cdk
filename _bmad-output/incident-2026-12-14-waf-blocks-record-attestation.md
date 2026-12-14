# Incident record — WAF blocks `recordDeviceAttestation` in prod (2026-12-14)

Date: 2026-12-14. Branch: `feat/attested-mutations`.
Paired app-repo plan: `../WiSaw/_bmad-output/initiative-feed-targeting-from-lists/plan-attestation-reset-on-secret-change.md`.
Predecessor: `incident-2026-12-11-launch-attestation-prod-outage.md` (resolver-side failures).

## Symptom

Prod launch attestation is blocked at the WAF: `recordDeviceAttestation` never reaches AppSync.
Observed chain (2026-12-14, prod):

1. `getAttestationChallenge` succeeds — `AttestationChallenges` rows appear, always **unconsumed**
   (`consumeChallenge` never ran for any attempt: it runs after the resolver's shape-check
   preamble, but the request was 403'd at the WAF before AppSync ever saw it).
2. The client's native App Attest step succeeds (no `ERR_APP_INTEGRITY_*` errors in the client log
   for the affected runs).
3. `recordDeviceAttestation` answers with a **bare HTTP 403, no GraphQL body** — the request never
   reaches AppSync's resolver.

## Diagnosis path — elimination

1. AppSync API-key auth is fine: the challenge passes from the same client with the same `x-api-key`.
2. IP-based WAF rules are excluded: `createPhoto` reaches the resolver from the same IP and
   User-Agent moments after the 403.
3. The WAF web ACL (`lib/resources/waf.ts`, attached to the AppSync API ARN) is the only 403 source
   in the path.
4. **curl A/B from the user's machine against the prod endpoint**, same IP and key, differing only
   in body size: a synthetic `recordDeviceAttestation` with a small body → **200** (GraphQL
   "unknown nonce" error, harmless); with a ~12 KB body → **403**.

The differentiator is body size → `AWSManagedRulesCommonRuleSet#SizeRestrictions_BODY` (hard
8192-byte cap; managed rule groups do not allow raising an individual rule's threshold).

## Root cause

The real request that gets blocked is `recordDeviceAttestation`: its `attestation` argument is the
base64-encoded App Attest proof (CBOR including Apple's attestation certificate chain), which
pushes the JSON envelope over 8 KB. This is the only legitimately large request body the app
sends, and the proof must travel verbatim (the wire contract base64-encodes every proof —
`decodeAttestationBytes` in `lambda-fns/controllers/attestation/_attestation.ts`).

## Fix (this change)

Design decision (user-made, 2026-12-14 — not reopened): exclude `SizeRestrictions_BODY` from the
CommonRuleSet statement in `lib/resources/waf.ts` rather than restructuring the wire contract or
removing the whole rule group. The rate-limit rule, the IP-reputation group, and the rest of the
CommonRuleSet (XSS/RFI/SQLi body inspection) stay active. The exclusion applies to every
`deployEnv()` — same code path, correct, since dev deploys carry the same attestation traffic.

**Risk note:** excluding body-SIZE inspection does not widen the injection surface (content rules
remain); DoS exposure stays bounded by AppSync's own request-size limits plus the per-IP
rate-limit rule. Two accuracy caveats: the excluded-rule name must match the AWS rule table
**exactly** (case-sensitive), and CFN deploy does **not** validate it — per AWS docs, invalid
override names against managed rule groups are silently ignored, so a typo would deploy as a no-op
exclusion; the post-deploy curl A/B below is the real guard. (`ExcludedRules` is also the legacy
Count-override form; AWS accepts it but recommends `RuleActionOverrides` with `Count` for new
config — the `excludedRules` shape here is the user's decided design and works.)

## Verification (post-deploy — performed by the user; deploys are manual, never by the agent)

1. Re-run the curl A/B against prod: BOTH bodies now answer 200 (the big one with a GraphQL
   "unknown, expired, or already-used attestation nonce" error body — harmless, the fake nonce
   consumes nothing).
2. Relaunch the app (TestFlight/distributed build preferred): the client log should show
   `Device attestation recorded for platform ios` instead of `Device attestation deferred to next
   launch: ...`; `DeviceAttestations` gains a row with `environment = production`; the queued
   photo then flows through the mutation gate.

## Known follow-on constraint (NOT part of this change)

Development-signed builds attest in Apple's DEVELOPMENT environment, and prod
`verifyAppleAttestation` rejects those unless `APP_ATTEST_ALLOW_DEVELOPMENT=true` (not set in any
CDK config — deliberate per the 2026-12-11 incident record). If the dev-build loop must work
against prod, that env var is a separate, user-owned decision — do not set it as part of this
change.