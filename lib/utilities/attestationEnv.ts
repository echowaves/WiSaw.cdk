import { deployEnv } from './config'

// The attestation verifiers read these at runtime (lambda-fns/controllers/
// attestation/_verifyAttestation.ts). When they are missing, every attestation
// fails with "not configured" — and the client swallows the failure silently by
// design, retrying at next launch. Nobody would ever notice. Warn at synth time
// so the operator-config mistake surfaces before deploy, not after a silent
// month of zero recorded attestations.
const ATTESTATION_ENV_KEYS = [
  'APP_ATTEST_TEAM_ID',
  'APP_ATTEST_BUNDLE_ID',
  'GOOGLE_SERVICE_ACCOUNT_JSON',
  'PLAY_INTEGRITY_PACKAGE_NAME'
]

export function attestationEnvWarnings (config: any): string[] {
  return ATTESTATION_ENV_KEYS
    .filter((key) => !config?.[key])
    .map((key) => `[attestation] ${key} is empty in the ${deployEnv()} config — device attestation will fail silently at runtime`)
}