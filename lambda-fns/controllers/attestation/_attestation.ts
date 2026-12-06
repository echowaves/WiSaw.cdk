import { createHash } from 'crypto'

import psql from '../../psql'

// Challenges are single-use and short-lived: the app fetches one at launch and redeems it
// in the same session via recordDeviceAttestation. 10 minutes covers a slow cold start
// without leaving a wide replay window open.
export const ATTESTATION_CHALLENGE_TTL_MS = 10 * 60 * 1000

// base64url of a 32-byte random nonce — the exact shape getAttestationChallenge mints.
export const ATTESTATION_NONCE_RE = /^[A-Za-z0-9_-]{43}$/

// The App Attest key id is an opaque identifier the module hands back and the app
// persists. Cap charset and length so a caller cannot park arbitrary strings in
// DeviceAttestations.keyId — the follow-up assertion-binding epic trusts that column.
export const ATTESTATION_KEY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

// Attestation proofs are CBOR (App Attest) or JWT (Play Integrity), a few KB at most.
// Anything beyond this cap is not a real proof — bound the buffer before doing more with it.
export const ATTESTATION_MAX_BYTES = 32 * 1024

export function normalizePlatform (platform: string): 'ios' | 'android' {
  if (platform === 'ios' || platform === 'android') return platform
  throw new Error(`Unsupported attestation platform: "${platform}"`)
}

export function decodeAttestationBytes (attestation: string): Buffer {
  if (typeof attestation !== 'string' || attestation.length === 0) {
    throw new Error('Missing attestation')
  }
  if (attestation.length > Math.ceil((ATTESTATION_MAX_BYTES / 3) * 4) + 4) {
    throw new Error('Attestation has an unusable size')
  }
  // Accept both base64 and base64url spellings, without padding.
  const normalized = attestation.replace(/-/g, '+').replace(/_/g, '/')
  const bytes = Buffer.from(normalized, 'base64')
  if (bytes.length === 0 || bytes.length > ATTESTATION_MAX_BYTES) {
    throw new Error('Attestation has an unusable size')
  }
  return bytes
}

// The Play Integrity requestHash contract, shared with the app
// (WiSaw/src/utils/deviceAttestation.js): base64 of the SHA-256 digest of the
// challenge string. The decoded token echoes the request hash, so the server can
// prove the token was minted for the challenge it issued.
export function derivePlayRequestHash (challenge: string): string {
  return createHash('sha256').update(challenge, 'utf8').digest('base64')
}

// Base64 and base64url differ only in two characters and padding; normalize
// before comparing so either spelling verifies.
export function base64Equals (a: string, b: string): boolean {
  const normalize = (value: string): string =>
    value.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')
  return normalize(String(a ?? '')) === normalize(String(b ?? ''))
}

// Opportunistic cleanup: drop challenges past their TTL so the table cannot grow
// without bound. Runs inside getAttestationChallenge on a best-effort basis — a
// purge failure must never break attestation itself.
export async function pruneExpiredAttestationChallenges (): Promise<void> {
  try {
    await psql.query('DELETE FROM "AttestationChallenges" WHERE "expiresAt" < $1', [
      Date.now()
    ])
  } catch (error) {
    console.error('Attestation challenge purge failed', error)
  }
}
