import assert from 'node:assert/strict'
import test from 'node:test'
import { getApiOrigin, normalizeApiBaseUrl } from './api-url.js'

test('normalizes the API base and derives the backend origin for sockets', () => {
  const apiBaseUrl = normalizeApiBaseUrl('https://api.example.com/api/v1/')
  assert.equal(apiBaseUrl, 'https://api.example.com/api/v1')
  assert.equal(getApiOrigin(apiBaseUrl, 'https://queue.example.com'), 'https://api.example.com')
})

test('allows same-origin routing and requires HTTPS for production API origins', () => {
  assert.equal(normalizeApiBaseUrl('', { production: true }), '/api/v1')
  assert.equal(
    normalizeApiBaseUrl('https://api.example.com/api/v1', { production: true }),
    'https://api.example.com/api/v1',
  )
  assert.throws(
    () => normalizeApiBaseUrl('http://api.example.com/api/v1', { production: true }),
    /must use HTTPS/,
  )
})

test('rejects API URLs that could route requests or sockets to an unexpected service', () => {
  for (const value of [
    'https://api.example.com/v1',
    'https://api.example.com/path/api/v1',
    'https://user:password@api.example.com/api/v1',
    'https://api.example.com/api/v1?token=secret',
  ]) {
    assert.throws(() => normalizeApiBaseUrl(value), /ending in \/api\/v1|backend origin/)
  }
})
