import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { generateKeyPairSync, sign } from 'node:crypto'
import test from 'node:test'
import { createApp } from '../src/app.js'
import { authorizeDisplayPairingCode } from '../src/services/public-display-session-service.js'

const sessionSecret = 'display-http-test-session-secret-at-least-32-bytes'

class DisplaySessionDatabase {
  constructor() {
    this.session = null
  }

  async query(sql, values = []) {
    if (sql.includes('INSERT INTO public_display_sessions')) {
      this.session = {
        id: values[0],
        status: 'pending',
        pairingCodeHash: values[1],
        publicKey: JSON.parse(values[2]),
        nonceHash: null,
        lastSeenAt: null,
      }
      return { rows: [{ pairing_expires_at: new Date(Date.now() + 600_000) }] }
    }
    if (sql.includes('SELECT CASE')) {
      return this.session?.id === values[0]
        ? { rows: [{ status: this.session.status }] }
        : { rows: [] }
    }
    if (sql.includes("SET status = 'active'")) {
      if (this.session?.pairingCodeHash !== values[0]) return { rows: [] }
      this.session.status = 'active'
      this.session.pairingCodeHash = null
      return { rows: [{ id: this.session.id }] }
    }
    if (sql.includes('SET heartbeat_nonce_hash = $2')) {
      if (this.session?.id !== values[0] || this.session.status !== 'active') {
        return { rows: [] }
      }
      this.session.nonceHash = values[1]
      return { rows: [{ id: this.session.id }] }
    }
    if (sql.includes('SELECT public_key, heartbeat_nonce_hash')) {
      if (this.session?.id !== values[0] || this.session.status !== 'active') {
        return { rows: [] }
      }
      return {
        rows: [{
          public_key: this.session.publicKey,
          heartbeat_nonce_hash: this.session.nonceHash,
          nonce_is_valid: Boolean(this.session.nonceHash),
        }],
      }
    }
    if (sql.includes('SET last_seen_at = NOW()')) {
      if (
        this.session?.id !== values[0]
        || this.session.status !== 'active'
        || this.session.nonceHash !== values[1]
      ) return { rows: [] }
      this.session.nonceHash = null
      this.session.lastSeenAt = new Date()
      return { rows: [{ last_seen_at: this.session.lastSeenAt }] }
    }
    throw new Error(`Unexpected display-session query: ${sql}`)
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

async function requestJson(origin, path, body) {
  const response = await fetch(new URL(path, origin), {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: await response.json() }
}

function makeKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  })
  const exported = publicKey.export({ format: 'jwk' })
  return {
    privateKey,
    publicKey: {
      kty: exported.kty,
      crv: exported.crv,
      x: exported.x,
      y: exported.y,
    },
  }
}

test('public display pairs without login and records a valid signed heartbeat', async (t) => {
  const database = new DisplaySessionDatabase()
  const server = await startServer(database)
  t.after(() => server.close())
  const keys = makeKeys()
  const pairingResponse = await requestJson(
    server.origin,
    '/api/v1/public/display-sessions',
    { publicKey: keys.publicKey },
  )

  assert.equal(pairingResponse.status, 201)
  assert.equal(pairingResponse.body.pairingCode.length, 8)
  await authorizeDisplayPairingCode({
    database,
    pairingCode: pairingResponse.body.pairingCode,
  })

  const challengeResponse = await requestJson(
    server.origin,
    `/api/v1/public/display-sessions/${pairingResponse.body.sessionId}/heartbeat-challenge`,
    {},
  )
  assert.equal(challengeResponse.status, 200)
  const message = Buffer.from(
    `${pairingResponse.body.sessionId}.${challengeResponse.body.nonce}`,
  )
  const signature = sign(
    'sha256',
    message,
    { key: keys.privateKey, dsaEncoding: 'ieee-p1363' },
  ).toString('base64url')
  const heartbeat = await requestJson(
    server.origin,
    `/api/v1/public/display-sessions/${pairingResponse.body.sessionId}/heartbeat`,
    { nonce: challengeResponse.body.nonce, signature },
  )

  assert.equal(heartbeat.status, 200)
  assert.equal(database.session.lastSeenAt instanceof Date, true)
})

test('public display heartbeat endpoints reject unpaired or invalid proofs', async (t) => {
  const database = new DisplaySessionDatabase()
  const server = await startServer(database)
  t.after(() => server.close())
  const keys = makeKeys()
  const pairingResponse = await requestJson(
    server.origin,
    '/api/v1/public/display-sessions',
    { publicKey: keys.publicKey },
  )
  const challengeResponse = await requestJson(
    server.origin,
    `/api/v1/public/display-sessions/${pairingResponse.body.sessionId}/heartbeat-challenge`,
    {},
  )
  assert.equal(challengeResponse.status, 404)

  const unauthorizedHeartbeat = await requestJson(
    server.origin,
    `/api/v1/public/display-sessions/${pairingResponse.body.sessionId}/heartbeat`,
    { nonce: 'A'.repeat(43), signature: 'A'.repeat(86) },
  )
  assert.equal(unauthorizedHeartbeat.status, 401)
  assert.equal(database.session.lastSeenAt, null)
})
