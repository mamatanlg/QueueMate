const heartbeatComponents = new Set(['push_worker'])

function isRecent(timestamp, now, maxAgeMs = 90 * 1000) {
  const parsed = timestamp ? Date.parse(timestamp) : Number.NaN
  const age = now - parsed
  return Number.isFinite(parsed) && age >= 0 && age <= maxAgeMs
}

function pushServiceStatus({
  heartbeat,
  pendingNotifications,
  pendingDeliveries,
  acceptedAwaitingReceipt,
  delivered,
  failed,
  now,
}) {
  if (!isRecent(heartbeat, now)) return 'unavailable'
  if (failed > 0) return 'degraded'
  if (pendingNotifications > 0 || pendingDeliveries > 0) return 'pending'
  if (acceptedAwaitingReceipt > 0) return 'processing'
  if (delivered === 0) return 'idle'
  return 'operational'
}

export async function recordHealthHeartbeat(database, component) {
  if (!heartbeatComponents.has(component)) {
    throw new Error('Unsupported system health heartbeat component')
  }
  await database.query(
    `INSERT INTO system_health_heartbeats (component, last_seen_at)
     VALUES ($1, NOW())
     ON CONFLICT (component)
     DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
    [component],
  )
}

export async function recordSystemHealthError(database, error, httpStatus) {
  if (!database || httpStatus < 500 || httpStatus > 599) return
  const errorCode = typeof error.code === 'string'
    && /^[A-Z0-9_]{1,100}$/.test(error.code)
    ? error.code
    : `HTTP_${httpStatus}`
  await database.query(
    `INSERT INTO system_health_errors (component, error_code, http_status)
     VALUES ('api', $1, $2)`,
    [errorCode, httpStatus],
  )
}

export async function getDatabaseRoleDiagnostic(database) {
  const result = await database.query(`
    WITH required_tables(migration, table_name) AS (
      VALUES
        ('005', 'queue_tickets'),
        ('005', 'notifications'),
        ('005', 'ticket_push_subscriptions'),
        ('005', 'notification_push_deliveries'),
        ('007', 'queue_tickets'),
        ('007', 'notifications'),
        ('007', 'ticket_push_subscriptions'),
        ('007', 'notification_push_deliveries'),
        ('007', 'system_health_heartbeats'),
        ('007', 'system_health_errors'),
        ('009', 'public_display_heartbeats')
    )
    SELECT current_user::text AS current_user,
           role.rolbypassrls,
           required_tables.migration,
           required_tables.table_name,
           relation.oid IS NOT NULL AS table_exists,
           table_owner.rolname AS owner,
           COALESCE(relation.relowner = role.oid, false)
             AS owned_by_current_user
    FROM pg_roles AS role
    CROSS JOIN required_tables
    LEFT JOIN pg_class AS relation
      ON relation.relnamespace = 'public'::regnamespace
     AND relation.relname = required_tables.table_name
     AND relation.relkind IN ('r', 'p')
    LEFT JOIN pg_roles AS table_owner
      ON table_owner.oid = relation.relowner
    WHERE role.rolname = current_user
    ORDER BY required_tables.migration, required_tables.table_name
  `)
  const firstRow = result.rows[0]

  if (!firstRow) {
    throw new Error('Database role diagnostic returned no role information')
  }

  return {
    currentUser: firstRow.current_user,
    rolbypassrls: firstRow.rolbypassrls,
    tables: result.rows.map((row) => ({
      migration: row.migration,
      table: row.table_name,
      exists: row.table_exists,
      owner: row.owner,
      ownedByCurrentUser: row.owned_by_current_user,
    })),
  }
}

export async function getSystemHealth({ database, now = Date.now() }) {
  const [
    databaseResult,
    operationsResult,
    heartbeatResult,
    displayHeartbeatResult,
    pushResult,
    errorResult,
  ] = (
    await Promise.all([
      database.query('SELECT 1 AS connected'),
      database.query(`
        WITH business_day AS (
          SELECT
            (NOW() AT TIME ZONE 'Asia/Manila')::date AS day,
            to_char(
              (NOW() AT TIME ZONE 'Asia/Manila')::date,
              'YYYY-MM-DD'
            ) AS business_date,
            (((NOW() AT TIME ZONE 'Asia/Manila')::date + 1)::timestamp
              AT TIME ZONE 'Asia/Manila') AS expires_at
        )
        SELECT
          business_day.business_date,
          business_day.expires_at,
          EXISTS (
            SELECT 1
            FROM daily_queue_entry_codes
            WHERE business_date = business_day.day
              AND NOW() < business_day.expires_at
          ) AS daily_code_available,
          (
            SELECT COUNT(*)::integer
            FROM queue_tickets
            WHERE business_date = business_day.day AND status = 'waiting'
          ) AS pending_ticket_count,
          (
            SELECT COUNT(*)::integer
            FROM queue_tickets
            WHERE business_date = business_day.day AND status = 'serving'
          ) AS serving_ticket_count,
          COALESCE((
            SELECT json_agg(json_build_object(
              'windowNumber', cw.window_number,
              'status', CASE
                WHEN NOT cw.is_active THEN 'unavailable'
                ELSE cw.availability_status
              END,
              'serving', ticket.id IS NOT NULL
            ) ORDER BY cw.window_number)
            FROM cashier_windows cw
            LEFT JOIN queue_tickets ticket
              ON ticket.window_id = cw.id
             AND ticket.status = 'serving'
             AND ticket.business_date = business_day.day
            WHERE cw.window_number BETWEEN 1 AND 4
          ), '[]'::json) AS windows
        FROM business_day
      `),
      database.query(
        `SELECT component, last_seen_at
         FROM system_health_heartbeats
         WHERE component = 'push_worker'`,
      ),
      database.query(
        `SELECT
           COUNT(*) FILTER (
             WHERE last_seen_at >= NOW() - INTERVAL '90 seconds'
               AND last_seen_at <= NOW()
           )::integer AS active_display_count,
           MAX(last_seen_at) FILTER (
             WHERE last_seen_at <= NOW()
           ) AS last_seen_at
         FROM public_display_heartbeats`,
      ),
      database.query(`
        SELECT
          (
            SELECT COUNT(*)::integer
            FROM notifications notification
            WHERE notification.delivery_status = 'pending'
              AND EXISTS (
                SELECT 1
                FROM ticket_push_subscriptions subscription
                WHERE subscription.ticket_id = notification.ticket_id
                  AND subscription.is_active = true
              )
          ) AS pending_notification_count,
          COUNT(*) FILTER (
            WHERE delivery_status IN ('pending', 'sending')
          )::integer AS pending_delivery_count,
          COUNT(*) FILTER (
            WHERE delivery_status = 'accepted'
              AND receipt_checked_at IS NULL
          )::integer AS accepted_awaiting_receipt_count,
          COUNT(*) FILTER (
            WHERE delivery_status = 'delivered'
              AND updated_at >= NOW() - INTERVAL '24 hours'
          )::integer AS delivered_last_24_hours,
          COUNT(*) FILTER (
            WHERE delivery_status = 'failed'
              AND updated_at >= NOW() - INTERVAL '24 hours'
          )::integer AS failed_last_24_hours,
          MAX(updated_at) FILTER (
            WHERE delivery_status = 'delivered'
          ) AS last_delivered_at
        FROM notification_push_deliveries
      `),
      database.query(
        `SELECT component, error_code, http_status, occurred_at
         FROM system_health_errors
         WHERE occurred_at >= NOW() - INTERVAL '24 hours'
         ORDER BY occurred_at DESC, id DESC
         LIMIT 20`,
      ),
    ])
  ).map((result) => result.rows)

  const operation = operationsResult[0]
  const heartbeats = Object.fromEntries(
    heartbeatResult.map((heartbeat) => [heartbeat.component, heartbeat.last_seen_at]),
  )
  const push = pushResult[0]
  const pushStatus = pushServiceStatus({
    heartbeat: heartbeats.push_worker,
    pendingNotifications: push.pending_notification_count,
    pendingDeliveries: push.pending_delivery_count,
    acceptedAwaitingReceipt: push.accepted_awaiting_receipt_count,
    delivered: push.delivered_last_24_hours,
    failed: push.failed_last_24_hours,
    now,
  })
  const displaySeen = displayHeartbeatResult[0]?.last_seen_at
  const activeDisplayCount = displayHeartbeatResult[0]?.active_display_count ?? 0
  const displayStatus = activeDisplayCount > 0 ? 'connected' : 'disconnected'
  const databaseStatus = databaseResult[0]?.connected === 1
    ? 'connected'
    : 'unavailable'
  const dailyQueueEntryStatus = operation.daily_code_available
    ? 'available'
    : 'unavailable'
  const recentErrors = errorResult.map((error) => ({
    component: error.component,
    code: error.error_code,
    status: error.http_status,
    occurredAt: error.occurred_at,
  }))
  const requiredServiceUnavailable = databaseStatus !== 'connected'
    || dailyQueueEntryStatus !== 'available'
  const degraded = ['unavailable', 'degraded'].includes(pushStatus)
    || displayStatus !== 'connected'
    || recentErrors.length > 0

  return {
    overallStatus: requiredServiceUnavailable
      ? 'unavailable'
      : degraded ? 'degraded' : 'healthy',
    checkedAt: new Date(now).toISOString(),
    backend: {
      status: 'online',
      uptimeSeconds: Math.floor(process.uptime()),
    },
    database: {
      status: databaseStatus,
    },
    publicDisplay: {
      status: displayStatus,
      lastHeartbeatAt: displaySeen ?? null,
      activeDisplayCount,
    },
    cashierWindows: operation.windows,
    pushNotifications: {
      status: pushStatus,
      pendingNotificationCount: push.pending_notification_count,
      pendingDeliveryCount: push.pending_delivery_count,
      acceptedAwaitingReceiptCount: push.accepted_awaiting_receipt_count,
      lastDeliveredAt: push.last_delivered_at,
      deliveredLast24Hours: push.delivered_last_24_hours,
      failedLast24Hours: push.failed_last_24_hours,
      workerLastHeartbeatAt: heartbeats.push_worker ?? null,
    },
    dailyQueueEntry: {
      status: dailyQueueEntryStatus,
      businessDate: operation.business_date,
      expiresAt: operation.expires_at,
    },
    queueProcessing: {
      status: databaseStatus === 'connected' ? 'operational' : 'unavailable',
      pendingTicketCount: operation.pending_ticket_count,
      servingTicketCount: operation.serving_ticket_count,
    },
    recentErrors,
  }
}
