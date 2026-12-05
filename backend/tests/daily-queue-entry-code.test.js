import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
  generateDailyQueueEntryCode,
  getCurrentDailyQueueEntryCode,
  getOrCreateDailyQueueEntryCode,
} from '../src/services/daily-queue-entry-code.js'

class CodeRegistryDatabase {
  constructor(codes = new Map()) {
    this.codes = codes
    this.calls = []
  }

  async query(sql, values = []) {
    this.calls.push({ sql, values })
    if (sql.includes("AT TIME ZONE 'Asia/Manila'")) {
      return {
        rows: [{
          business_date: '2026-12-05',
          expires_at: '2026-12-05T16:00:00.000Z',
        }],
      }
    }

    if (sql.includes('INSERT INTO daily_queue_entry_codes')) {
      const [businessDate, code] = values
      if (this.codes.has(businessDate) || [...this.codes.values()].includes(code)) {
        return { rows: [] }
      }
      this.codes.set(businessDate, code)
      return { rows: [{ code }] }
    }

    if (sql.includes('FROM daily_queue_entry_codes')) {
      const code = this.codes.get(values[0])
      return { rows: code ? [{ code }] : [] }
    }

    throw new Error(`Unexpected database query: ${sql}`)
  }
}

test('daily code generation produces six uppercase alphanumeric characters', () => {
  assert.match(generateDailyQueueEntryCode(), /^[A-Z0-9]{6}$/)
})

test('the current code uses the database Manila date and is stable across reads', async () => {
  const database = new CodeRegistryDatabase()
  const [first, second] = await Promise.all([
    getCurrentDailyQueueEntryCode(database),
    getCurrentDailyQueueEntryCode(database),
  ])

  assert.equal(first.code, second.code)
  assert.equal(first.businessDate, '2026-12-05')
  assert.equal(first.expiresAt, '2026-12-05T16:00:00.000Z')
  assert.match(first.code, /^[A-Z0-9]{6}$/)
})

test('a code collision on another date is retried without changing the existing row', async () => {
  const database = new CodeRegistryDatabase(new Map([
    ['2026-12-04', 'AAAAAA'],
  ]))
  const candidates = ['AAAAAA', 'BBBBBB']

  const code = await getOrCreateDailyQueueEntryCode(
    database,
    '2026-12-05',
    () => candidates.shift(),
  )

  assert.equal(code, 'BBBBBB')
  assert.equal(database.codes.get('2026-12-04'), 'AAAAAA')
  assert.equal(database.codes.get('2026-12-05'), 'BBBBBB')
})

test('daily code migration adds only a constrained registry table', async () => {
  const migration = await readFile(
    new URL('../../database/migrations/006_daily_queue_entry_codes.sql', import.meta.url),
    'utf8',
  )

  assert.match(migration, /PRIMARY KEY \(business_date\)/)
  assert.match(migration, /UNIQUE \(code\)/)
  assert.match(migration, /CHECK \(code ~ '\^\[A-Z0-9\]\{6\}\$'\)/)
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/)
  assert.doesNotMatch(migration, /^\s*(INSERT|UPDATE|DELETE)\s+/im)
  assert.doesNotMatch(migration, /\b(?:queue_tickets|queue_history|daily_queue_counters|staff)\b/i)
})
