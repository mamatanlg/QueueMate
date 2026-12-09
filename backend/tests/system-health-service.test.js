import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getSystemHealth,
  recordSystemHealthError,
  recordHealthHeartbeat,
} from '../src/services/system-health-service.js'

function healthDatabase({
  connected = 1,
  dailyCodeAvailable = true,
  heartbeats = [],
  displayHeartbeats = { active_display_count: 0, last_seen_at: null },
  push = {},
  errors = [],
} = {}) {
  const calls = []
  return {
    calls,
    async query(sql, values = []) {
      calls.push({ sql, values })
      if (sql.includes('SELECT 1 AS connected')) {
        return { rows: [{ connected }] }
      }
      if (sql.includes('WITH business_day AS')) {
        return {
          rows: [{
            business_date: '2026-11-13',
            expires_at: '2026-11-13T16:00:00.000Z',
            daily_code_available: dailyCodeAvailable,
            pending_ticket_count: 4,
            serving_ticket_count: 1,
            windows: [{ windowNumber: 1, status: 'available', serving: true }],
          }],
        }
      }
      if (sql.includes('FROM system_health_heartbeats')) return { rows: heartbeats }
      if (sql.includes('FROM public_display_heartbeats')) {
        return { rows: [displayHeartbeats] }
      }
      if (sql.includes('INSERT INTO system_health_heartbeats')) return { rows: [] }
      if (sql.includes('INSERT INTO system_health_errors')) return { rows: [] }
      if (sql.includes('FROM notification_push_deliveries')) {
        return {
          rows: [{
            pending_notification_count: 0,
            pending_delivery_count: 0,
            accepted_awaiting_receipt_count: 0,
            delivered_last_24_hours: 0,
            failed_last_24_hours: 0,
            last_delivered_at: null,
            ...push,
          }],
        }
      }
      if (sql.includes('FROM system_health_errors')) return { rows: errors }
      throw new Error(`Unexpected health query: ${sql}`)
    },
  }
}

test('health reports an idle push worker as healthy when it is recently alive', async () => {
  const now = Date.parse('2026-11-13T01:00:00.000Z')
  const database = healthDatabase({
    heartbeats: [
      { component: 'push_worker', last_seen_at: new Date(now - 1000).toISOString() },
    ],
    displayHeartbeats: {
      active_display_count: 2,
      last_seen_at: new Date(now - 1000).toISOString(),
    },
  })

  const health = await getSystemHealth({ database, now })

  assert.equal(health.overallStatus, 'healthy')
  assert.equal(health.backend.status, 'online')
  assert.equal(health.database.status, 'connected')
  assert.equal(health.publicDisplay.status, 'connected')
  assert.equal(health.publicDisplay.activeDisplayCount, 2)
  assert.equal(health.pushNotifications.status, 'idle')
  assert.equal(health.dailyQueueEntry.status, 'available')
  assert.equal(health.queueProcessing.pendingTicketCount, 4)
  assert.deepEqual(health.cashierWindows, [
    { windowNumber: 1, status: 'available', serving: true },
  ])
  assert.equal(health.pushNotifications.pendingNotificationCount, 0)
  assert.equal(health.pushNotifications.pendingDeliveryCount, 0)
  assert.equal(health.pushNotifications.acceptedAwaitingReceiptCount, 0)
})

test('health reports queued and sending push work as pending', async () => {
  const now = Date.parse('2026-11-13T01:00:00.000Z')
  const database = healthDatabase({
    heartbeats: [
      { component: 'push_worker', last_seen_at: new Date(now - 1000).toISOString() },
    ],
    push: {
      pending_notification_count: 2,
      pending_delivery_count: 1,
    },
  })

  const health = await getSystemHealth({ database, now })

  assert.equal(health.pushNotifications.status, 'pending')
  assert.equal(health.pushNotifications.pendingNotificationCount, 2)
  assert.equal(health.pushNotifications.pendingDeliveryCount, 1)
  assert.equal(health.pushNotifications.acceptedAwaitingReceiptCount, 0)
})

test('health reports Expo-accepted deliveries awaiting receipts as processing', async () => {
  const now = Date.parse('2026-11-13T01:00:00.000Z')
  const database = healthDatabase({
    heartbeats: [
      { component: 'push_worker', last_seen_at: new Date(now - 1000).toISOString() },
    ],
    push: {
      accepted_awaiting_receipt_count: 1,
    },
  })

  const health = await getSystemHealth({ database, now })

  assert.equal(health.pushNotifications.status, 'processing')
  assert.equal(health.pushNotifications.acceptedAwaitingReceiptCount, 1)
  assert.equal(health.pushNotifications.deliveredLast24Hours, 0)
  assert.equal(health.pushNotifications.lastDeliveredAt, null)
})

