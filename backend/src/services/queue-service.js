import { randomBytes, randomUUID } from 'node:crypto'
import { HttpError } from '../middleware/http-error.js'
import { withTransaction } from '../db/transaction.js'
import { writeAuditLog } from './audit-service.js'
import { scheduleExpoPushNotification } from './push-notification-service.js'
import { hashTicketAccessToken } from './ticket-token.js'
import { getManilaBusinessDay } from './daily-queue-entry-code.js'

const ticketTokenBytes = 32

function formatQueueNumber(number) {
  return String(number).padStart(3, '0')
}

function emit(publicEvent, name, payload) {
  publicEvent?.(name, payload)
}

async function insertNearTurnNotifications(client, businessDate) {
  const candidates = await client.query(
    `WITH settings AS (
       SELECT (setting_value #>> '{}')::integer AS near_turn_offset
       FROM system_settings
       WHERE setting_key = 'near_turn_offset'
     ),
     waiting_positions AS (
       SELECT id, queue_number,
              ROW_NUMBER() OVER (ORDER BY queue_number)::integer AS queue_position
       FROM queue_tickets
       WHERE business_date = $1 AND status = 'waiting'
     )
     SELECT waiting_positions.id, waiting_positions.queue_number
     FROM waiting_positions
     CROSS JOIN settings
     WHERE waiting_positions.queue_position <= settings.near_turn_offset
     ORDER BY waiting_positions.queue_position`,
    [businessDate],
  )

  const notifications = []
  for (const ticket of candidates.rows) {
    const inserted = await client.query(
      `INSERT INTO notifications (ticket_id, alert_type)
       VALUES ($1, 'near_turn')
       ON CONFLICT (ticket_id, alert_type) DO NOTHING
       RETURNING id`,
      [ticket.id],
    )
    if (inserted.rows.length > 0) {
      notifications.push({
        id: inserted.rows[0].id,
        ticketId: ticket.id,
        ticketNumber: formatQueueNumber(ticket.queue_number),
        alertType: 'near_turn',
      })
    }
  }
  return notifications
}

async function lockCashierWindow(client, auth) {
  const result = await client.query(
    `SELECT id, is_active, assigned_window_id
     FROM staff
     WHERE id = $1 AND role = 'cashier'
     FOR UPDATE`,
    [auth.staff_id],
  )
  const cashier = result.rows[0]
  if (!cashier || !cashier.is_active) {
    throw new HttpError(401, 'Cashier account is inactive')
  }
  if (!cashier.assigned_window_id) {
    throw new HttpError(409, 'Select an available window before using the queue')
  }
  if (cashier.assigned_window_id !== auth.assigned_window_id) {
    throw new HttpError(409, 'Window assignment changed; refresh and try again')
  }
  return cashier.assigned_window_id
}

export async function issueTicket({
  database,
  transactionType,
  dailyCode,
  publicEvent,
}) {
  const accessToken = randomBytes(ticketTokenBytes).toString('base64url')

  const issued = await withTransaction(database, async (client) => {
    const typeResult = await client.query(
      `SELECT id, name FROM transaction_types
       WHERE name = $1 AND is_active = true
         AND name IN ('SOA', 'Payment')`,
      [transactionType],
    )
    const type = typeResult.rows[0]
    if (!type) throw new HttpError(400, 'Transaction type is unavailable')

    const { businessDate } = await getManilaBusinessDay(client)
    const entryCodeResult = await client.query(
      `SELECT code
       FROM daily_queue_entry_codes
       WHERE business_date = $1`,
      [businessDate],
    )
    if (entryCodeResult.rows[0]?.code !== dailyCode) {
      throw new HttpError(403, 'Queue entry code is invalid or expired')
    }

    const counterResult = await client.query(
      `INSERT INTO daily_queue_counters (business_date, last_number)
       VALUES ($1, 1)
       ON CONFLICT (business_date)
       DO UPDATE SET last_number = daily_queue_counters.last_number + 1,
                     updated_at = NOW()
       RETURNING last_number`,
      [businessDate],
    )
    const queueNumber = counterResult.rows[0].last_number
    const ticketResult = await client.query(
      `INSERT INTO queue_tickets
         (business_date, queue_number, transaction_type_id, ticket_token_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id, business_date::text AS business_date,
                 queue_number, issued_at, status`,
      [businessDate, queueNumber, type.id, hashTicketAccessToken(accessToken)],
    )
    const ticket = ticketResult.rows[0]

    await client.query(
      `INSERT INTO queue_history
         (ticket_id, action, new_status, details)
       VALUES ($1, 'issued', 'waiting', $2::jsonb)`,
      [ticket.id, JSON.stringify({ queueNumber, transactionType: type.name })],
    )
    await writeAuditLog(client, {
      actor: { username: 'public', role: 'public' },
      action: 'queue.ticket.issued',
      affectedTable: 'queue_tickets',
      affectedRecordId: ticket.id,
      details: {
        queueNumber,
        businessDate,
        transactionType: type.name,
      },
    })

    const notifications = await insertNearTurnNotifications(
      client,
      ticket.business_date,
    )

    return { ...ticket, transactionType: type.name, notifications }
  })

  const response = {
    ticketId: issued.id,
    ticketNumber: formatQueueNumber(issued.queue_number),
    transactionType: issued.transactionType,
    businessDate: issued.business_date,
    status: issued.status,
    issuedAt: issued.issued_at,
    ticketAccessToken: accessToken,
  }
  emit(publicEvent, 'ticket:issued', {
    ticketNumber: response.ticketNumber,
    transactionType: response.transactionType,
    businessDate: response.businessDate,
    status: response.status,
  })
  for (const notification of issued.notifications) {
    emit(publicEvent, 'notification:created', {
      ticketNumber: notification.ticketNumber,
      alertType: notification.alertType,
    })
    scheduleExpoPushNotification({
      database,
      notificationId: notification.id,
    })
  }

  return response
}

