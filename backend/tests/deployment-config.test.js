import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createApp } from '../src/app.js'
import { config } from '../src/config/env.js'
import { createSocketServer } from '../src/sockets/create-socket-server.js'

test('Express trusts only the numeric proxy hop count from configuration', () => {
  const app = createApp({
    database: null,
    sessionSecret: 'deployment-test-session-secret-32-characters',
  })

  assert.equal(app.get('trust proxy'), config.trustProxyHops)
  assert.equal(typeof app.get('trust proxy'), 'number')
})

test('Socket.IO accepts only configured browser origins and origin-less native clients', async () => {
  const io = createSocketServer(createServer())
  const allowRequest = io.engine.opts.allowRequest
  const checkOrigin = (origin) => new Promise((resolve) => {
    allowRequest(
      { headers: origin ? { origin } : {} },
      (error, allowed) => resolve({ error, allowed }),
    )
  })

  try {
    const [allowed, rejected, native] = await Promise.all([
      checkOrigin(config.clientOrigins[0]),
      checkOrigin('https://untrusted.example'),
      checkOrigin(undefined),
    ])

    assert.deepEqual(allowed, { error: null, allowed: true })
    assert.deepEqual(rejected, { error: null, allowed: false })
    assert.deepEqual(native, { error: null, allowed: true })
  } finally {
    io.engine.close()
  }
})
