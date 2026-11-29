import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'

const execFileAsync = promisify(execFile)
const envUrl = new URL('../src/config/env.js', import.meta.url).href
const configScript = `
  import { config } from ${JSON.stringify(envUrl)};
  console.log(JSON.stringify({
    clientOrigins: config.clientOrigins,
    trustProxyHops: config.trustProxyHops,
    isProduction: config.isProduction,
  }));
`

function productionEnvironment(overrides = {}) {
  return {
    ...process.env,
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://queue:password@db.example.com:5432/queuemate',
    SESSION_SECRET: 'test-production-session-secret-at-least-32-characters',
    TRUST_PROXY_HOPS: '1',
    CLIENT_ORIGINS: 'https://queue.example.com',
    ...overrides,
  }
}

test('production config accepts exact HTTPS origins and a numeric trusted proxy hop count', async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    '--input-type=module',
    '-e',
    configScript,
  ], {
    env: productionEnvironment({
      CLIENT_ORIGINS: 'https://queue.example.com,https://admin.example.com',
    }),
  })

  assert.deepEqual(JSON.parse(stdout.trim()), {
    clientOrigins: ['https://queue.example.com', 'https://admin.example.com'],
    trustProxyHops: 1,
    isProduction: true,
  })
})

test('production config rejects missing origins, secrets, proxy hops, and non-HTTPS origins', async () => {
  for (const overrides of [
    { CLIENT_ORIGINS: '' },
    { DATABASE_URL: '' },
    { SESSION_SECRET: '' },
    { TRUST_PROXY_HOPS: '0' },
    { TRUST_PROXY_HOPS: 'true' },
    { CLIENT_ORIGINS: 'http://queue.example.com' },
    { CLIENT_ORIGINS: 'https://queue.example.com/' },
    { CLIENT_ORIGINS: 'https://queue.example.com/path' },
    { CLIENT_ORIGINS: '*' },
  ]) {
    await assert.rejects(
      execFileAsync(process.execPath, [
        '--input-type=module',
        '-e',
        configScript,
      ], { env: productionEnvironment(overrides) }),
      /Invalid backend environment configuration/,
    )
  }
})