export async function getPublicQueue({ database }) {
  const result = await database.query(`
    WITH business_day AS (
      SELECT (NOW() AT TIME ZONE 'Asia/Manila')::date AS day
    )
    SELECT
      (SELECT day FROM business_day)::text AS business_date,
      COALESCE((
        SELECT last_number FROM daily_queue_counters
        WHERE business_date = (SELECT day FROM business_day)
      ), 0) AS latest_number,
      (
        SELECT COUNT(*)::integer FROM queue_tickets
        WHERE status = 'waiting'
          AND business_date = (SELECT day FROM business_day)
      ) AS waiting_count,
      COALESCE((
        SELECT json_agg(json_build_object(
          'windowNumber', w.window_number,
          'status', CASE WHEN w.is_active
            THEN w.availability_status ELSE 'unavailable' END,
          'currentTicketNumber', CASE WHEN q.id IS NULL
            THEN NULL ELSE LPAD(q.queue_number::text, 3, '0') END
        ) ORDER BY w.window_number)
        FROM cashier_windows w
        LEFT JOIN queue_tickets q
          ON q.window_id = w.id
         AND q.status = 'serving'
         AND q.business_date = (SELECT day FROM business_day)
        WHERE w.window_number BETWEEN 1 AND 4
      ), '[]'::json) AS windows
  `)
  const queue = result.rows[0]

  return {
    businessDate: queue.business_date,
    latestIssuedQueueNumber: formatQueueNumber(queue.latest_number),
    waitingCount: queue.waiting_count,
    windows: queue.windows,
  }
}

export async function getTicketStatus({ database, ticketId, accessToken }) {
  const result = await database.query(
    `SELECT q.business_date::text AS business_date,
            q.queue_number, q.status, q.issued_at,
            q.called_at, q.completed_at, q.skipped_at,
            t.name AS transaction_type,
            CASE WHEN q.window_id IS NOT NULL THEN w.window_number END AS window_number,
            CASE WHEN q.status = 'waiting' THEN (
              SELECT COUNT(*)::integer
              FROM queue_tickets waiting
              WHERE waiting.business_date = q.business_date
                AND waiting.status = 'waiting'
                AND waiting.queue_number <= q.queue_number
            ) END AS queue_position,
            CASE WHEN q.status = 'serving' THEN (
              SELECT id
              FROM queue_history
              WHERE ticket_id = q.id AND action = 'called'
              ORDER BY created_at DESC, id DESC
              LIMIT 1
            ) END AS call_id,
            CASE WHEN q.status = 'serving' THEN (
              SELECT (details->>'callAttempt')::integer
              FROM queue_history
              WHERE ticket_id = q.id AND action = 'called'
              ORDER BY created_at DESC, id DESC
              LIMIT 1
            ) END AS call_attempt,
            (
              SELECT (setting_value #>> '{}')::integer
              FROM system_settings
              WHERE setting_key = 'near_turn_offset'
            ) AS near_turn_offset
     FROM queue_tickets q
     JOIN transaction_types t ON t.id = q.transaction_type_id
     LEFT JOIN cashier_windows w ON w.id = q.window_id
     WHERE q.id = $1 AND q.ticket_token_hash = $2`,
    [ticketId, hashTicketAccessToken(accessToken)],
  )
  const ticket = result.rows[0]
  if (!ticket) throw new HttpError(404, 'Ticket not found')

  return {
    ticketNumber: formatQueueNumber(ticket.queue_number),
    transactionType: ticket.transaction_type,
    businessDate: ticket.business_date,
    status: ticket.status,
    issuedAt: ticket.issued_at,
    calledAt: ticket.called_at,
    completedAt: ticket.completed_at,
    skippedAt: ticket.skipped_at,
    queuePosition: ticket.queue_position,
    nearTurnOffset: ticket.near_turn_offset,
    ...(ticket.call_id ? { callId: ticket.call_id } : {}),
    ...(ticket.call_attempt === null || ticket.call_attempt === undefined
      ? {}
      : { callAttempt: ticket.call_attempt }),
    ...(ticket.window_number === null
      ? {}
      : { windowNumber: ticket.window_number }),
  }
}

