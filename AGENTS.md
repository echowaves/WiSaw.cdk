<!-- bmad:context -->
<!-- Verified 2026-12-05 against f0a2bdd. Managed by bmad-project-context; edits inside this block are replaced on refresh. Keep anything you want preserved outside the markers. -->

## WiSaw.cdk

AWS CDK infrastructure for WiSaw: AppSync GraphQL over Postgres/Sequelize, Lambda resolvers/controllers, CloudFront with Lambda@Edge SEO injection. The API schema is `graphql/schema.graphql` here; mobile clients consume it. There is no CI in this repo — nothing checks your change before merge.

## Policy

- Use BMad skills as the sole structured workflow for product and engineering work; do not invoke other workflow systems.
- Never run an AWS-mutating command (`cdk deploy`, `cdk destroy`, S3 writes, migrations against a live DB) — give the user the exact command and use the output they paste back. Never touch prod or prod credentials.
- `.env` must never be committed; secrets must never be hardcoded — use CDK context/environment config.
- Never hand-edit `graphql/schema.graphql` without following the GraphQL operation checklist below.

## Where things are

- New GraphQL query/mutation: read `.github/instructions/graphql-operations.instructions.md` first — four files must change together, and a missing resolver entry fails silently.
- Writing a Sequelize migration: read `.github/instructions/db-migrations.instructions.md` first.
- SEO edge injector (meta tags, canonicals, crawler-visible body): `lambda-fns/lambdas/injectMetaTagsLambdaFunction/`; wired in `lib/resources/lambdas.ts` and `lib/resources/cloud-front.ts`.
- Photo caption/label text reaches the edge only as an S3 sidecar: writer `lambda-fns/utilities/seoSidecar.ts` (`<id>.json` at the bucket root), reader `injectMetaTagsLambdaFunction/sidecar.js` + `seoText.js` — change both sides in one commit, or photo pages silently lose text.
- `deletePhoto` must stay soft-delete only (`active = false`). Storage deletion lives in `processDeletedImage` (thumb-delete trigger) so a runaway client cannot wipe the corpus and a bad delete is undone by flipping the flag back.
- Device attestation spans both repos (branch `feat/device-bound-capture`): the app (`../WiSaw/src/utils/deviceAttestation.js`) attests at launch. The per-device `deviceUUID` — a uuidv4 minted once on first app open, stored in SecureStore under `wisaw_device_uuid_v4` (a one-shot migration carries over a UUID-format value from the pre-rename `wisaw_device_id_string` key and discards anything else), never changes on that device — is the only identifier bound to the native proof; the server validates its UUID format with `assertValidUuid` and stores its SHA-256 hash (`deviceUUIDHash`) as the unique key of `DeviceAttestations` (uuid/platform are attributes updated on re-attestation). Joining an existing identity with a new deviceUUID requires that uuid's registered nick+secret, or a live join grant: `registerSecret`'s optional `deviceUUID` writes a 24 h single-use `DeviceJoinGrants` row on the join branch, gate case 2 honours it when credentials are absent or mismatched (credential match still short-circuits first), and `recordDeviceAttestation` deletes the pair's grants after a successful upsert. Fresh anonymous devices need no credentials. Revocation is per-device — `registerSecret` with a different uuid and the app's secret-reset flow call `revokeDeviceAttestation(uuid, platform, deviceUUID)` (best-effort client-side), which deletes only the presenting device's row; rotating the secret (`updateSecret`) keeps the same uuid and does not touch attestations. The server-side `resetSecret(uuid, deviceUUID, platform): Boolean!` mutation gates the app's reset: it returns true only when a live `DeviceAttestations` row exists for that (uuid, deviceUUIDHash) and mutates nothing — the client then abandons the identity locally and revokes its own row. `recordDeviceAttestation` returns `Boolean!` and the app treats anything but `true` as a reject — keep the schema's Boolean contract honest. Paired records: `_bmad-output/plan-attestation-reset-on-secret-change.md` here and the same-named plan under `../WiSaw/_bmad-output/initiative-feed-targeting-from-lists/`.

## Running and verifying

- Run one test file while iterating: `npx mocha --exit --require @babel/register tests/<name>.js` — `npm test` runs the whole suite under nyc.
- Any `cdk` command needs a local `.env.test` (or `.env.prod`): `lib/utilities/config.ts` requires it at import and both are gitignored — copy from `.env.sample`.
- The full suite has 6 known failures: 5 `getSeasonBoundaries` timezone cases, plus `edge-detail-truthfulness › names production…` which fails only because `bucket.gen.js` is tracked despite `.gitignore` — a real defect tracked in #18, so expect it but don't fix it in passing.

## Conventions that differ from defaults

- Dependencies are pinned to exact versions (no `^`/`~`) in `package.json`.
- Maximum cyclomatic complexity 8 — extract helpers and use early returns; `npm run lint` (ts-standard) does not check it.

## Known pitfalls

- Lambda@Edge functions (injectMetaTags, redirect) are only created when `DEPLOY_ENV=prod` (`lib/resources/lambdas.ts`) — changes to them never deploy from the test stack; verify with `tests/inject-meta-tags.js`.
- HTML rewrites in the edge injector must match deployed template bytes exactly — a silent canonical mismatch once deindexed ~22k pages. Keep byte-exact regression cases in `tests/inject-meta-tags.js` and `tests/seo-crawler-contract.js`.
- Lambda@Edge functions accept **no** environment variables: synth fails with `LambdaEdgeEnvironmentVariablesNotAllowed`, and the suggested `removeInEdge` only deletes the variable at the edge — where it is needed. That is why the `environment` blocks in `lib/resources/lambdas.ts` are commented out for every edge function. A value that must reach an edge function goes into its code asset instead (`lib/utilities/edgeMediaBucket.ts` writes `bucket.gen.js`, gitignored); pinned by `tests/edge-bucket-config.js`.
- The WAF web ACL (`lib/resources/waf.ts`) excludes `SizeRestrictions_BODY` from `AWSManagedRulesCommonRuleSet` — `recordDeviceAttestation`'s base64 proof is the app's only >8 KB request body and the rule's hard 8192-byte cap answered it with a bare HTTP 403 before AppSync (incident 2026-12-14, `_bmad-output/incident-2026-12-14-waf-blocks-record-attestation.md`). Do not remove the exclusion; content inspection (XSS/RFI/SQLi) stays active and request-size/DoS bounds come from AppSync itself plus the per-IP rate-limit rule.

<!-- /bmad:context -->
