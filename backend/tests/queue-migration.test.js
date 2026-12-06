import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const migrationUrl = new URL(
  '../../database/migrations/010_date_scoped_serving_tickets.sql',
  import.meta.url,
)

test('serving-ticket index is scoped by business date without changing ticket rows', async () => {
  const migration = await readFile(migrationUrl, 'utf8')

  assert.match(migration, /DROP INDEX IF EXISTS public\.one_serving_ticket_per_window/)
  assert.match(
    migration,
    /CREATE UNIQUE INDEX public\.one_serving_ticket_per_window_business_date\s+ON public\.queue_tickets \(window_id, business_date\)\s+WHERE status = 'serving'/,
  )
  assert.doesNotMatch(migration, /\b(?:DELETE|TRUNCATE|UPDATE)\s+(?:FROM\s+)?public\.queue_tickets\b/i)
})