export async function getCashierWindow({ database, auth }) {
  if (!auth.assigned_window_id) {
    return {
      cashier: {
        username: auth.username,
        displayName: auth.display_name,
      },
      window: null,
    }
  }

  const result = await database.query(
    `WITH business_day AS (
       SELECT (NOW() AT TIME ZONE 'Asia/Manila')::date AS day
     )
     SELECT (SELECT day FROM business_day)::text AS business_date,
            w.window_number, w.window_name, w.availability_status,
            COALESCE(call_state.call_attempts, 0) AS current_call_attempts,
            COALESCE(call_state.cooldown_seconds, 0) AS call_cooldown_seconds,
            q.queue_number AS current_queue_number,
            q.business_date::text AS current_ticket_business_date,
            t.name AS current_transaction_type
     FROM cashier_windows w
     LEFT JOIN queue_tickets q
       ON q.window_id = w.id
      AND q.status = 'serving'
      AND q.business_date = (SELECT day FROM business_day)
     LEFT JOIN transaction_types t ON t.id = q.transaction_type_id
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::integer AS call_attempts,
              COALESCE(
                GREATEST(
                  0,
                  CEIL(5 - EXTRACT(EPOCH FROM (NOW() - MAX(created_at))))
                )::integer,
                0
              ) AS cooldown_seconds
       FROM queue_history
       WHERE ticket_id = q.id AND action = 'called'
     ) call_state ON true
     WHERE w.id = $1 AND w.is_active = true`,
    [auth.assigned_window_id],
  )
  const window = result.rows[0]
  if (!window) throw new HttpError(404, 'Assigned window not found')

  return {
    cashier: {
      username: auth.username,
      displayName: auth.display_name,
    },
    window: {
      number: window.window_number,
      name: window.window_name,
      status: window.availability_status,
      businessDate: window.business_date,
      currentTicketNumber: window.current_queue_number === null
        ? null
        : formatQueueNumber(window.current_queue_number),
      currentTicketBusinessDate: window.current_ticket_business_date,
      currentTransactionType: window.current_transaction_type,
      currentCallAttempts: window.current_call_attempts,
      callCooldownSeconds: window.call_cooldown_seconds,
    },
  }
}

