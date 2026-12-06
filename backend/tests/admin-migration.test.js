import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const migrationUrl = new URL(
  '../../database/migrations/002_active_cashier_window_assignments.sql',
  import.meta.url,
)
const flexibleMigrationUrl = new URL(
  '../../database/migrations/003_flexible_cashier_window_assignments.sql',
  import.meta.url,
)
const systemAdminMigrationUrl = new URL(
  '../../database/migrations/004_system_admin_audit_logs.sql',
  import.meta.url,
)
const ticketPushMigrationUrl = new URL(
  '../../database/migrations/005_ticket_push_notifications.sql',
  import.meta.url,
)
const queueHealthMigrationUrl = new URL(
  '../../database/migrations/007_queue_call_attempts_and_health.sql',
  import.meta.url,
)
const publicDisplaySessionMigrationUrl = new URL(
  '../../database/migrations/008_public_display_sessions.sql',
  import.meta.url,
)
const publicDisplayHeartbeatMigrationUrl = new URL(
  '../../database/migrations/009_public_display_heartbeats.sql',
  import.meta.url,
)

test('active cashier assignment migration guards conflicts and preserves historical rows', async () => {
  const migration = await readFile(migrationUrl, 'utf8')

  assert.match(migration, /DO \$migration\$[\s\S]*RAISE EXCEPTION/)
  assert.match(migration, /role = 'cashier'[\s\S]*is_active = true/)
  assert.match(migration, /GROUP BY assigned_window_id[\s\S]*HAVING COUNT\(\*\) > 1/)
  assert.match(migration, /DROP CONSTRAINT IF EXISTS staff_assigned_window_id_key/)
  assert.match(migration, /CREATE UNIQUE INDEX staff_one_active_cashier_per_window_idx/)
  assert.match(migration, /WHERE role = ''cashier'' AND is_active = true/)
  assert.doesNotMatch(migration, /^\s*(INSERT|UPDATE|DELETE)\s+/im)
  assert.doesNotMatch(migration, /\b(?:FOREIGN KEY|REFERENCES|queue_tickets|queue_history)\b/i)
})

test('flexible assignment migration permits unassigned cashiers and preserves active-window uniqueness', async () => {
  const migration = await readFile(flexibleMigrationUrl, 'utf8')

  assert.match(migration, /DROP CONSTRAINT IF EXISTS staff_window_role_check/)
  assert.match(migration, /role = ''cashier''\s+OR \(role = ''admin'' AND assigned_window_id IS NULL\)/)
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS staff_one_active_cashier_per_window_idx/)
  assert.match(migration, /WHERE role = ''cashier'' AND is_active = true/)
  assert.match(migration, /GROUP BY assigned_window_id[\s\S]*HAVING COUNT\(\*\) > 1/)
  assert.doesNotMatch(migration, /^\s*(INSERT|UPDATE|DELETE)\s+/im)
  assert.doesNotMatch(migration, /\b(?:REFERENCES|queue_tickets|queue_history)\b/i)
})

test('System Admin migration is additive and makes audit records append-only', async () => {
  const migration = await readFile(systemAdminMigrationUrl, 'utf8')

  assert.match(migration, /role IN \('cashier', 'admin', 'system_admin'\)/)
  assert.match(migration, /role IN \('admin', 'system_admin'\) AND assigned_window_id IS NULL/)
  assert.match(migration, /CREATE TABLE public\.audit_logs/)
  assert.match(migration, /actor_staff_id uuid/)
  assert.match(migration, /action varchar\(100\) NOT NULL/)
  assert.match(migration, /details jsonb NOT NULL/)
  assert.match(migration, /created_at timestamptz NOT NULL DEFAULT now\(\)/)
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/)
  assert.match(migration, /BEFORE UPDATE OR DELETE ON public\.audit_logs/)
  assert.match(migration, /RAISE EXCEPTION 'Audit log records are append-only'/)
  assert.doesNotMatch(migration, /^\s*(INSERT|UPDATE|DELETE)\s+/im)
  assert.doesNotMatch(migration, /\b(?:queue_tickets|queue_history)\b/i)
})

