import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { createApp } from '../src/app.js'

const sessionSecret = 'display-http-test-session-secret-at-least-32-bytes'

class DisplayHeartbeatDatabase {
  constructor() {
    this.displays = new Map()
    this.calls = []
  }

  async query(sql, values = []) {
    this.calls.push({ sql, values })
    if (sql.includes('INSERT INTO public_display_heartbeats')) {
      this.displays.set(values[0], {
        tokenHash: values[1],
        lastSeenAt: null,
      })
      return { rows: [] }
    }
    if (sql.includes('UPDATE public_display_heartbeats')) {
      const display = this.displays.get(values[0])
      if (!display || display.tokenHash !== values[1]) return { rows: [] }
      display.lastSeenAt = new Date()
      return { rows: [{ last_seen_at: display.lastSeenAt }] }
    }
    if (sql.includes('INSERT INTO system_health_errors')) return { rows: [] }
    throw new Error(`Unexpected display-heartbeat query: ${sql}`)
  }
}

async function startServer(database) {
  const server = createServer(createApp({ database, sessionSecret }))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    }),
  }
}

async function requestJson(origin, path, { method = 'GET', body } = {}) {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json() }
}

test('public displays register independently and send validated heartbeats', async (t) => {
  const database = new DisplayHeartbeatDatabase()
  const server = await startServer(database)
  t.after(() => server.close())

  const registerDisplay = () => requestJson(
    server.origin,
    '/api/v1/public/display-heartbeats',
    { method: 'POST' },
  )
  const first = await registerDisplay()
  const second = await registerDisplay()

  assert.equal(first.status, 201)
  assert.equal(second.status, 201)
  assert.notEqual(first.body.displayId, second.body.displayId)
  assert.match(first.body.token, /^[A-Za-z0-9_-]{43}$/)

  const heartbeat = await requestJson(
    server.origin,
    `/api/v1/public/display-heartbeats/${first.body.displayId}/heartbeat`,
    { method: 'POST', body: { token: first.body.token } },
  )
  assert.equal(heartbeat.status, 200)
  assert.equal(typeof heartbeat.body.lastHeartbeatAt, 'string')
  assert.ok(database.displays.get(first.body.displayId).lastSeenAt)

  const arbitraryStatus = await requestJson(
    server.origin,
    `/api/v1/public/display-heartbeats/${first.body.displayId}/heartbeat`,
    { method: 'POST', body: { token: first.body.token, status: 'connected' } },
  )
  assert.equal(arbitraryStatus.status, 400)
})

test('display credentials cannot impersonate another display or access admin actions', async (t) => {
  const database = new DisplayHeartbeatDatabase()
  const server = await startServer(database)
  t.after(() => server.close())

  const registration = await requestJson(
    server.origin,
    '/api/v1/public/display-heartbeats',
    { method: 'POST' },
  )
  const otherDisplayId = randomUUID()
  const forgedHeartbeat = await requestJson(
    server.origin,
    `/api/v1/public/display-heartbeats/${otherDisplayId}/heartbeat`,
    { method: 'POST', body: { token: registration.body.token } },
  )
  assert.equal(forgedHeartbeat.status, 401)

  const adminAction = await requestJson(
    server.origin,
    '/api/v1/admin/system-health',
  )
  assert.equal(adminAction.status, 401)

  const oldPairingEndpoint = await requestJson(
    server.origin,
    '/api/v1/public/display-sessions',
    { method: 'POST', body: {} },
  )
  assert.equal(oldPairingEndpoint.status, 404)
})