export async function getCurrentCallNotificationStatus({ database, auth }) {
  if (!auth.assigned_window_id) return null

  const result = await database.query(
    `WITH active_ticket AS (
       SELECT q.id
       FROM queue_tickets q
       WHERE q.window_id = $1
         AND q.status = 'serving'
         AND q.business_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
       LIMIT 1
     ),
     call_state AS (
       SELECT active_ticket.id AS ticket_id,
              COUNT(history.id)::integer AS attempt_count
       FROM active_ticket
       LEFT JOIN queue_history history
         ON history.ticket_id = active_ticket.id
        AND history.action = 'called'
       GROUP BY active_ticket.id
     ),
     current_notification AS (
       SELECT call_state.ticket_id,
              call_state.attempt_count,
              notification.id AS notification_id
       FROM call_state
       LEFT JOIN notifications notification
         ON notification.ticket_id = call_state.ticket_id
        AND notification.alert_type = CASE call_state.attempt_count
          WHEN 1 THEN 'called'
          WHEN 2 THEN 'called_repeat'
          WHEN 3 THEN 'called_final'
        END
     )
     SELECT current_notification.attempt_count,
            (
              SELECT COUNT(*)::integer
              FROM ticket_push_subscriptions subscription
              WHERE subscription.ticket_id = current_notification.ticket_id
                AND subscription.is_active = true
            ) AS registered_device_count,
            COALESCE(deliveries.delivery_count, 0) AS delivery_count,
            COALESCE(deliveries.accepted_count, 0) AS accepted_count,
            COALESCE(deliveries.receipt_confirmed_count, 0)
              AS receipt_confirmed_count,
            COALESCE(deliveries.failed_count, 0) AS failed_count,
            COALESCE(deliveries.pending_count, 0) AS pending_count
     FROM current_notification
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::integer AS delivery_count,
              COUNT(*) FILTER (
                WHERE delivery.delivery_status = 'accepted'
              )::integer AS accepted_count,
              COUNT(*) FILTER (
                WHERE delivery.delivery_status = 'delivered'
              )::integer AS receipt_confirmed_count,
              COUNT(*) FILTER (
                WHERE delivery.delivery_status = 'failed'
              )::integer AS failed_count,
              COUNT(*) FILTER (
                WHERE delivery.delivery_status IN ('pending', 'sending')
              )::integer AS pending_count
       FROM notification_push_deliveries delivery
       WHERE delivery.notification_id = current_notification.notification_id
     ) deliveries ON true`,
    [auth.assigned_window_id],
  )

  const status = result.rows[0]
  if (!status || status.attempt_count === 0) return null

  let deliveryStatus
  if (status.receipt_confirmed_count > 0) {
    deliveryStatus = 'receipt_confirmed'
  } else if (status.accepted_count > 0) {
    deliveryStatus = 'accepted_by_provider'
  } else if (status.pending_count > 0) {
    deliveryStatus = 'pending'
  } else if (status.delivery_count > 0) {
    deliveryStatus = 'failed'
  } else if (status.registered_device_count === 0) {
    deliveryStatus = 'no_registered_device'
  } else {
    deliveryStatus = 'pending'
  }

  return {
    status: deliveryStatus,
    registeredDeviceCount: status.registered_device_count,
    deliveryCount: status.delivery_count,
    acceptedCount: status.accepted_count,
    receiptConfirmedCount: status.receipt_confirmed_count,
    failedCount: status.failed_count,
    pendingCount: status.pending_count,
  }
}

export async function getWaitingQueue({ database }) {
  const result = await database.query(`
    WITH business_day AS (
      SELECT (NOW() AT TIME ZONE 'Asia/Manila')::date AS day
    )
    SELECT q.business_date::text AS business_date,
           q.queue_number, t.name AS transaction_type,
           q.issued_at
    FROM queue_tickets q
    JOIN transaction_types t ON t.id = q.transaction_type_id
    WHERE q.status = 'waiting'
      AND q.business_date = (SELECT day FROM business_day)
    ORDER BY q.queue_number
  `)

  return result.rows.map((ticket) => ({
    ticketNumber: formatQueueNumber(ticket.queue_number),
    transactionType: ticket.transaction_type,
    businessDate: ticket.business_date,
    issuedAt: ticket.issued_at,
  }))
}

export async function getDailyCashierSummary({ database }) {
  const result = await database.query(`
    WITH business_day AS (
      SELECT (NOW() AT TIME ZONE 'Asia/Manila')::date AS day
    )
    SELECT (SELECT day FROM business_day)::text AS business_date,
           COUNT(*) FILTER (WHERE status = 'completed')::integer AS completed_count,
           COUNT(*) FILTER (WHERE status = 'skipped')::integer AS skipped_count,
           COUNT(*) FILTER (WHERE called_at IS NOT NULL)::integer AS called_count
    FROM queue_tickets
    WHERE business_date = (SELECT day FROM business_day)
  `)
  const summary = result.rows[0]
  if (!summary) throw new Error('Unable to determine the daily cashier summary')

  return {
    businessDate: summary.business_date,
    completedCount: summary.completed_count,
    skippedCount: summary.skipped_count,
    calledCount: summary.called_count,
  }
}

export async function setWindowAvailability({
  database,
  auth,
  availabilityStatus,
  publicEvent,
}) {
  const result = await withTransaction(database, async (client) => {
    const assignedWindowId = await lockCashierWindow(client, auth)
    const result = await client.query(
      `SELECT id, window_number, availability_status
       FROM cashier_windows
       WHERE id = $1 AND is_active = true
       FOR UPDATE`,
      [assignedWindowId],
    )
    const current = result.rows[0]
    if (!current) throw new HttpError(404, 'Assigned window not found')

    if (current.availability_status !== availabilityStatus) {
      const updated = await client.query(
        `UPDATE cashier_windows
         SET availability_status = $2, updated_at = NOW()
         WHERE id = $1
         RETURNING window_number, availability_status`,
        [current.id, availabilityStatus],
      )
      await writeAuditLog(client, {
        actor: auth,
        action: 'window.availability.changed',
        affectedTable: 'cashier_windows',
        affectedRecordId: current.id,
        details: {
          windowNumber: current.window_number,
          previousStatus: current.availability_status,
          availabilityStatus,
        },
      })
      return { window: updated.rows[0], changed: true }
    }

    return { window: current, changed: false }
  })

  if (result.changed) {
    emit(publicEvent, 'window:updated', {
      windowNumber: result.window.window_number,
      status: result.window.availability_status,
    })
  }
  return {
    windowNumber: result.window.window_number,
    status: result.window.availability_status,
  }
}

