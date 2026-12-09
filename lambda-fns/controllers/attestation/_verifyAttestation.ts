import { createSign } from 'crypto'

import { ATTESTATION_CHALLENGE_TTL_MS, base64Equals, normalizeAppAttestKeyId } from './_attestation'

// Infrastructure failure (provider down, misconfigured env, network error) as
// opposed to proof rejection: the record controller refunds the device's
// single-use nonce on these, so a Google/Apple blip cannot burn it. Proof
// rejections (bad signature, wrong verdict, stale token) stay plain Errors.
export class AttestationInfraError extends Error {}

// Apple's App Attest protocol verifier. Kept in its own module so the record
// controller stays small and tests can stub the two platform verifications.
export async function verifyAppleAttestation (
  attestation: Buffer,
  challenge: string,
  keyId: string
): Promise<{ environment: string, publicKey: string }> {
  // node-app-attest is ESM-only; Node 24's require(ESM) supports requiring it from
  // this CJS bundle. Note: cdk's esbuild inlines it into the single-file bundle, so
  // it ships with every cold start — the lazy require only defers executing the
  // module body, not parsing it.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { verifyAttestation } = require('node-app-attest')
  const teamId = process.env.APP_ATTEST_TEAM_ID ?? ''
  const bundleId = process.env.APP_ATTEST_BUNDLE_ID ?? ''
  if (teamId === '' || bundleId === '') {
    throw new AttestationInfraError('App Attest verification is not configured')
  }

  const result = verifyAttestation({
    attestation,
    challenge,
    // node-app-attest compares the keyId by strict equality against the padded
    // standard base64 of the public-key hash — normalize either wire spelling.
    keyId: normalizeAppAttestKeyId(keyId),
    bundleIdentifier: bundleId,
    teamIdentifier: teamId,
    // Sandbox attestations come from development-signed builds only; prod
    // deployments leave this off (Apple ignores the environment entitlement for
    // distributed builds regardless).
    allowDevelopmentEnvironment: process.env.APP_ATTEST_ALLOW_DEVELOPMENT === 'true'
  })

  return { environment: result.environment, publicKey: result.publicKey }
}

const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GOOGLE_INTEGRITY_SCOPE = 'https://www.googleapis.com/auth/playintegrity'
// Freshness against the challenge's issuance time is not tracked, and a stale
// token cannot help an attacker anyway, since it must echo the request hash of
// the current single-use nonce — this is defense in depth only.
// Future-dated tokens: device clocks drift, allow a small window forward.
const PLAY_TOKEN_MAX_FUTURE_MS = 2 * 60 * 1000
// Past-dated tokens: the challenge that bound this token lives at most
// ATTESTATION_CHALLENGE_TTL_MS (10 min), so anything older cannot be a
// response to a live challenge — clamp to the TTL.
const PLAY_TOKEN_MAX_PAST_MS = ATTESTATION_CHALLENGE_TTL_MS

function base64url (input: Buffer | string): string {
  return Buffer.from(input).toString('base64url')
}

