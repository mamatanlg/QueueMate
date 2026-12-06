import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { HttpError } from '../src/middleware/http-error.js'
import {
  createDisplayHeartbeatCredential,
  recordDisplayHeartbeat,
} from '../src/services/public-display-heartbeat-service.js'

function createTestDatabase() {
  const displays = new Map()
  const calls = []

  return {
    displays,
    calls,
    async query(sql, values = []) {
      calls.push({ sql, values })
      if (sql.includes('INSERT INTO public_display_heartbeats')) {
        displays.set(values[0], { tokenHash: values[1], lastSeenAt: null })
        return { rows: [] }
      }
      if (sql.includes('UPDATE public_display_heartbeats')) {
        const display = displays.get(values[0])
        if (!display || display.tokenHash !== values[1]) return { rows: [] }
        display.lastSeenAt = new Date('2026-12-06T08:00:00.000Z')
        return { rows: [{ last_seen_at: display.lastSeenAt }] }
      }
      throw new Error(`Unexpected display-heartbeat query: ${sql}`)
    },
  }
}

test('displays receive independent credentials and server-timestamped heartbeats', async () => {
  const database = createTestDatabase()
  const first = await createDisplayHeartbeatCredential({ database })
  const second = await createDisplayHeartbeatCredential({ database })

  assert.notEqual(first.displayId, second.displayId)
  assert.notEqual(first.token, second.token)
  assert.match(first.token, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(database.displays.get(first.displayId).tokenHash.length, 64)
  assert.notEqual(database.displays.get(first.displayId).tokenHash, first.token)

  const heartbeat = await recordDisplayHeartbeat({
    database,
    displayId: first.displayId,
    token: first.token,
  })

  assert.equal(heartbeat.lastHeartbeatAt.toISOString(), '2026-12-06T08:00:00.000Z')
  assert.equal(database.displays.get(first.displayId).lastSeenAt, heartbeat.lastHeartbeatAt)
  assert.match(database.calls[2].sql, /SET last_seen_at = NOW\(\)/)
  assert.deepEqual(database.calls[2].values, [
    first.displayId,
    createHash('sha256').update(first.token).digest('hex'),
  ])
})

test('a display credential cannot update another display heartbeat', async () => {
  const database = createTestDatabase()
  const first = await createDisplayHeartbeatCredential({ database })
  const second = await createDisplayHeartbeatCredential({ database })

  await assert.rejects(
    recordDisplayHeartbeat({
      database,
      displayId: second.displayId,
      token: first.token,
    }),
    (error) => error instanceof HttpError && error.status === 401,
  )

  assert.equal(database.displays.get(second.displayId).lastSeenAt, null)
})