export async function callNext({
  database,
  auth,
  idempotencyKey = randomUUID(),
  legacyRequest = false,
  publicEvent,
}) {
  const call = await withTransaction(database, async (client) => {
    const assignedWindowId = await lockCashierWindow(client, auth)
    const windowResult = await client.query(
      `SELECT id, window_number, availability_status
       FROM cashier_windows
       WHERE id = $1 AND is_active = true
       FOR UPDATE`,
      [assignedWindowId],
    )
    const window = windowResult.rows[0]
    if (!window) throw new HttpError(404, 'Assigned window not found')

    const previousCall = await client.query(
      `SELECT q.id AS ticket_id, q.business_date::text AS business_date,
              q.queue_number,
              t.name AS transaction_type, h.id AS call_id,
              (h.details->>'callAttempt')::integer AS call_attempt
       FROM queue_history h
       JOIN queue_tickets q ON q.id = h.ticket_id
       JOIN transaction_types t ON t.id = q.transaction_type_id
       WHERE h.staff_id = $1 AND h.window_id = $2 AND h.action = 'called'
         AND h.details->>'idempotencyKey' = $3
       ORDER BY h.created_at DESC
       LIMIT 1`,
      [auth.staff_id, window.id, idempotencyKey],
    )
    if (previousCall.rows[0]) {
      const previous = previousCall.rows[0]
      return {
        ticketId: previous.ticket_id,
        callId: previous.call_id,
        ticketNumber: formatQueueNumber(previous.queue_number),
        transactionType: previous.transaction_type,
        businessDate: previous.business_date,
        status: 'serving',
        windowNumber: window.window_number,
        callAttempt: previous.call_attempt,
        notifications: [],
        replayed: true,
      }
    }

    if (legacyRequest) {
      const recentLegacyCall = await client.query(
        `SELECT q.id AS ticket_id, q.business_date::text AS business_date,
                q.queue_number,
                t.name AS transaction_type, h.id AS call_id,
                (h.details->>'callAttempt')::integer AS call_attempt
         FROM queue_history h
         JOIN queue_tickets q ON q.id = h.ticket_id
         JOIN transaction_types t ON t.id = q.transaction_type_id
         WHERE h.staff_id = $1 AND h.window_id = $2 AND h.action = 'called'
           AND h.details->>'legacyCallOperation' = 'queue_next'
           AND h.created_at >= NOW() - INTERVAL '5 seconds'
           AND q.status = 'serving'
           AND q.business_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
         ORDER BY h.created_at DESC
         LIMIT 1`,
        [auth.staff_id, window.id],
      )
      if (recentLegacyCall.rows[0]) {
        const previous = recentLegacyCall.rows[0]
        return {
          ticketId: previous.ticket_id,
          callId: previous.call_id,
          ticketNumber: formatQueueNumber(previous.queue_number),
          transactionType: previous.transaction_type,
          businessDate: previous.business_date,
          status: 'serving',
          windowNumber: window.window_number,
          callAttempt: previous.call_attempt,
          notifications: [],
          replayed: true,
        }
      }
    }

    if (window.availability_status !== 'available') {
      throw new HttpError(409, 'Window is unavailable')
    }

    const currentResult = await client.query(
      `SELECT id FROM queue_tickets
       WHERE window_id = $1
         AND status = 'serving'
         AND business_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
       FOR UPDATE`,
      [window.id],
    )
    if (currentResult.rows.length > 0) {
      throw new HttpError(409, 'Complete or skip the current ticket first')
    }

    const nextResult = await client.query(
      `SELECT q.id, q.business_date::text AS business_date,
              q.queue_number, q.status,
              t.name AS transaction_type
       FROM queue_tickets q
       JOIN transaction_types t ON t.id = q.transaction_type_id
       WHERE q.status = 'waiting'
         AND q.business_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
       ORDER BY q.queue_number
       LIMIT 1
       FOR UPDATE OF q`,
    )
    const ticket = nextResult.rows[0]
    if (!ticket) throw new HttpError(409, 'There are no waiting tickets')

    await client.query(
      `UPDATE queue_tickets
       SET status = 'serving', window_id = $2, called_at = NOW()
       WHERE id = $1`,
      [ticket.id, window.id],
    )
    const callHistory = await client.query(
      `INSERT INTO queue_history
         (ticket_id, staff_id, window_id, action, previous_status, new_status, details)
       VALUES ($1, $2, $3, 'called', 'waiting', 'serving', $4::jsonb)
       RETURNING id`,
      [
        ticket.id,
        auth.staff_id,
        window.id,
        JSON.stringify({
          queueNumber: ticket.queue_number,
          callAttempt: 1,
          idempotencyKey,
          ...(legacyRequest ? { legacyCallOperation: 'queue_next' } : {}),
        }),
      ],
    )
    await writeAuditLog(client, {
      actor: auth,
      action: 'queue.ticket.called',
      affectedTable: 'queue_tickets',
      affectedRecordId: ticket.id,
      details: {
        queueNumber: ticket.queue_number,
        businessDate: ticket.business_date,
        transactionType: ticket.transaction_type,
        windowNumber: window.window_number,
      },
    })

    const notifications = []
    const calledNotification = await client.query(
      `INSERT INTO notifications (ticket_id, alert_type)
       VALUES ($1, 'called')
       ON CONFLICT (ticket_id, alert_type) DO NOTHING
       RETURNING id`,
      [ticket.id],
    )
    if (calledNotification.rows.length > 0) {
      notifications.push({
        id: calledNotification.rows[0].id,
        ticketId: ticket.id,
        ticketNumber: formatQueueNumber(ticket.queue_number),
        alertType: 'called',
        windowNumber: window.window_number,
      })
    }

    notifications.push(...await insertNearTurnNotifications(
      client,
      ticket.business_date,
    ))

    return {
      ticketNumber: formatQueueNumber(ticket.queue_number),
      ticketId: ticket.id,
      callId: callHistory.rows[0].id,
      transactionType: ticket.transaction_type,
      businessDate: ticket.business_date,
      status: 'serving',
      windowNumber: window.window_number,
      callAttempt: 1,
      notifications,
      replayed: false,
    }
  })

  if (!call.replayed) {
    emit(publicEvent, 'ticket:called', {
      ticketId: call.ticketId,
      callId: call.callId,
      callAttempt: call.callAttempt,
      ticketNumber: call.ticketNumber,
      businessDate: call.businessDate,
      status: call.status,
      windowNumber: call.windowNumber,
    })
    for (const notification of call.notifications) {
      emit(publicEvent, 'notification:created', {
        ticketNumber: notification.ticketNumber,
        alertType: notification.alertType,
      })
      scheduleExpoPushNotification({
        database,
        notificationId: notification.id,
      })
    }
  }

  return {
    ticketNumber: call.ticketNumber,
    transactionType: call.transactionType,
    businessDate: call.businessDate,
    status: call.status,
    windowNumber: call.windowNumber,
    callAttempt: call.callAttempt,
    callId: call.callId,
  }
}

