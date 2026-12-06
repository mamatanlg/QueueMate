import assert from 'node:assert/strict'
import test from 'node:test'
import {
  formatManilaBusinessDate,
  formatManilaTime,
  formatManilaTimestamp,
} from './manila-date.js'

test('formats Manila business dates from date-only and PostgreSQL JSON timestamp values', () => {
  const expected = 'Sunday, December 6, 2026'
  assert.equal(formatManilaBusinessDate('2026-12-06'), expected)
  assert.equal(
    formatManilaBusinessDate('2026-12-05T16:00:00.000Z'),
    expected,
  )
  assert.equal(formatManilaTime('2026-12-05T16:05:00.000Z'), '12:05 AM')
})

test('invalid or absent dates and timestamps never render Invalid Date', () => {
  assert.equal(formatManilaBusinessDate(null), 'Business date unavailable')
  assert.equal(formatManilaBusinessDate('not-a-date'), 'Business date unavailable')
  assert.equal(formatManilaBusinessDate('2026-02-31'), 'Business date unavailable')
  assert.equal(formatManilaTime(null), '—')
  assert.equal(formatManilaTime(new Date(Number.NaN)), '—')
  assert.equal(formatManilaTimestamp(undefined), '—')
  assert.equal(formatManilaTimestamp('not-a-date'), '—')
})
