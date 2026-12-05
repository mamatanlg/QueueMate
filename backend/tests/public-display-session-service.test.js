import assert from 'node:assert/strict'
import {
  generateKeyPairSync,
  sign,
} from 'node:crypto'
import test from 'node:test'
import { HttpError } from '../src/middleware/http-error.js'
import {
  authorizeDisplayPairingCode,
  createDisplayHeartbeatChallenge,
  createDisplayPairingChallenge,
  getDisplayPairingStatus,
  recordDisplayHeartbeat,
} from '../src/services/public-display-session-service.js'

function createTestDatabase() {
  const state = { calls: [], session: null }
  return {
    state,
    async query(sql, values = []) {
      state.calls.push({ sql, values })
      if (sql.includes('INSERT INTO public_display_sessions')) {
        state.session = {
          id: values[0],
          status: 'pending',
          pairingCodeHash: values[1],
          publicKey: JSON.parse(values[2]),
          nonceHash: null,
          lastSeenAt: null,
        }
        return { rows: [{ pairing_expires_at: '2026-12-05T04:20:00.000Z' }] }
      }
      if (sql.includes("SET status = 'active'")) {
        if (
          state.session?.status !== 'pending'
          || state.session.pairingCodeHash !== values[0]
        ) return { rows: [] }
        state.session.status = 'active'
        state.session.pairingCodeHash = null
        return { rows: [{ id: state.session.id }] }
      }
      if (sql.includes('SET heartbeat_nonce_hash = $2')) {
        if (state.session?.id !== values[0] || state.session.status !== 'active') {
          return { rows: [] }
        }
        state.session.nonceHash = values[1]
        return { rows: [{ id: state.session.id }] }
      }
      if (sql.includes('SELECT public_key, heartbeat_nonce_hash')) {
        if (state.session?.id !== values[0] || state.session.status !== 'active') {
          return { rows: [] }
        }
        return {
          rows: [{
            public_key: state.session.publicKey,
            heartbeat_nonce_hash: state.session.nonceHash,
            nonce_is_valid: Boolean(state.session.nonceHash),
          }],
        }
      }
      if (sql.includes('SET last_seen_at = NOW()')) {
        if (
          state.session?.id !== values[0]
          || state.session.status !== 'active'
          || state.session.nonceHash !== values[1]
        ) return { rows: [] }
        state.session.nonceHash = null
        state.session.lastSeenAt = '2026-12-05T03:10:00.000Z'
        return { rows: [{ last_seen_at: state.session.lastSeenAt }] }
      }
      if (sql.includes('SELECT CASE')) {
        return state.session?.id === values[0]
          ? { rows: [{ status: state.session.status }] }
          : { rows: [] }
      }
      throw new Error(`Unexpected display-session query: ${sql}`)
    },
  }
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

test('only an admin-paired display can record a single-use signed heartbeat', async () => {
  const database = createTestDatabase()
  const keys = makeKeys()
  const pairing = await createDisplayPairingChallenge({
    database,
    publicKey: keys.publicKey,
  })

  assert.match(pairing.pairingCode, /^[A-HJ-NP-Z2-9]{8}$/)
  assert.notEqual(database.state.session.pairingCodeHash, pairing.pairingCode)
  assert.deepEqual(await getDisplayPairingStatus({
    database,
    sessionId: pairing.sessionId,
  }), { status: 'pending' })

  await authorizeDisplayPairingCode({
    database,
    pairingCode: pairing.pairingCode,
  })
  const challenge = await createDisplayHeartbeatChallenge({
    database,
    sessionId: pairing.sessionId,
  })
  const message = Buffer.from(`${pairing.sessionId}.${challenge.nonce}`)
  const signature = sign(
    'sha256',
    message,
    { key: keys.privateKey, dsaEncoding: 'ieee-p1363' },
  ).toString('base64url')

  const heartbeat = await recordDisplayHeartbeat({
    database,
    sessionId: pairing.sessionId,
    nonce: challenge.nonce,
    signature,
  })
  assert.equal(heartbeat.lastHeartbeatAt, '2026-12-05T03:10:00.000Z')
  assert.equal(database.state.session.lastSeenAt, heartbeat.lastHeartbeatAt)
  await assert.rejects(
    recordDisplayHeartbeat({
      database,
      sessionId: pairing.sessionId,
      nonce: challenge.nonce,
      signature,
    }),
    (error) => error instanceof HttpError && error.status === 401,
  )
})

test('unpaired sessions and forged signatures cannot record heartbeats', async () => {
  const database = createTestDatabase()
  const keys = makeKeys()
  const pairing = await createDisplayPairingChallenge({
    database,
    publicKey: keys.publicKey,
  })

  await assert.rejects(
    createDisplayHeartbeatChallenge({ database, sessionId: pairing.sessionId }),
    (error) => error instanceof HttpError && error.status === 404,
  )
  await authorizeDisplayPairingCode({
    database,
    pairingCode: pairing.pairingCode,
  })
  const challenge = await createDisplayHeartbeatChallenge({
    database,
    sessionId: pairing.sessionId,
  })
  const otherKeys = makeKeys()
  const forgedSignature = sign(
    'sha256',
    Buffer.from(`${pairing.sessionId}.${challenge.nonce}`),
    { key: otherKeys.privateKey, dsaEncoding: 'ieee-p1363' },
  ).toString('base64url')

  await assert.rejects(
    recordDisplayHeartbeat({
      database,
      sessionId: pairing.sessionId,
      nonce: challenge.nonce,
      signature: forgedSignature,
    }),
    (error) => error instanceof HttpError && error.status === 401,
  )
  assert.equal(database.state.session.lastSeenAt, null)
})