export async function repeatCurrentCall({
  database,
  auth,
  idempotencyKey = randomUUID(),
  legacyRequest = false,
  publicEvent,
}) {
  const call = await withTransaction(database, async (client) => {
    const assignedWindowId = await lockCashierWindow(client, auth)
    const windowResult = await client.query(
      `SELECT id, window_number
       FROM cashier_windows
       WHERE id = $1 AND is_active = true
       FOR UPDATE`,
      [assignedWindowId],
    )
    const window = windowResult.rows[0]
    if (!window) throw new HttpError(404, 'Assigned window not found')

    const previousCall = await client.query(
      `SELECT q.id AS ticket_id, q.business_date::text AS business_date,
              q.queue_number,
              t.name AS transaction_type, h.id AS call_id,
              (h.details->>'callAttempt')::integer AS call_attempt
       FROM queue_history h
       JOIN queue_tickets q ON q.id = h.ticket_id
       JOIN transaction_types t ON t.id = q.transaction_type_id
       WHERE h.staff_id = $1 AND h.window_id = $2 AND h.action = 'called'
         AND h.details->>'idempotencyKey' = $3
       ORDER BY h.created_at DESC
       LIMIT 1`,
      [auth.staff_id, window.id, idempotencyKey],
    )
    if (previousCall.rows[0]) {
      const previous = previousCall.rows[0]
      return {
        ticketId: previous.ticket_id,
        callId: previous.call_id,
        ticketNumber: formatQueueNumber(previous.queue_number),
        transactionType: previous.transaction_type,
        businessDate: previous.business_date,
        status: 'serving',
        windowNumber: window.window_number,
        callAttempt: previous.call_attempt,
        notificationId: null,
        replayed: true,
      }
    }

    const currentResult = await client.query(
      `SELECT q.id, q.business_date::text AS business_date,
              q.queue_number,
              (NOW() AT TIME ZONE 'Asia/Manila')::date::text AS current_business_date,
              t.name AS transaction_type
       FROM queue_tickets q
       JOIN transaction_types t ON t.id = q.transaction_type_id
       WHERE q.window_id = $1
         AND q.status = 'serving'
         AND q.business_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
       FOR UPDATE OF q`,
      [window.id],
    )
    const ticket = currentResult.rows[0]
    if (!ticket) throw new HttpError(409, 'There is no current ticket')
    if (String(ticket.business_date) !== String(ticket.current_business_date)) {
      throw new HttpError(409, 'Previous-business-date tickets cannot be called')
    }

    if (legacyRequest) {
      const recentLegacyCall = await client.query(
        `SELECT q.id AS ticket_id, q.business_date::text AS business_date,
                q.queue_number,
                t.name AS transaction_type, h.id AS call_id,
                (h.details->>'callAttempt')::integer AS call_attempt
         FROM queue_history h
         JOIN queue_tickets q ON q.id = h.ticket_id
         JOIN transaction_types t ON t.id = q.transaction_type_id
         WHERE h.staff_id = $1 AND h.window_id = $2 AND h.ticket_id = $3
           AND h.action = 'called'
           AND h.details->>'legacyCallOperation' = 'repeat_current'
           AND h.created_at >= NOW() - INTERVAL '5 seconds'
           AND q.status = 'serving'
           AND q.business_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
         ORDER BY h.created_at DESC
         LIMIT 1`,
        [auth.staff_id, window.id, ticket.id],
      )
      if (recentLegacyCall.rows[0]) {
        const previous = recentLegacyCall.rows[0]
        return {
          ticketId: previous.ticket_id,
          callId: previous.call_id,
          ticketNumber: formatQueueNumber(previous.queue_number),
          transactionType: previous.transaction_type,
          businessDate: previous.business_date,
          status: 'serving',
          windowNumber: window.window_number,
          callAttempt: previous.call_attempt,
          notificationId: null,
          replayed: true,
        }
      }
    }

    const historyResult = await client.query(
      `SELECT COUNT(*)::integer AS call_attempts,
              COALESCE(
                GREATEST(
                  0,
                  CEIL(5 - EXTRACT(EPOCH FROM (NOW() - MAX(created_at))))
                )::integer,
                0
              ) AS cooldown_seconds
       FROM queue_history
       WHERE ticket_id = $1 AND action = 'called'`,
      [ticket.id],
    )
    const history = historyResult.rows[0]
    if (history.call_attempts >= 3) {
      throw new HttpError(409, 'The ticket has reached the three-call limit')
    }
    if (history.cooldown_seconds > 0) {
      throw new HttpError(429, 'Please wait before calling this ticket again')
    }

    const callAttempt = history.call_attempts + 1
    const alertType = callAttempt === 2 ? 'called_repeat' : 'called_final'
    const callHistory = await client.query(
      `INSERT INTO queue_history
         (ticket_id, staff_id, window_id, action, previous_status, new_status, details)
       VALUES ($1, $2, $3, 'called', 'serving', 'serving', $4::jsonb)
       RETURNING id`,
      [
        ticket.id,
        auth.staff_id,
        window.id,
        JSON.stringify({
          queueNumber: ticket.queue_number,
          callAttempt,
          idempotencyKey,
          ...(legacyRequest ? { legacyCallOperation: 'repeat_current' } : {}),
        }),
      ],
    )
    await client.query(
      'UPDATE queue_tickets SET called_at = NOW() WHERE id = $1',
      [ticket.id],
    )
    await writeAuditLog(client, {
      actor: auth,
      action: 'queue.ticket.recalled',
      affectedTable: 'queue_tickets',
      affectedRecordId: ticket.id,
      details: {
        queueNumber: ticket.queue_number,
        businessDate: ticket.business_date,
        callAttempt,
        windowNumber: window.window_number,
      },
    })
    const notification = await client.query(
      `INSERT INTO notifications (ticket_id, alert_type)
       VALUES ($1, $2)
       ON CONFLICT (ticket_id, alert_type) DO NOTHING
       RETURNING id`,
      [ticket.id, alertType],
    )

    return {
      ticketId: ticket.id,
      callId: callHistory.rows[0].id,
      ticketNumber: formatQueueNumber(ticket.queue_number),
      transactionType: ticket.transaction_type,
      businessDate: ticket.business_date,
      status: 'serving',
      windowNumber: window.window_number,
      callAttempt,
      notificationId: notification.rows[0]?.id ?? null,
      replayed: false,
    }
  })

  if (!call.replayed) {
    emit(publicEvent, 'ticket:called', {
      ticketId: call.ticketId,
      callId: call.callId,
      callAttempt: call.callAttempt,
      ticketNumber: call.ticketNumber,
      businessDate: call.businessDate,
      status: call.status,
      windowNumber: call.windowNumber,
    })
    if (call.notificationId) {
      scheduleExpoPushNotification({
        database,
        notificationId: call.notificationId,
      })
    }
  }

  return {
    ticketNumber: call.ticketNumber,
    transactionType: call.transactionType,
    businessDate: call.businessDate,
    status: call.status,
    windowNumber: call.windowNumber,
    callAttempt: call.callAttempt,
    callId: call.callId,
  }
}

