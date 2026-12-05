// Device-bound photo capture (Option A) — the server half of the app's
// ../WiSaw/src/utils/deviceCredential.js. The two halves have to agree byte for byte: the app
// signs a canonical capture record with a per-device secret at capture time, and this module
// rebuilds those exact bytes and verifies the HMAC against the secret that device registered.
//
// The client-claimed `uuid` is NOT identity — it stays the idempotency key. The registered secret
// is the only trust anchor, which is why a missing secret rejects rather than skips verification.

import { createHmac, timingSafeEqual } from 'crypto'

/** The app mints 32 random bytes in SecureStore; any other length is not our secret format. */
export const DEVICE_SECRET_BYTES = 32

/** HMAC-SHA256 output length — a shorter/longer value is not an hmac we can compare. */
const SHA256_BYTES = 32

/**
 * Ceiling on a forensic hash: through SHA-512. Not cosmetic — the accepted-capture log line echoes
 * this caller-supplied value, so an unbounded one turns one request into an arbitrarily large write.
 */
const MAX_HASH_BYTES = 64

/** Base64 with the padding the app emits; strict, because Buffer.from silently drops bad characters. */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Nonces are opaque client strings (the app uses a uuidv4); this only bounds length and charset. */
const NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/

/** Epoch ms ceiling of 2100-01-01T00:00:00Z — anything past it is a malformed timestamp. */
const MAX_EPOCH_MS = 4102444800000

export interface CaptureRecord {
  photoId: string
  nonce: string
  capturedAt: number
  photoHash: string
  type: string
}

/**
 * The exact bytes the app signed: fixed key order, no whitespace, `capturedAt` as a JSON number.
 * Keyed off an object literal — never off caller key order — so the signed bytes are reproducible.
 */
export function canonicalCaptureBytes (record: CaptureRecord): string {
  const { photoId, nonce, capturedAt, photoHash, type } = record
  return JSON.stringify({ photoId, nonce, capturedAt, photoHash, type })
}

/** Media type the app folded into the signed record; `video` is falsy for stills. */
export function captureMediaType (video: unknown): string {
  return video === true ? 'video' : 'image'
}

/** Padded base64 text length that encodes exactly `bytes` bytes. */
const base64LenFor = (bytes: number): number => Math.ceil(bytes / 3) * 4

/** Strict base64 → bytes. Lenient decoders silently drop bad characters, so re-encode to confirm. */
function decodeBase64OrNull (value: string, maxBytes: number = Number.POSITIVE_INFINITY): Buffer | null {
  // Length first: the regex and the decode below both cost proportionally to the input, and every
  // caller here passes a value that came off the wire.
  if (value.length > base64LenFor(maxBytes)) return null
  if (!BASE64_RE.test(value)) return null
  const decoded = Buffer.from(value, 'base64')
  if (decoded.toString('base64') !== value) return null
  return decoded
}

/** True when the text is exactly the base64 form the app produces. */
export function isBase64 (value: unknown): boolean {
  if (typeof value !== 'string') return false
  return decodeBase64OrNull(value) !== null
}

/** The registered device secret as HMAC key bytes, or null when it is not our secret format. */
export function decodeDeviceSecret (secretB64: unknown): Buffer | null {
  if (typeof secretB64 !== 'string') return null
  const decoded = decodeBase64OrNull(secretB64, DEVICE_SECRET_BYTES)
  if (decoded === null || decoded.length !== DEVICE_SECRET_BYTES) return null
  return decoded
}

/**
 * Constant-time comparison of the supplied hmac against HMAC-SHA256(canonical bytes). Node's
 * createHmac is RFC 2104 compliant — it hashes keys longer than the 64-byte block first and
 * zero-pads shorter ones, exactly as the app's hand-rolled construction does.
 */
export function verifyCaptureHmac (params: {
  secret: Buffer
  canonical: string
  hmacB64: unknown
}): boolean {
  const supplied = typeof params.hmacB64 === 'string' ? decodeBase64OrNull(params.hmacB64, SHA256_BYTES) : null
  if (supplied === null || supplied.length !== SHA256_BYTES) return false
  const computed = createHmac('sha256', params.secret).update(params.canonical, 'utf8').digest()
  return timingSafeEqual(computed, supplied)
}

/**
 * Validates the capture args off the wire and folds in the media type. Returns null on anything
 * malformed — a missing field, a nonce that is not plausibly a nonce, a fractional or out-of-range
 * `capturedAt` (the app sends integer epoch ms), or a photo hash that is not a real digest. The
 * caller turns null into a rejection; nothing is written before it passes.
 */
export function buildCaptureRecord (input: {
  photoId: string
  nonce: unknown
  capturedAt: unknown
  photoHash: unknown
  video: unknown
}): CaptureRecord | null {
  const { photoId, nonce, capturedAt, photoHash } = input
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) return null
  if (typeof capturedAt !== 'number' || !Number.isInteger(capturedAt)) return null
  if (capturedAt < 0 || capturedAt > MAX_EPOCH_MS) return null
  const hash = typeof photoHash === 'string' ? decodeBase64OrNull(photoHash, MAX_HASH_BYTES) : null
  // The app hashes the file with SHA-256 today; a longer digest stays acceptable because the server
  // has no bytes to re-hash, so the hash is forensic metadata inside the signed record — but it stops
  // at SHA-512, because this value is echoed into the accept log line and must not be caller-sized.
  if (hash === null || hash.length < SHA256_BYTES || hash.length > MAX_HASH_BYTES) return null
  return { photoId, nonce, capturedAt, photoHash: photoHash as string, type: captureMediaType(input.video) }
}
