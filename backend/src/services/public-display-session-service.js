import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  verify,
} from 'node:crypto'
import { HttpError } from '../middleware/http-error.js'

const pairingAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const pairingCodeLength = 8
const pairingCodeLifetimeMinutes = 10
const heartbeatNonceLifetimeSeconds = 30

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

function generatePairingCode() {
  const bytes = randomBytes(pairingCodeLength)
  return [...bytes]
    .map((byte) => pairingAlphabet[byte & 31])
    .join('')
}

function getPublicKey(publicJwk) {
  try {
    const key = createPublicKey({ key: publicJwk, format: 'jwk' })
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw new Error('Unsupported display key')
    }
    return key
  } catch {
    throw new HttpError(400, 'Invalid display public key')
  }
}

export async function createDisplayPairingChallenge({ database, publicKey }) {
  getPublicKey(publicKey)

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const pairingCode = generatePairingCode()
    const sessionId = randomUUID()
    try {
      const result = await database.query(
        `INSERT INTO public_display_sessions
           (id, status, pairing_code_hash, public_key, pairing_expires_at)
         VALUES ($1, 'pending', $2, $3::jsonb,
                 NOW() + ($4::integer * INTERVAL '1 minute'))
         RETURNING pairing_expires_at`,
        [
          sessionId,
          hash(pairingCode),
          JSON.stringify(publicKey),
          pairingCodeLifetimeMinutes,
        ],
      )
      return {
        sessionId,
        pairingCode,
        expiresAt: result.rows[0].pairing_expires_at,
      }
    } catch (error) {
      if (error.code !== '23505' || attempt === 2) throw error
    }
  }

  throw new Error('Could not generate a unique display pairing code')
}

export async function getDisplayPairingStatus({ database, sessionId }) {
  const result = await database.query(
    `SELECT CASE
              WHEN status = 'pending' AND pairing_expires_at <= NOW()
                THEN 'expired'
              ELSE status
            END AS status
     FROM public_display_sessions
     WHERE id = $1`,
    [sessionId],
  )
  const session = result.rows[0]
  if (!session) throw new HttpError(404, 'Display pairing session not found')
  return { status: session.status }
}

export async function authorizeDisplayPairingCode({ database, pairingCode }) {
  const result = await database.query(
    `UPDATE public_display_sessions
     SET status = 'active',
         pairing_code_hash = NULL,
         pairing_expires_at = NULL,
         paired_at = NOW()
     WHERE pairing_code_hash = $1
       AND status = 'pending'
       AND pairing_expires_at > NOW()
     RETURNING id`,
    [hash(pairingCode)],
  )
  if (!result.rows[0]) {
    throw new HttpError(404, 'Display pairing code is invalid or expired')
  }
  return { paired: true }
}

export async function createDisplayHeartbeatChallenge({ database, sessionId }) {
  const nonce = randomBytes(32).toString('base64url')
  const result = await database.query(
    `UPDATE public_display_sessions
     SET heartbeat_nonce_hash = $2,
         heartbeat_nonce_expires_at =
           NOW() + ($3::integer * INTERVAL '1 second')
     WHERE id = $1 AND status = 'active' AND revoked_at IS NULL
     RETURNING id`,
    [sessionId, hash(nonce), heartbeatNonceLifetimeSeconds],
  )
  if (!result.rows[0]) {
    throw new HttpError(404, 'Display session is not authorized')
  }
  return { nonce }
}

function decodeSignature(signature) {
  const bytes = Buffer.from(signature, 'base64url')
  if (bytes.length !== 64 || bytes.toString('base64url') !== signature) {
    throw new HttpError(401, 'Invalid display heartbeat')
  }
  return bytes
}

export async function recordDisplayHeartbeat({
  database,
  sessionId,
  nonce,
  signature,
}) {
  const sessionResult = await database.query(
    `SELECT public_key, heartbeat_nonce_hash,
            heartbeat_nonce_expires_at > NOW() AS nonce_is_valid
     FROM public_display_sessions
     WHERE id = $1 AND status = 'active' AND revoked_at IS NULL`,
    [sessionId],
  )
  const session = sessionResult.rows[0]
  const nonceHash = hash(nonce)
  if (!session?.nonce_is_valid
    || !/^[0-9a-f]{64}$/.test(session.heartbeat_nonce_hash ?? '')
    || !timingSafeEqual(
      Buffer.from(session.heartbeat_nonce_hash, 'hex'),
      Buffer.from(nonceHash, 'hex'),
    )) {
    throw new HttpError(401, 'Invalid or expired display heartbeat')
  }

  const signedMessage = Buffer.from(`${sessionId}.${nonce}`)
  const signatureBytes = decodeSignature(signature)
  const publicKey = getPublicKey(session.public_key)
  if (!verify(
    'sha256',
    signedMessage,
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    signatureBytes,
  )) {
    throw new HttpError(401, 'Invalid display heartbeat')
  }

  const updated = await database.query(
    `UPDATE public_display_sessions
     SET last_seen_at = NOW(),
         heartbeat_nonce_hash = NULL,
         heartbeat_nonce_expires_at = NULL
     WHERE id = $1
       AND status = 'active'
       AND revoked_at IS NULL
       AND heartbeat_nonce_hash = $2
       AND heartbeat_nonce_expires_at > NOW()
     RETURNING last_seen_at`,
    [sessionId, nonceHash],
  )
  if (!updated.rows[0]) {
    throw new HttpError(401, 'Invalid or expired display heartbeat')
  }
  return { lastHeartbeatAt: updated.rows[0].last_seen_at }
}

export async function revokeDisplaySessions({ database }) {
  const result = await database.query(
    `UPDATE public_display_sessions
     SET status = 'revoked',
         pairing_code_hash = NULL,
         pairing_expires_at = NULL,
         heartbeat_nonce_hash = NULL,
         heartbeat_nonce_expires_at = NULL,
         revoked_at = NOW()
     WHERE status IN ('pending', 'active') AND revoked_at IS NULL
     RETURNING id`,
  )
  return { revokedSessionCount: result.rows.length }
}