export async function finishCurrentTicket({
  database,
  auth,
  action,
  publicEvent,
}) {
  const ticket = await withTransaction(database, async (client) => {
    const assignedWindowId = await lockCashierWindow(client, auth)
    const windowResult = await client.query(
      `SELECT id, window_number
       FROM cashier_windows
       WHERE id = $1 AND is_active = true
       FOR UPDATE`,
      [assignedWindowId],
    )
    const window = windowResult.rows[0]
    if (!window) throw new HttpError(404, 'Assigned window not found')

    const currentResult = await client.query(
      `SELECT id, business_date::text AS business_date, queue_number,
              (NOW() AT TIME ZONE 'Asia/Manila')::date::text AS current_business_date
       FROM queue_tickets
       WHERE window_id = $1
         AND status = 'serving'
         AND business_date = (NOW() AT TIME ZONE 'Asia/Manila')::date
       FOR UPDATE`,
      [window.id],
    )
    const current = currentResult.rows[0]
    if (!current) throw new HttpError(409, 'There is no current ticket')
    if (String(current.business_date) !== String(current.current_business_date)) {
      throw new HttpError(
        409,
        'Previous-business-date tickets require administrative resolution',
      )
    }

    const status = action === 'completed' ? 'completed' : 'skipped'
    if (status === 'skipped') {
      const attempts = await client.query(
        `SELECT COUNT(*)::integer AS call_attempts
         FROM queue_history
         WHERE ticket_id = $1 AND action = 'called'`,
        [current.id],
      )
      if (attempts.rows[0].call_attempts < 3) {
        throw new HttpError(409, 'A ticket can be skipped after three call attempts')
      }
    }

    const subscriptionResult = await client.query(
      `SELECT id
       FROM ticket_push_subscriptions
       WHERE ticket_id = $1 AND is_active = true
       LIMIT 1`,
      [current.id],
    )
    let notificationId = null
    if (subscriptionResult.rows.length > 0) {
      const notification = await client.query(
        `INSERT INTO notifications (ticket_id, alert_type)
         VALUES ($1, $2)
         ON CONFLICT (ticket_id, alert_type) DO NOTHING
         RETURNING id`,
        [current.id, status],
      )
      notificationId = notification.rows[0]?.id ?? null
    }

    const timestamp = action === 'completed' ? 'completed_at' : 'skipped_at'
    await client.query(
      `UPDATE queue_tickets
       SET status = $2, ${timestamp} = NOW()
       WHERE id = $1`,
      [current.id, status],
    )
    await client.query(
      `INSERT INTO queue_history
         (ticket_id, staff_id, window_id, action, previous_status, new_status, details)
       VALUES ($1, $2, $3, $4, 'serving', $4, $5::jsonb)`,
      [
        current.id,
        auth.staff_id,
        window.id,
        status,
        JSON.stringify({ queueNumber: current.queue_number }),
      ],
    )
    await writeAuditLog(client, {
      actor: auth,
      action: `queue.ticket.${status}`,
      affectedTable: 'queue_tickets',
      affectedRecordId: current.id,
      details: {
        queueNumber: current.queue_number,
        businessDate: current.business_date,
        windowNumber: window.window_number,
      },
    })
    return {
      ticketId: current.id,
      ticketNumber: formatQueueNumber(current.queue_number),
      businessDate: current.business_date,
      status,
      windowNumber: window.window_number,
      notificationId,
    }
  })

  emit(publicEvent, `ticket:${ticket.status}`, {
    ticketId: ticket.ticketId,
    ticketNumber: ticket.ticketNumber,
    businessDate: ticket.businessDate,
    status: ticket.status,
    windowNumber: ticket.windowNumber,
  })
  if (ticket.notificationId) {
    scheduleExpoPushNotification({
      database,
      notificationId: ticket.notificationId,
    })
  }
  return {
    ticketNumber: ticket.ticketNumber,
    businessDate: ticket.businessDate,
    status: ticket.status,
    windowNumber: ticket.windowNumber,
  }
}
