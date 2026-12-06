import assert from 'node:assert/strict'
import test from 'node:test'
import {
  expirePriorDayServingTicket,
  listPriorDayServingTickets,
} from '../src/services/admin-ticket-service.js'

class ScriptedDatabase {
  constructor(responses) {
    this.responses = [...responses]
    this.calls = []
  }

  async query(sql, values = []) {
    this.calls.push({ sql, values })
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] }
    const response = this.responses.shift()
    assert.ok(response, `Unexpected query: ${sql}`)
    if (response.match) assert.match(sql, response.match)
    if (response.values) assert.deepEqual(values, response.values)
    return { rows: response.rows ?? [] }
  }

  async connect() {
    return {
      query: (sql, values) => this.query(sql, values),
      release() {},
    }
  }
}

test('lists only prior-day serving tickets with date-only business dates', async () => {
  const database = new ScriptedDatabase([{
    match: /business_date::text[\s\S]*business_date < \(NOW\(\) AT TIME ZONE 'Asia\/Manila'\)::date/,
    rows: [{
      ticket_id: 'ticket-old',
      business_date: '2026-12-05',
      ticket_number: '003',
      transaction_type: 'Payment',
      window_number: 1,
      window_name: 'Window 1',
      issued_at: '2026-12-05T02:00:00.000Z',
      called_at: '2026-12-05T02:05:00.000Z',
      call_count: 2,
    }],
  }])

  assert.deepEqual(await listPriorDayServingTickets({ database }), [{
    ticketId: 'ticket-old',
    businessDate: '2026-12-05',
    ticketNumber: '003',
    transactionType: 'Payment',
    windowNumber: 1,
    windowName: 'Window 1',
    issuedAt: '2026-12-05T02:00:00.000Z',
    calledAt: '2026-12-05T02:05:00.000Z',
    callCount: 2,
  }])
})

test('admin resolution expires a prior-day ticket and preserves history and audit details', async () => {
  const ticketId = 'ticket-old'
  const actor = { staff_id: 'admin-id', username: 'sysadmin', role: 'system_admin' }
  const database = new ScriptedDatabase([
    {
      match: /FOR UPDATE OF q/,
      values: [ticketId],
      rows: [{
        id: ticketId,
        business_date: '2026-12-05',
        queue_number: 3,
        status: 'serving',
        window_id: 'window-1',
        window_number: 1,
      }],
    },
    {
      match: /status = 'expired'[\s\S]*business_date < \(NOW\(\) AT TIME ZONE 'Asia\/Manila'\)::date/,
      values: [ticketId],
      rows: [{
        id: ticketId,
        business_date: '2026-12-05',
        queue_number: 3,
      }],
    },
    {
      match: /'expired', 'serving', 'expired'/,
      values: [
        ticketId,
        actor.staff_id,
        'window-1',
        JSON.stringify({
          queueNumber: 3,
          businessDate: '2026-12-05',
          windowNumber: 1,
          reason: 'Cashier confirmed customer did not return.',
          resolvedBy: 'sysadmin',
        }),
      ],
      rows: [],
    },
    {
      match: /INSERT INTO audit_logs/,
      values: [
        actor.staff_id,
        actor.username,
        actor.role,
        'queue.ticket.expired_by_admin',
        'queue_tickets',
        ticketId,
        JSON.stringify({
          queueNumber: 3,
          businessDate: '2026-12-05',
          windowNumber: 1,
          reason: 'Cashier confirmed customer did not return.',
          resolvedBy: 'sysadmin',
        }),
      ],
      rows: [],
    },
  ])
  const events = []

  assert.deepEqual(await expirePriorDayServingTicket({
    database,
    actor,
    ticketId,
    reason: 'Cashier confirmed customer did not return.',
    publicEvent: (event, payload) => events.push({ event, payload }),
  }), {
    ticketId,
    ticketNumber: '003',
    businessDate: '2026-12-05',
    status: 'expired',
    windowNumber: 1,
  })
  assert.equal(database.calls.at(-1).sql, 'COMMIT')
  assert.deepEqual(events, [{
    event: 'ticket:expired',
    payload: {
      ticketId,
      ticketNumber: '003',
      businessDate: '2026-12-05',
      status: 'expired',
      windowNumber: 1,
    },
  }])
  assert.equal(database.responses.length, 0)
})

test('admin cannot expire a ticket from the current business date', async () => {
  const database = new ScriptedDatabase([
    {
      match: /FOR UPDATE OF q/,
      rows: [{
        id: 'ticket-today',
        business_date: '2026-12-06',
        queue_number: 3,
        status: 'serving',
        window_id: 'window-1',
        window_number: 1,
      }],
    },
    {
      match: /business_date < \(NOW\(\) AT TIME ZONE 'Asia\/Manila'\)::date/,
      rows: [],
    },
  ])

  await assert.rejects(
    expirePriorDayServingTicket({
      database,
      actor: { staff_id: 'admin-id', username: 'sysadmin', role: 'system_admin' },
      ticketId: 'ticket-today',
      reason: 'Reviewed with cashier.',
    }),
    (error) => error.status === 409
      && error.message === 'Only prior-business-date tickets can be resolved',
  )
  assert.equal(database.calls.at(-1).sql, 'ROLLBACK')
  assert.equal(
    database.calls.some(({ sql }) => sql.includes('INSERT INTO queue_history')),
    false,
  )
  assert.equal(
    database.calls.some(({ sql }) => sql.includes('INSERT INTO audit_logs')),
    false,
  )
})