test('ticket push migration scopes registrations and deactivates them on terminal states', async () => {
  const migration = await readFile(ticketPushMigrationUrl, 'utf8')

  assert.match(migration, /CREATE TABLE public\.ticket_push_subscriptions/)
  assert.match(migration, /expo_push_token_ciphertext text NOT NULL/)
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/g)
  assert.match(migration, /UNIQUE \(notification_id, subscription_id\)/)
  assert.match(migration, /SECURITY DEFINER/)
  assert.match(migration, /NEW\.status IN \('completed', 'skipped', 'expired'\)/)
  assert.match(migration, /SET is_active = false/)
  assert.match(migration, /delivery_status IN \('pending', 'sending'\)/)
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.deactivate_ticket_push_subscriptions_on_terminal/)
  assert.match(migration, /DROP TRIGGER IF EXISTS queue_tickets_deactivate_push_subscriptions/)
  assert.doesNotMatch(
    migration.split('CREATE OR REPLACE FUNCTION')[0],
    /^\s*(INSERT|UPDATE|DELETE)\s+/im,
  )
})

test('queue call and health migration adds metadata without changing queue data', async () => {
  const migration = await readFile(queueHealthMigrationUrl, 'utf8')

  assert.match(migration, /ALTER TABLE public\.notifications\s+DROP CONSTRAINT IF EXISTS notifications_alert_type_check/)
  assert.match(migration, /'called_repeat'[\s\S]*'called_final'[\s\S]*'completed'[\s\S]*'skipped'/)
  assert.match(migration, /CREATE TABLE public\.system_health_heartbeats/)
  assert.match(migration, /CREATE TABLE public\.system_health_errors/)
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/g)
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.deactivate_ticket_push_subscriptions_on_terminal/)
  assert.doesNotMatch(migration, /ALTER TABLE public\.(?:queue_tickets|queue_history|daily_queue_counters|staff)/i)
  assert.doesNotMatch(migration, /\b(?:TRUNCATE|DELETE FROM)\s+public\.(?:queue_tickets|queue_history|daily_queue_counters|staff)/i)
  assert.doesNotMatch(
    migration.split('CREATE OR REPLACE FUNCTION')[0],
    /^\s*(INSERT|UPDATE|DELETE)\s+/im,
  )
})

test('legacy public display session migration remains additive and intact', async () => {
  const migration = await readFile(publicDisplaySessionMigrationUrl, 'utf8')

  assert.match(migration, /CREATE TABLE public\.public_display_sessions/)
  assert.match(migration, /pairing_code_hash char\(64\)/)
  assert.match(migration, /public_key jsonb NOT NULL/)
  assert.match(migration, /heartbeat_nonce_hash char\(64\)/)
  assert.match(migration, /status IN \('pending', 'active', 'revoked'\)/)
  assert.match(migration, /CREATE UNIQUE INDEX public_display_sessions_pending_pairing_code_idx/)
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/)
  assert.doesNotMatch(migration, /^\s*(INSERT|UPDATE|DELETE|TRUNCATE)\s+/im)
  assert.doesNotMatch(
    migration,
    /\b(?:queue_tickets|queue_history|daily_queue_counters|staff|notifications)\b/i,
  )
})

test('public display heartbeat migration adds storage without changing legacy sessions', async () => {
  const migration = await readFile(publicDisplayHeartbeatMigrationUrl, 'utf8')

  assert.match(migration, /CREATE TABLE public\.public_display_heartbeats/)
  assert.match(migration, /display_id uuid PRIMARY KEY/)
  assert.match(migration, /token_hash char\(64\) NOT NULL UNIQUE/)
  assert.match(migration, /last_seen_at timestamptz/)
  assert.match(migration, /ENABLE ROW LEVEL SECURITY/)
  assert.doesNotMatch(migration, /\b(?:DROP|DELETE|TRUNCATE)\b/i)
  assert.doesNotMatch(migration, /public_display_sessions/i)
})
