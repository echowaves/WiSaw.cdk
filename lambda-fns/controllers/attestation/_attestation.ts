import { createHash } from 'crypto'

import psql from '../../psql'

import { _hash } from '../secrets/_hash'

// Challenges are single-use and short-lived: the app fetches one at launch and redeems it
// in the same session via recordDeviceAttestation. 10 minutes covers a slow cold start
// without leaving a wide replay window open.
export const ATTESTATION_CHALLENGE_TTL_MS = 10 * 60 * 1000

// A device only ever needs one live challenge at a time (fetch, attest, record
// in one launch). The cap is a abuse bound on issuance, not a functional limit:
// an orphaned row (app killed between fetch and record) expires after the TTL
// and the cap query below ignores it.
export const ATTESTATION_MAX_LIVE_CHALLENGES = 3

// Self-healing bound on table growth and planted-row surface: keep at most the N most recent
// rows per (uuid, platform), trimmed at record time. A uuid-knower can exhaust the slots with
// junk rows only until the honest device's next record trims them back — bounded, self-healing.
export const ATTESTATION_MAX_ROWS_PER_UUID_PLATFORM = 3

// A join grant vouches a deviceUUID for a uuid at registerSecret time: 24 h bounds the
// window in which the joining device's silent null-credential launch attestation can use
// it. Used once (deleted at the first successful recordDeviceAttestation), then expired
// rows simply linger until a natural sweep — no TTL job (deferred).
export const DEVICE_JOIN_GRANT_TTL_MS = 24 * 60 * 60 * 1000

// base64url of a 32-byte random nonce — the exact shape getAttestationChallenge mints.
export const ATTESTATION_NONCE_RE = /^[A-Za-z0-9_-]{43}$/

// The App Attest key id is DCAppAttestService's base64 of the SHA-256 digest of
// the public key — standard alphabet WITH '=' padding, and node-app-attest compares
// it by strict equality against digest('base64'). Base64url spellings (unpadded,
// '-'/'_') are accepted too and normalized by normalizeAppAttestKeyId before the
// library sees them. Cap charset and length so a caller cannot park arbitrary
// strings in DeviceAttestations.keyId — the follow-up assertion-binding epic
// trusts that column.
export const ATTESTATION_KEY_ID_RE = /^[A-Za-z0-9+/_=-]{1,128}$/

// Attestation proofs are CBOR (App Attest) or JWT (Play Integrity), a few KB at most.
// Anything beyond this cap is not a real proof — bound the buffer before doing more with it.
export const ATTESTATION_MAX_BYTES = 32 * 1024

interface StoredIdentityRow {
  nickName: string
  secret: string
}

function credentialsMatch (row: StoredIdentityRow, nickName: unknown, secret: unknown): boolean {
  if (typeof nickName !== 'string' || typeof secret !== 'string' || secret === '') return false
  // register stores nickName lower-cased and the secret as a SHA-256 hex hash.
  return row.nickName === nickName.toLowerCase() && row.secret === _hash(secret)
}

// The vouch written by registerSecret when a device joins an existing identity: while a
// live grant exists for (uuid, deviceUUIDHash), gate case 2 lets this device attest with
// null credentials. Consulted only after credentialsMatch fails, so the credential
// short-circuit (and the oracle surface) is unchanged.
async function hasLiveJoinGrant (uuid: string, deviceUUIDHash: string): Promise<boolean> {
  const grant = await psql.query(
    'SELECT 1 FROM "DeviceJoinGrants" WHERE "uuid" = $1 AND "deviceUUIDHash" = $2 AND "expiresAt" > $3 LIMIT 1',
    [uuid, deviceUUIDHash, Date.now()]
  )
  return grant.rows.length > 0
}

// The four-case joining gate, shared by getAttestationChallenge (before minting) and
// recordDeviceAttestation (after consuming): state can change between the two calls, so it
// runs at both. A record-time reject keeps the nonce consumed (proof-rejection semantics).
export async function assertAttestationJoiningAllowed (
  uuid: string,
  deviceUUIDHash: string,
  nickName: unknown,
  secret: unknown
): Promise<void> {
  // Normalize uuid casing at entry (D1) so the gate is case-insensitive even if a
  // caller forgets to lowercase before calling.
  uuid = uuid.toLowerCase()

  // Case 1: the presenting device already has a row under this uuid — re-attesting.
  // Open question: this match is by (deviceUUIDHash, uuid) only — if a device
  // rotates its uuid away and back to the original, its old row still matches here
  // with stale attributes. Left as-is for now; revisit when the rotate-back case
  // is actually a concern.
  const own = await psql.query(
    `SELECT 1 FROM "DeviceAttestations" WHERE "deviceUUIDHash" = $1 AND "uuid" = $2 LIMIT 1`,
    [deviceUUIDHash, uuid]
  )
  if (own.rows.length > 0) return

  // Case 2: the identity is registered — joining it requires the registered credentials.
  const registered = await psql.query(
    `SELECT "nickName", "secret" FROM "Secrets" WHERE LOWER("uuid") = $1 LIMIT 1`,
    [uuid]
  )
  if (registered.rows.length > 0) {
    if (credentialsMatch(registered.rows[0], nickName, secret)) return
    // Join-grant path: a device that joined this identity at registerSecret time carries
    // a live single-use grant that vouches for it until its first successful record.
    // Without one, the existing credential error stands unchanged.
    if (await hasLiveJoinGrant(uuid, deviceUUIDHash)) return
    throw new Error('try different combination of nickName/secret')
  }

  // Case 4: attested but unregistered — anonymous identities are device-bound and cannot
  // be joined (there is no registered secret to prove membership).
  const anyRow = await psql.query(
    `SELECT 1 FROM "DeviceAttestations" WHERE "uuid" = $1 LIMIT 1`,
    [uuid]
  )
  if (anyRow.rows.length > 0) {
    throw new Error('This identity cannot be joined from another device')
  }

  // Case 3: nothing anywhere for this uuid — a fresh anonymous identity, allowed.
}

// Put a keyId into the exact shape node-app-attest compares it against: standard
// base64 with padding (a 32-byte digest('base64') is 44 chars ending in '=').
// Devices and stacks that hand back the base64url spelling (unpadded, '-'/'_')
// are converted; an already-standard keyId is returned unchanged (44 % 4 === 0).
export function normalizeAppAttestKeyId (keyId: string): string {
  const standard = keyId.replace(/-/g, '+').replace(/_/g, '/')
  const pad = standard.length % 4
  return pad === 0 ? standard : standard + '='.repeat(4 - pad)
}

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
