import { randomInt } from 'node:crypto'

const codeLength = 6
const codeCharacters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const maxGenerationAttempts = 32

export function generateDailyQueueEntryCode() {
  return Array.from(
    { length: codeLength },
    () => codeCharacters[randomInt(codeCharacters.length)],
  ).join('')
}

export async function getManilaBusinessDay(database) {
  const result = await database.query(`
    SELECT to_char(
             (NOW() AT TIME ZONE 'Asia/Manila')::date,
             'YYYY-MM-DD'
           ) AS business_date,
           (((NOW() AT TIME ZONE 'Asia/Manila')::date + 1)::timestamp
             AT TIME ZONE 'Asia/Manila') AS expires_at
  `)
  const row = result.rows[0]
  if (!row) throw new Error('Unable to determine the Manila business date')
  if (typeof row.business_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(row.business_date)) {
    throw new Error('The Manila business date was not returned as ISO date text')
  }

  return {
    businessDate: row.business_date,
    expiresAt: row.expires_at,
  }
}

export async function getOrCreateDailyQueueEntryCode(
  database,
  businessDate,
  generateCode = generateDailyQueueEntryCode,
) {
  for (let attempt = 0; attempt < maxGenerationAttempts; attempt += 1) {
    const code = generateCode()
    const inserted = await database.query(
      `INSERT INTO daily_queue_entry_codes (business_date, code)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING
       RETURNING code`,
      [businessDate, code],
    )
    if (inserted.rows[0]) return inserted.rows[0].code

    const existing = await database.query(
      `SELECT code
       FROM daily_queue_entry_codes
       WHERE business_date = $1`,
      [businessDate],
    )
    if (existing.rows[0]) return existing.rows[0].code
  }

  throw new Error('Unable to allocate a unique daily queue-entry code')
}

export async function getCurrentDailyQueueEntryCode(database) {
  const { businessDate, expiresAt } = await getManilaBusinessDay(database)
  const code = await getOrCreateDailyQueueEntryCode(database, businessDate)
  return { code, businessDate, expiresAt }
}

export async function validateDailyQueueEntryCode(database, code) {
  const { businessDate, expiresAt } = await getManilaBusinessDay(database)
  const result = await database.query(
    `SELECT code
     FROM daily_queue_entry_codes
     WHERE business_date = $1`,
    [businessDate],
  )
  return {
    valid: result.rows[0]?.code === code,
    businessDate,
    expiresAt,
  }
}