// Hand-rolled RS256 service-account JWT — the same self-signed assertion Google's
// OAuth2 token endpoint accepts. Avoids pulling a JWT library in for one call site.
async function mintGoogleAccessToken (serviceAccount: any): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = base64url(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: GOOGLE_INTEGRITY_SCOPE,
      aud: GOOGLE_OAUTH_TOKEN_URL,
      exp: now + 3600,
      iat: now
    })
  )
  const signer = createSign('RSA-SHA256')
  signer.update(`${header}.${claims}`)
  const signature = signer.sign(serviceAccount.private_key).toString('base64url')

  let response: Response
  try {
    response = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${header}.${claims}.${signature}`
      })
    })
  } catch {
    throw new AttestationInfraError('Google OAuth token request failed')
  }
  let json: any
  try {
    json = await response.json()
  } catch {
    // A non-JSON error body (HTML 502/503 page, empty body) is an infrastructure
    // failure, not a proof rejection — the record controller refunds the nonce.
    throw new AttestationInfraError('Google OAuth token response was not JSON')
  }
  if (!response.ok || typeof json.access_token !== 'string' || json.access_token === '') {
    throw new AttestationInfraError('Google OAuth token request failed')
  }
  return json.access_token
}

export async function verifyPlayIntegrityToken (
  token: string,
  expectedRequestHash: string
): Promise<{ appRecognitionVerdict: string, deviceRecognitionVerdict: string[] }> {
  const serviceAccountJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON ?? ''
  const packageName = process.env.PLAY_INTEGRITY_PACKAGE_NAME ?? ''
  if (serviceAccountJson === '' || packageName === '') {
    throw new AttestationInfraError('Play Integrity verification is not configured')
  }
  let serviceAccount: any
  try {
    serviceAccount = JSON.parse(serviceAccountJson)
  } catch {
    throw new AttestationInfraError('Play Integrity service account JSON is unparseable')
  }

  const accessToken = await mintGoogleAccessToken(serviceAccount)
  let response: Response
  try {
    response = await fetch(
      `https://playintegrity.googleapis.com/v1/${encodeURIComponent(packageName)}:decodeIntegrityToken`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({ integrityToken: token })
      }
    )
  } catch {
    throw new AttestationInfraError('Play Integrity decode request failed')
  }
  if (!response.ok) {
    throw new AttestationInfraError('Play Integrity decode failed')
  }

  let json: any
  try {
    json = await response.json()
  } catch {
    // A non-JSON error body (HTML 502/503 page, empty body) is an infrastructure
    // failure, not a proof rejection — the record controller refunds the nonce.
    throw new AttestationInfraError('Play Integrity decode response was not JSON')
  }
  const payload = json.tokenPayloadExternal ?? {}
  return assertPlayPayload(payload, expectedRequestHash, packageName)
}

export function assertPlayPayload (
  payload: any,
  expectedRequestHash: string,
  packageName: string
): { appRecognitionVerdict: string, deviceRecognitionVerdict: string[] } {
  const requestDetails = payload.requestDetails ?? {}
  const appRecognitionVerdict = payload.appIntegrity?.appRecognitionVerdict ?? ''
  const deviceRecognitionVerdict: string[] =
    payload.deviceIntegrity?.deviceRecognitionVerdict ?? []

  if (requestDetails.requestPackageName !== packageName) {
    throw new Error('Play Integrity token was not minted for this app')
  }
  // Binding check: the token must have been minted for the challenge we issued.
  // Google echoes the request hash back (as `requestHash`, and in some responses
  // as `nonce`); either spelling of the same base64 verifies.
  const echoOk =
    base64Equals(requestDetails.requestHash ?? '', expectedRequestHash) ||
    base64Equals(requestDetails.nonce ?? '', expectedRequestHash)
  if (!echoOk) {
    throw new Error('Play Integrity token does not match the challenge')
  }
  const timestampMs = Number(requestDetails.timestampMillis)
  const skew = Date.now() - timestampMs
  if (!Number.isFinite(timestampMs) || skew > PLAY_TOKEN_MAX_PAST_MS || skew < -PLAY_TOKEN_MAX_FUTURE_MS) {
    throw new Error('Play Integrity token is outside the freshness window')
  }
  if (
    appRecognitionVerdict !== 'PLAY_RECOGNIZED' &&
    appRecognitionVerdict !== 'RECOGNIZED'
  ) {
    throw new Error('Play Integrity app recognition verdict failed')
  }
  const genuineDevice =
    deviceRecognitionVerdict.includes('MEETS_DEVICE_INTEGRITY') ||
    deviceRecognitionVerdict.includes('MEETS_STRONG_INTEGRITY')
  if (!genuineDevice) {
    throw new Error('Play Integrity device verdict failed')
  }

  return { appRecognitionVerdict, deviceRecognitionVerdict }
}
