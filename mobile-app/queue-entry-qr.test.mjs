import assert from 'node:assert/strict'
import test from 'node:test'
import { parseQueueEntryQr } from './queue-entry-qr.mjs'

test('accepts a six-character alphanumeric daily code', () => {
  assert.deepEqual(parseQueueEntryQr('Q7M2X9'), {
    flow: 'queue-entry',
    version: 1,
    code: 'Q7M2X9',
  })
})

test('normalizes lowercase daily codes and rejects malformed payloads', () => {
  assert.deepEqual(parseQueueEntryQr('q7m2x9'), {
    flow: 'queue-entry',
    version: 1,
    code: 'Q7M2X9',
  })

  for (const payload of [
    'Q7M2X',
    'Q7M2X99',
    'Q7M2-X',
    'Q7M2 X',
    ' queuemate://queue-entry/v1',
  ]) {
    assert.equal(parseQueueEntryQr(payload), null, payload)
  }
})

test('rejects unrelated URLs and non-string values', () => {
  for (const payload of [
    'https://example.com/mobile',
    null,
    42,
  ]) {
    assert.equal(parseQueueEntryQr(payload), null)
  }
})
