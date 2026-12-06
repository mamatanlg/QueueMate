import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import {
  callNext,
  finishCurrentTicket,
  getCashierWindow,
  getCurrentCallNotificationStatus,
  getDailyCashierSummary,
  getPublicQueue,
  getTicketStatus,
  getWaitingQueue,
  issueTicket,
  setWindowAvailability,
} from '../src/services/queue-service.js'

class ScriptedDatabase {
  constructor(responses) {
    this.responses = [...responses]
    this.calls = []
    this.client = {
      query: async (sql, values = []) => this.runQuery(sql, values),
      release: () => {},
    }
  }

  async runQuery(sql, values = []) {
    this.calls.push({ sql, values })
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] }
    if (sql.includes('INSERT INTO audit_logs')) return { rows: [] }
    const response = this.responses.shift()
    assert.ok(response, `Unexpected query: ${sql}`)
    if (response.match) assert.match(sql, response.match)
    if (response.values) assert.deepEqual(values, response.values)
    if (response.error) throw response.error
    return { rows: response.rows ?? [] }
  }

  async connect() {
    return this.client
  }

  assertDone() {
    assert.equal(this.responses.length, 0)
  }
}

class ConcurrentQueueDatabase {
  constructor() {
    this.windows = new Map([
      ['window-2', { id: 'window-2', window_number: 2 }],
      ['window-3', { id: 'window-3', window_number: 3 }],
    ])
    this.tickets = [
      { id: 'ticket-1', business_date: '2026-11-13', queue_number: 1, status: 'waiting' },
      { id: 'ticket-2', business_date: '2026-11-13', queue_number: 2, status: 'waiting' },
    ]
    this.queueLock = Promise.resolve()
  }

  async connect() {
    const client = {
      releaseQueueLock: null,
      release: () => {},
      query: async (sql, values = []) => {
        if (sql === 'BEGIN') return { rows: [] }
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          client.releaseQueueLock?.()
          client.releaseQueueLock = null
          return { rows: [] }
        }
        if (sql.includes('INSERT INTO audit_logs')) return { rows: [] }
        if (sql.includes("details->>'idempotencyKey'")) return { rows: [] }
        if (sql.includes('FROM staff') && sql.includes("role = 'cashier'")) {
          const staffId = values[0]
          return {
            rows: [{
              id: staffId,
              is_active: true,
              assigned_window_id: staffId === 'staff-2' ? 'window-2' : 'window-3',
            }],
          }
        }
        if (sql.includes('FROM cashier_windows')) {
          const window = this.windows.get(values[0])
          return { rows: [{ ...window, availability_status: 'available' }] }
        }
        if (sql.includes('FROM queue_tickets')
          && sql.includes("status = 'serving'")
          && sql.includes('FOR UPDATE')) {
          return {
            rows: this.tickets
              .filter((ticket) => (
                ticket.window_id === values[0]
                && ticket.status === 'serving'
                && ticket.business_date === '2026-11-13'
              ))
              .map((ticket) => ({ id: ticket.id })),
          }
        }
        if (sql.includes('FOR UPDATE OF q')) {
          let unlock
          const previous = this.queueLock
          this.queueLock = new Promise((resolve) => { unlock = resolve })
          await previous
          client.releaseQueueLock = unlock
          const ticket = this.tickets.find((item) => (
            item.status === 'waiting' && item.business_date === '2026-11-13'
          ))
          return { rows: ticket ? [{ ...ticket, transaction_type: 'SOA' }] : [] }
        }
        if (sql.includes("SET status = 'serving'")) {
          const ticket = this.tickets.find((item) => item.id === values[0])
          Object.assign(ticket, { status: 'serving', window_id: values[1] })
          return { rows: [] }
        }
        if (sql.includes('INSERT INTO queue_history')) {
          return { rows: [{ id: randomUUID() }] }
        }
        if (sql.includes("VALUES ($1, 'called')")) {
          return { rows: [{ id: 'called-notification' }] }
        }
        if (sql.includes('queue_number = $2')) return { rows: [] }
        return { rows: [] }
      },
    }
    return client
  }
}