test('health reports receipt-confirmed deliveries as operational', async () => {
  const now = Date.parse('2026-11-13T01:00:00.000Z')
  const database = healthDatabase({
    heartbeats: [
      { component: 'push_worker', last_seen_at: new Date(now - 1000).toISOString() },
    ],
    push: {
      delivered_last_24_hours: 1,
      last_delivered_at: new Date(now - 1000).toISOString(),
    },
  })

  const health = await getSystemHealth({ database, now })

  assert.equal(health.pushNotifications.status, 'operational')
  assert.equal(health.pushNotifications.deliveredLast24Hours, 1)
  assert.equal(health.pushNotifications.acceptedAwaitingReceiptCount, 0)
})

test('health reports failed receipts as degraded separately from accepted deliveries', async () => {
  const now = Date.parse('2026-11-13T01:00:00.000Z')
  const database = healthDatabase({
    heartbeats: [
      { component: 'push_worker', last_seen_at: new Date(now - 1000).toISOString() },
    ],
    push: {
      accepted_awaiting_receipt_count: 2,
      failed_last_24_hours: 1,
    },
  })

  const health = await getSystemHealth({ database, now })

  assert.equal(health.pushNotifications.status, 'degraded')
  assert.equal(health.pushNotifications.acceptedAwaitingReceiptCount, 2)
  assert.equal(health.pushNotifications.failedLast24Hours, 1)
})

test('health treats stale and future heartbeats as unavailable', async () => {
  const now = Date.parse('2026-11-13T01:00:00.000Z')
  const database = healthDatabase({
    heartbeats: [{ component: 'push_worker', last_seen_at: new Date(now - 91_000).toISOString() }],
    displayHeartbeats: {
      active_display_count: 0,
      last_seen_at: new Date(now - 91_000).toISOString(),
    },
  })

  const health = await getSystemHealth({ database, now })

  assert.equal(health.overallStatus, 'degraded')
  assert.equal(health.publicDisplay.status, 'disconnected')
  assert.equal(health.pushNotifications.status, 'unavailable')
})

test('health marks a display offline when no recent heartbeat is recorded', async () => {
  const now = Date.parse('2026-11-13T01:00:00.000Z')

  const offlineHealth = await getSystemHealth({
    database: healthDatabase(),
    now,
  })
  assert.equal(offlineHealth.publicDisplay.status, 'disconnected')
  assert.equal(offlineHealth.publicDisplay.activeDisplayCount, 0)

  const staleHealth = await getSystemHealth({
    database: healthDatabase({
      displayHeartbeats: {
        active_display_count: 0,
        last_seen_at: new Date(now - 91_000).toISOString(),
      },
    }),
    now,
  })
  assert.equal(staleHealth.publicDisplay.status, 'disconnected')
  assert.equal(staleHealth.publicDisplay.activeDisplayCount, 0)
  assert.equal(staleHealth.overallStatus, 'degraded')
})

test('database and daily code availability determine overall health', async () => {
  const now = Date.parse('2026-11-13T01:00:00.000Z')

  const databaseUnavailable = await getSystemHealth({
    database: healthDatabase({ connected: 0 }),
    now,
  })
  assert.equal(databaseUnavailable.database.status, 'unavailable')
  assert.equal(databaseUnavailable.queueProcessing.status, 'unavailable')
  assert.equal(databaseUnavailable.overallStatus, 'unavailable')

  const dailyCodeUnavailable = await getSystemHealth({
    database: healthDatabase({ dailyCodeAvailable: false }),
    now,
  })
  assert.equal(dailyCodeUnavailable.dailyQueueEntry.status, 'unavailable')
  assert.equal(dailyCodeUnavailable.overallStatus, 'unavailable')
})

test('health exposes only bounded error codes and statuses', async () => {
  const database = healthDatabase({
    errors: [{
      component: 'api',
      error_code: '23505',
      http_status: 500,
      occurred_at: '2026-11-13T00:59:00.000Z',
      message: 'must never be included',
    }],
  })

  const health = await getSystemHealth({ database, now: Date.parse('2026-11-13T01:00:00.000Z') })

  assert.deepEqual(health.recentErrors, [{
    component: 'api',
    code: '23505',
    status: 500,
    occurredAt: '2026-11-13T00:59:00.000Z',
  }])
  assert.match(
    database.calls.find(({ sql }) => sql.includes('FROM system_health_errors')).sql,
    /INTERVAL '24 hours'/,
  )
})

test('health error recording stores only a validated code and HTTP status', async () => {
  const database = healthDatabase()

  await recordSystemHealthError(
    database,
    { code: '23505', message: 'private database detail' },
    500,
  )

  assert.deepEqual(database.calls[0].values, ['23505', 500])
  assert.doesNotMatch(JSON.stringify(database.calls), /private database detail/)
})

test('heartbeat writes are restricted to supported system components', async () => {
  const database = healthDatabase()

  await recordHealthHeartbeat(database, 'push_worker')
  assert.deepEqual(database.calls[0].values, ['push_worker'])
  await assert.rejects(recordHealthHeartbeat(database, 'database'), /Unsupported/)
  await assert.rejects(recordHealthHeartbeat(database, 'public_display'), /Unsupported/)
})
