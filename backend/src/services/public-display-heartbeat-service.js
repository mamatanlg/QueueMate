import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { HttpError } from '../middleware/http-error.js'

function hash(token) {
  return createHash('sha256').update(token).digest('hex')
}

export async function createDisplayHeartbeatCredential({ database }) {
  const displayId = randomUUID()
  const token = randomBytes(32).toString('base64url')

  await database.query(
    `INSERT INTO public_display_heartbeats (display_id, token_hash)
     VALUES ($1, $2)`,
    [displayId, hash(token)],
  )

  return { displayId, token }
}

export async function recordDisplayHeartbeat({ database, displayId, token }) {
  const result = await database.query(
    `UPDATE public_display_heartbeats
     SET last_seen_at = NOW()
     WHERE display_id = $1 AND token_hash = $2
     RETURNING last_seen_at`,
    [displayId, hash(token)],
  )

  if (!result.rows[0]) {
    throw new HttpError(401, 'Invalid public display heartbeat credential')
  }

  return { lastHeartbeatAt: result.rows[0].last_seen_at }
}