function cashierAuth() {
  return {
    staff_id: randomUUID(),
    assigned_window_id: randomUUID(),
  }
}

function cashierLockResponse(auth) {
  return {
    match: /FROM staff[\s\S]*role = 'cashier'[\s\S]*FOR UPDATE/,
    values: [auth.staff_id],
    rows: [{
      id: auth.staff_id,
      is_active: true,
      assigned_window_id: auth.assigned_window_id,
    }],
  }
}

test('ticket issuance increments the Manila daily counter and stores only a token hash', async () => {
  const database = new ScriptedDatabase([
    { match: /FROM transaction_types/, rows: [{ id: randomUUID(), name: 'SOA' }] },
    { match: /Asia\/Manila/, rows: [{ business_date: '2026-11-13' }] },
    {
      match: /FROM daily_queue_entry_codes/,
      values: ['2026-11-13'],
      rows: [{ code: 'A1B2C3' }],
    },
    { match: /ON CONFLICT \(business_date\)/, rows: [{ last_number: 1 }] },
    {
      match: /INSERT INTO queue_tickets/,
      rows: [{
        id: randomUUID(),
        business_date: '2026-11-13',
        queue_number: 1,
        issued_at: '2026-11-13T00:00:00.000Z',
        status: 'waiting',
      }],
    },
    { match: /INSERT INTO queue_history/ },
    { match: /ROW_NUMBER\(\) OVER[\s\S]*near_turn_offset/, rows: [] },
  ])
  const events = []
  const response = await issueTicket({
    database,
    transactionType: 'SOA',
    dailyCode: 'A1B2C3',
    publicEvent: (event, payload) => events.push({ event, payload }),
  })

  const ticketInsert = database.calls.find(({ sql }) => (
    sql.includes('INSERT INTO queue_tickets')
  ))
  const expectedHash = createHash('sha256')
    .update(response.ticketAccessToken)
    .digest('hex')

  assert.equal(response.ticketNumber, '001')
  assert.equal(response.transactionType, 'SOA')
  assert.match(response.ticketAccessToken, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(ticketInsert.values[3], expectedHash)
  assert.notEqual(ticketInsert.values[3], response.ticketAccessToken)
  const issuanceAudit = database.calls.find(({ sql }) => sql.includes('INSERT INTO audit_logs'))
  assert.equal(issuanceAudit.values[3], 'queue.ticket.issued')
  assert.equal(issuanceAudit.values[0], null)
  assert.equal(JSON.stringify(issuanceAudit.values).includes(response.ticketAccessToken), false)
  assert.equal(events[0].event, 'ticket:issued')
  assert.equal('ticketAccessToken' in events[0].payload, false)
  assert.match(
    database.calls.find(({ sql }) => sql.includes('ON CONFLICT (business_date)')).sql,
    /last_number = daily_queue_counters\.last_number \+ 1/,
  )
  database.assertDone()
})

test('a newly issued ticket already inside the configured threshold gets one near-turn event', async () => {
  const database = new ScriptedDatabase([
    { match: /FROM transaction_types/, rows: [{ id: 'soa-type', name: 'SOA' }] },
    { match: /Asia\/Manila/, rows: [{ business_date: '2026-11-13' }] },
    {
      match: /FROM daily_queue_entry_codes/,
      values: ['2026-11-13'],
      rows: [{ code: 'A1B2C3' }],
    },
    { match: /ON CONFLICT \(business_date\)/, rows: [{ last_number: 1 }] },
    {
      match: /INSERT INTO queue_tickets/,
      rows: [{
        id: 'new-ticket',
        business_date: '2026-11-13',
        queue_number: 1,
        issued_at: '2026-11-13T00:00:00.000Z',
        status: 'waiting',
      }],
    },
    { match: /INSERT INTO queue_history/ },
    {
      match: /ROW_NUMBER\(\) OVER[\s\S]*near_turn_offset/,
      values: ['2026-11-13'],
      rows: [{ id: 'new-ticket', queue_number: 1 }],
    },
    {
      match: /INSERT INTO notifications[\s\S]*'near_turn'/,
      values: ['new-ticket'],
      rows: [{ id: 'new-near-turn' }],
    },
  ])
  const events = []
  const issued = await issueTicket({
    database,
    transactionType: 'SOA',
    dailyCode: 'A1B2C3',
    publicEvent: (event, payload) => events.push({ event, payload }),
  })

  assert.equal(issued.ticketNumber, '001')
  assert.deepEqual(events.map(({ event }) => event), [
    'ticket:issued',
    'notification:created',
  ])
  assert.deepEqual(events[1].payload, {
    ticketNumber: '001',
    alertType: 'near_turn',
  })
  assert.equal('notifications' in issued, false)
  database.assertDone()
})

test('ticket status requires its access token and hides the window until called', async () => {
  const ticketId = randomUUID()
  const accessToken = 'a'.repeat(43)
  let queryValues
  let query
  const database = {
    async query(sql, values) {
      query = sql
      queryValues = values
      return {
        rows: [{
          business_date: '2026-11-13',
          queue_number: 1,
          status: 'waiting',
          issued_at: '2026-11-13T00:00:00.000Z',
          called_at: null,
          completed_at: null,
          skipped_at: null,
          transaction_type: 'SOA',
          window_number: null,
          queue_position: 1,
          near_turn_offset: 5,
        }],
      }
    },
  }
  const response = await getTicketStatus({ database, ticketId, accessToken })

  assert.equal(queryValues[0], ticketId)
  assert.equal(
    queryValues[1],
    createHash('sha256').update(accessToken).digest('hex'),
  )
  assert.equal('windowNumber' in response, false)
  assert.equal(response.ticketNumber, '001')
  assert.equal(response.queuePosition, 1)
  assert.equal(response.nearTurnOffset, 5)
  assert.match(query, /waiting\.status = 'waiting'/)
  assert.match(query, /waiting\.queue_number <= q\.queue_number/)
  assert.match(query, /setting_key = 'near_turn_offset'/)
})

test('serving ticket status returns the stable ID of its latest call attempt', async () => {
  const database = {
    async query(sql) {
      assert.match(sql, /FROM queue_history/)
      assert.match(sql, /ORDER BY created_at DESC, id DESC/)
      return {
        rows: [{
          business_date: '2026-11-13',
          queue_number: 1,
          status: 'serving',
          issued_at: '2026-11-13T00:00:00.000Z',
          called_at: '2026-11-13T00:05:00.000Z',
          completed_at: null,
          skipped_at: null,
          transaction_type: 'SOA',
          window_number: 2,
          queue_position: null,
          near_turn_offset: 5,
          call_id: 'call-history-id-2',
          call_attempt: 2,
        }],
      }
    },
  }

  const ticket = await getTicketStatus({
    database,
    ticketId: randomUUID(),
    accessToken: 'a'.repeat(43),
  })

  assert.equal(ticket.callId, 'call-history-id-2')
  assert.equal(ticket.callAttempt, 2)
})

test('public waiting counts and window current tickets are scoped to the Manila business date', async () => {
  const queryCalls = []
  const database = {
    async query(sql) {
      queryCalls.push(sql)
      return {
        rows: [{
          business_date: '2026-11-13',
          latest_number: 2,
          waiting_count: 1,
          windows: [{
            windowNumber: 1,
            status: 'available',
            currentTicketNumber: null,
          }],
        }],
      }
    },
  }

  const response = await getPublicQueue({ database })

  assert.equal(response.waitingCount, 1)
  assert.equal(response.windows[0].currentTicketNumber, null)
  assert.match(queryCalls[0], /business_date = \(SELECT day FROM business_day\)/)
  assert.match(queryCalls[0], /q\.business_date = \(SELECT day FROM business_day\)/)
})

test('cashier waiting queue is scoped to the Manila business date', async () => {
  let query
  const database = {
    async query(sql) {
      query = sql
      return {
        rows: [{
          business_date: '2026-11-13',
          queue_number: 2,
          transaction_type: 'SOA',
          issued_at: '2026-11-13T00:00:00.000Z',
        }],
      }
    },
  }

  const response = await getWaitingQueue({ database })

  assert.equal(response.length, 1)
  assert.equal(response[0].ticketNumber, '002')
  assert.match(query, /business_date = \(SELECT day FROM business_day\)/)
  assert.match(query, /ORDER BY q\.queue_number/)
})

test('cashier window ignores a prior-day serving ticket and returns Manila date strings', async () => {
  const auth = {
    username: 'cashier1',
    display_name: 'Cashier One',
    assigned_window_id: 'window-1',
  }
  const database = {
    async query(sql) {
      assert.match(sql, /Asia\/Manila/)
      assert.match(sql, /q\.business_date = \(SELECT day FROM business_day\)/)
      assert.match(sql, /\(SELECT day FROM business_day\)::text AS business_date/)
      return {
        rows: [{
          business_date: '2026-11-13',
          window_number: 1,
          window_name: 'Window 1',
          availability_status: 'available',
          current_queue_number: null,
          current_ticket_business_date: null,
          current_transaction_type: null,
        }],
      }
    },
  }

  const response = await getCashierWindow({ database, auth })

  assert.equal(response.window.businessDate, '2026-11-13')
  assert.equal(response.window.currentTicketBusinessDate, null)
})

test('cashier daily summary separates completed, skipped, and called tickets by Manila date', async () => {
  let query
  const database = {
    async query(sql) {
      query = sql
      return {
        rows: [{
          business_date: '2026-11-13',
          completed_count: 2,
          skipped_count: 1,
          called_count: 4,
        }],
      }
    },
  }

  assert.deepEqual(await getDailyCashierSummary({ database }), {
    businessDate: '2026-11-13',
    completedCount: 2,
    skippedCount: 1,
    calledCount: 4,
  })
  assert.match(query, /NOW\(\) AT TIME ZONE 'Asia\/Manila'/)
  assert.match(query, /status = 'completed'/)
  assert.match(query, /status = 'skipped'/)
  assert.match(query, /called_at IS NOT NULL/)
})

test('phone notification status uses per-device receipts and identifies every delivery state', async () => {
  const auth = { assigned_window_id: 'window-2' }
  const cases = [
    {
      expected: 'no_registered_device',
      row: {
        attempt_count: 1,
        registered_device_count: 0,
        delivery_count: 0,
        accepted_count: 0,
        receipt_confirmed_count: 0,
        failed_count: 0,
        pending_count: 0,
      },
    },
    {
      expected: 'pending',
      row: {
        attempt_count: 1,
        registered_device_count: 1,
        delivery_count: 1,
        accepted_count: 0,
        receipt_confirmed_count: 0,
        failed_count: 0,
        pending_count: 1,
      },
    },
    {
      expected: 'accepted_by_provider',
      row: {
        attempt_count: 2,
        registered_device_count: 1,
        delivery_count: 1,
        accepted_count: 1,
        receipt_confirmed_count: 0,
        failed_count: 0,
        pending_count: 0,
      },
    },
    {
      expected: 'receipt_confirmed',
      row: {
        attempt_count: 3,
        registered_device_count: 1,
        delivery_count: 1,
        accepted_count: 0,
        receipt_confirmed_count: 1,
        failed_count: 0,
        pending_count: 0,
      },
    },
    {
      expected: 'failed',
      row: {
        attempt_count: 1,
        registered_device_count: 0,
        delivery_count: 1,
        accepted_count: 0,
        receipt_confirmed_count: 0,
        failed_count: 1,
        pending_count: 0,
      },
    },
  ]

  for (const { expected, row } of cases) {
    let query
    const database = {
      async query(sql, values) {
        query = sql
        assert.deepEqual(values, [auth.assigned_window_id])
        return { rows: [{ ticket_id: 'ticket-1', ...row }] }
      },
    }

    const status = await getCurrentCallNotificationStatus({ database, auth })
    assert.equal(status.status, expected)
    assert.match(query, /business_date = \(NOW\(\) AT TIME ZONE 'Asia\/Manila'\)::date/)
    assert.match(query, /notification_push_deliveries/)
    assert.match(query, /delivery_status = 'delivered'/)
    assert.doesNotMatch(query, /notification\.delivery_status/)
  }
})

test('phone notification status is absent without a current ticket or assigned window', async () => {
  const database = {
    async query() {
      return { rows: [] }
    },
  }
  assert.equal(await getCurrentCallNotificationStatus({
    database,
    auth: { assigned_window_id: 'window-2' },
  }), null)
  assert.equal(await getCurrentCallNotificationStatus({
    database,
    auth: { assigned_window_id: null },
  }), null)
})

test('call next alerts tickets within the configured waiting-position threshold', async () => {
  const auth = cashierAuth()
  const windowId = auth.assigned_window_id
  const ticketId = randomUUID()
  const targetTicketId = randomUUID()
  const database = new ScriptedDatabase([
    cashierLockResponse(auth),
    { match: /FROM cashier_windows[\s\S]*FOR UPDATE/, rows: [{
      id: windowId,
      window_number: 2,
      availability_status: 'available',
    }] },
    { match: /details->>'idempotencyKey'/, rows: [] },
    { match: /status = 'serving'[\s\S]*FOR UPDATE/ },
    {
      match: /business_date = \(NOW\(\) AT TIME ZONE 'Asia\/Manila'\)::date[\s\S]*ORDER BY q\.queue_number[\s\S]*FOR UPDATE OF q/,
      rows: [{
      id: ticketId,
      business_date: '2026-11-13',
      queue_number: 5,
      transaction_type: 'Payment',
      }],
    },
    { match: /SET status = 'serving'/ },
    { match: /INSERT INTO queue_history/, rows: [{ id: 'initial-call-id' }] },
    { match: /VALUES \(\$1, 'called'\)/, rows: [{ id: randomUUID() }] },
    {
      match: /ROW_NUMBER\(\) OVER[\s\S]*near_turn_offset/,
      values: ['2026-11-13'],
      rows: [{
        id: targetTicketId,
        queue_number: 10,
      }],
    },
    { match: /VALUES \(\$1, 'near_turn'\)/, rows: [{ id: randomUUID() }] },
  ])
  const events = []
  const response = await callNext({
    database,
    auth,
    publicEvent: (event, payload) => events.push({ event, payload }),
  })

  assert.deepEqual(response, {
    ticketNumber: '005',
    transactionType: 'Payment',
    businessDate: '2026-11-13',
    status: 'serving',
    windowNumber: 2,
    callAttempt: 1,
    callId: 'initial-call-id',
  })
  const nextQuery = database.calls.find(({ sql }) => sql.includes('FOR UPDATE OF q'))
  assert.match(nextQuery.sql, /LIMIT 1\s+FOR UPDATE OF q/)
  assert.doesNotMatch(nextQuery.sql, /SKIP LOCKED/)
  const nearTurnQuery = database.calls.find(({ sql }) => sql.includes('ROW_NUMBER() OVER'))
  assert.match(nearTurnQuery.sql, /near_turn_offset/)
  assert.match(nearTurnQuery.sql, /queue_position <= settings\.near_turn_offset/)
  assert.deepEqual(events.map(({ event }) => event), [
    'ticket:called',
    'notification:created',
    'notification:created',
  ])
  assert.deepEqual(events.slice(1).map(({ payload }) => payload), [
    { ticketNumber: '005', alertType: 'called' },
    { ticketNumber: '010', alertType: 'near_turn' },
  ])
  assert.equal(events[0].payload.ticketId, ticketId)
  assert.equal(events[0].payload.callId, 'initial-call-id')
  assert.equal(events[0].payload.callAttempt, 1)
  assert.equal(
    events.some(({ payload }) => 'ticketAccessToken' in payload),
    false,
  )
  const callAudit = database.calls.find(({ sql }) => sql.includes('INSERT INTO audit_logs'))
  assert.equal(callAudit.values[0], auth.staff_id)
  assert.equal(callAudit.values[3], 'queue.ticket.called')
  database.assertDone()
})

test('call next selects only tickets from the current Manila business date', async () => {
  const database = new ConcurrentQueueDatabase()
  database.tickets.unshift({
    id: 'yesterday-ticket',
    business_date: '2026-11-12',
    queue_number: 99,
    status: 'serving',
    window_id: 'window-2',
  })

  const result = await callNext({
    database,
    auth: { staff_id: 'staff-2', assigned_window_id: 'window-2' },
  })

  assert.equal(result.businessDate, '2026-11-13')
  assert.equal(result.ticketNumber, '001')
  assert.equal(
    database.tickets.find(({ id }) => id === 'yesterday-ticket').status,
    'serving',
  )
  assert.equal(
    database.tickets.find(({ id }) => id === 'yesterday-ticket').window_id,
    'window-2',
  )
})

test('concurrent cashiers receive distinct tickets in oldest-first order', async () => {
  const database = new ConcurrentQueueDatabase()
  const [first, second] = await Promise.all([
    callNext({
      database,
      auth: { staff_id: 'staff-2', assigned_window_id: 'window-2' },
    }),
    callNext({
      database,
      auth: { staff_id: 'staff-3', assigned_window_id: 'window-3' },
    }),
  ])

  assert.deepEqual(
    [first.ticketNumber, second.ticketNumber].sort(),
    ['001', '002'],
  )
  assert.notEqual(first.ticketNumber, second.ticketNumber)
  assert.deepEqual(
    database.tickets.map((ticket) => ticket.status),
    ['serving', 'serving'],
  )
})

test('a cashier cannot call another ticket while their window has a serving ticket', async () => {
  const auth = cashierAuth()
  const database = new ScriptedDatabase([
    cashierLockResponse(auth),
    { rows: [{
      id: auth.assigned_window_id,
      window_number: 1,
      availability_status: 'available',
    }] },
    { match: /details->>'idempotencyKey'/, rows: [] },
    { rows: [{ id: randomUUID() }] },
  ])

  await assert.rejects(
    callNext({ database, auth }),
    (error) => error.status === 409
      && error.message === 'Complete or skip the current ticket first',
  )
  assert.equal(database.calls.at(-1).sql, 'ROLLBACK')
  database.assertDone()
})

test('a prior-business-date serving ticket is not selected for cashier completion', async () => {
  const auth = cashierAuth()
  const database = new ScriptedDatabase([
    cashierLockResponse(auth),
    { rows: [{ id: auth.assigned_window_id, window_number: 4 }] },
    {
      match: /business_date = \(NOW\(\) AT TIME ZONE 'Asia\/Manila'\)::date/,
      rows: [],
    },
  ])

  await assert.rejects(
    finishCurrentTicket({ database, auth, action: 'completed' }),
    (error) => error.status === 409 && error.message === 'There is no current ticket',
  )
  assert.doesNotMatch(database.calls.at(-2).sql, /SET status = \$2/)
  assert.equal(
    database.calls.some(({ sql }) => /SET status = \$2/.test(sql)),
    false,
  )
  assert.equal(database.calls.at(-1).sql, 'ROLLBACK')
  database.assertDone()
})

test('an unavailable cashier window cannot claim a waiting ticket', async () => {
  const auth = cashierAuth()
  const database = new ScriptedDatabase([
    cashierLockResponse(auth),
    { rows: [{
      id: auth.assigned_window_id,
      window_number: 3,
      availability_status: 'unavailable',
    }] },
    { match: /details->>'idempotencyKey'/, rows: [] },
  ])

  await assert.rejects(
    callNext({ database, auth }),
    (error) => error.status === 409 && error.message === 'Window is unavailable',
  )
  assert.equal(database.calls.at(-1).sql, 'ROLLBACK')
  database.assertDone()
})

test('skipping completes only the assigned window current ticket and creates no near-turn alert', async () => {
  const auth = cashierAuth()
  const ticketId = randomUUID()
  const database = new ScriptedDatabase([
    cashierLockResponse(auth),
    { rows: [{ id: auth.assigned_window_id, window_number: 4 }] },
    { rows: [{
      id: ticketId,
      business_date: '2026-11-13',
      queue_number: 5,
      current_business_date: '2026-11-13',
    }] },
    { match: /COUNT\(\*\)::integer AS call_attempts/, rows: [{ call_attempts: 3 }] },
    { match: /FROM ticket_push_subscriptions/, rows: [] },
    { match: /skipped_at = NOW\(\)/, values: [ticketId, 'skipped'] },
    { match: /'serving', \$4, \$5::jsonb/ },
  ])
  const events = []
  const response = await finishCurrentTicket({
    database,
    auth,
    action: 'skipped',
    publicEvent: (event, payload) => events.push({ event, payload }),
  })

  assert.equal(response.status, 'skipped')
  assert.equal(response.windowNumber, 4)
  const audit = database.calls.find(({ sql }) => sql.includes('INSERT INTO audit_logs'))
  assert.equal(audit.values[3], 'queue.ticket.skipped')
  assert.deepEqual(events.map(({ event }) => event), ['ticket:skipped'])
  assert.equal(database.calls.some(({ sql }) => sql.includes('INSERT INTO notifications')), false)
  assert.equal(
    database.calls.find(({ sql }) => /'serving', \$4, \$5::jsonb/.test(sql)).values[0],
    ticketId,
  )
  database.assertDone()
})

test('completing a current ticket records completion and emits the public event', async () => {
  const auth = cashierAuth()
  const ticketId = randomUUID()
  const database = new ScriptedDatabase([
    cashierLockResponse(auth),
    { rows: [{ id: auth.assigned_window_id, window_number: 1 }] },
    { rows: [{
      id: ticketId,
      business_date: '2026-11-13',
      queue_number: 2,
      current_business_date: '2026-11-13',
    }] },
    { match: /FROM ticket_push_subscriptions/, rows: [] },
    { match: /completed_at = NOW\(\)/ },
    { match: /'serving', \$4, \$5::jsonb/ },
  ])
  const events = []
  const response = await finishCurrentTicket({
    database,
    auth,
    action: 'completed',
    publicEvent: (event, payload) => events.push({ event, payload }),
  })

  assert.equal(response.status, 'completed')
  assert.equal(events[0].event, 'ticket:completed')
  const audit = database.calls.find(({ sql }) => sql.includes('INSERT INTO audit_logs'))
  assert.equal(audit.values[3], 'queue.ticket.completed')
  database.assertDone()
})

test('window availability updates use the session-bound assigned window', async () => {
  const auth = cashierAuth()
  const database = new ScriptedDatabase([
    cashierLockResponse(auth),
    { rows: [{
      id: auth.assigned_window_id,
      window_number: 2,
      availability_status: 'unavailable',
    }] },
    { match: /SET availability_status = \$2/, values: [auth.assigned_window_id, 'available'], rows: [{
      window_number: 2,
      availability_status: 'available',
    }] },
  ])
  const events = []
  const response = await setWindowAvailability({
    database,
    auth,
    availabilityStatus: 'available',
    publicEvent: (event, payload) => events.push({ event, payload }),
  })

  assert.deepEqual(response, { windowNumber: 2, status: 'available' })
  assert.deepEqual(events, [{
    event: 'window:updated',
    payload: { windowNumber: 2, status: 'available' },
  }])
  const audit = database.calls.find(({ sql }) => sql.includes('INSERT INTO audit_logs'))
  assert.equal(audit.values[0], auth.staff_id)
  assert.equal(audit.values[3], 'window.availability.changed')
  database.assertDone()
})
