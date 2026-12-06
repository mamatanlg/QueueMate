import { HttpError } from '../middleware/http-error.js'
import { withTransaction } from '../db/transaction.js'
import { writeAuditLog } from './audit-service.js'

export async function listPriorDayServingTickets({ database }) {
  const result = await database.query(`
    SELECT q.id AS ticket_id,
           q.business_date::text AS business_date,
           LPAD(q.queue_number::text, 3, '0') AS ticket_number,
           t.name AS transaction_type,
           w.window_number,
           w.window_name,
           q.issued_at,
           q.called_at,
           (
             SELECT COUNT(*)::integer
             FROM queue_history h
             WHERE h.ticket_id = q.id AND h.action = 'called'
           ) AS call_count
    FROM queue_tickets q
    JOIN transaction_types t ON t.id = q.transaction_type_id
    LEFT JOIN cashier_windows w ON w.id = q.window_id
    WHERE q.status = 'serving'
      AND q.business_date < (NOW() AT TIME ZONE 'Asia/Manila')::date
    ORDER BY q.business_date, w.window_number NULLS LAST, q.queue_number
  `)

  return result.rows.map((ticket) => ({
    ticketId: ticket.ticket_id,
    businessDate: ticket.business_date,
    ticketNumber: ticket.ticket_number,
    transactionType: ticket.transaction_type,
    windowNumber: ticket.window_number,
    windowName: ticket.window_name,
    issuedAt: ticket.issued_at,
    calledAt: ticket.called_at,
    callCount: ticket.call_count,
  }))
}

export async function expirePriorDayServingTicket({
  database,
  actor,
  ticketId,
  reason,
  publicEvent,
}) {
  const ticket = await withTransaction(database, async (client) => {
    const result = await client.query(
      `SELECT q.id, q.business_date::text AS business_date,
              q.queue_number, q.status, q.window_id,
              w.window_number
       FROM queue_tickets q
       LEFT JOIN cashier_windows w ON w.id = q.window_id
       WHERE q.id = $1
       FOR UPDATE OF q`,
      [ticketId],
    )
    const current = result.rows[0]
    if (!current) throw new HttpError(404, 'Ticket not found')
    if (current.status !== 'serving') {
      throw new HttpError(409, 'Only an in-service ticket can be resolved')
    }

    const updated = await client.query(
      `UPDATE queue_tickets
       SET status = 'expired', expired_at = NOW()
       WHERE id = $1
         AND status = 'serving'
         AND business_date < (NOW() AT TIME ZONE 'Asia/Manila')::date
       RETURNING id, business_date::text AS business_date, queue_number`,
      [ticketId],
    )
    const expired = updated.rows[0]
    if (!expired) {
      throw new HttpError(409, 'Only prior-business-date tickets can be resolved')
    }

    const details = {
      queueNumber: expired.queue_number,
      businessDate: expired.business_date,
      windowNumber: current.window_number,
      reason,
      resolvedBy: actor.username,
    }
    await client.query(
      `INSERT INTO queue_history
         (ticket_id, staff_id, window_id, action, previous_status, new_status, details)
       VALUES ($1, $2, $3, 'expired', 'serving', 'expired', $4::jsonb)`,
      [
        expired.id,
        actor.staff_id,
        current.window_number === null ? null : current.window_id,
        JSON.stringify(details),
      ],
    )
    await writeAuditLog(client, {
      actor,
      action: 'queue.ticket.expired_by_admin',
      affectedTable: 'queue_tickets',
      affectedRecordId: expired.id,
      details,
    })

    return {
      ticketId: expired.id,
      ticketNumber: String(expired.queue_number).padStart(3, '0'),
      businessDate: expired.business_date,
      status: 'expired',
      windowNumber: current.window_number,
    }
  })

  publicEvent?.('ticket:expired', ticket)
  return ticket
}
