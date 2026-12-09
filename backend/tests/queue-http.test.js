import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID, createHash } from 'node:crypto'
import test from 'node:test'
import bcrypt from 'bcrypt'
import { createApp } from '../src/app.js'

const sessionSecret = 'isolated-queue-http-test-secret-at-least-32-bytes'
const cashierPassword = 'queue-http-password-12'
const cashierPasswordHash = await bcrypt.hash(cashierPassword, 4)
const businessDate = '2026-11-13'

class QueueHttpDatabase {
  constructor({
    tickets = [],
    availabilityStatus = 'available',
    assignedWindowId = 'window-2',
    nearTurnOffset = 5,
    dailyCodes = new Map(),
    callCooldownSeconds = 0,
  } = {}) {
    this.staff = {
      id: randomUUID(),
      username: 'cashier2',
      password_hash: cashierPasswordHash,
      display_name: 'Cashier Two',
      role: 'cashier',
      is_active: true,
      assigned_window_id: assignedWindowId,
      window_number: 2,
      window_name: 'Window 2',
    }
    this.window = {
      id: 'window-2',
      window_number: 2,
      window_name: 'Window 2',
      is_active: true,
      availability_status: availabilityStatus,
    }
    this.sessions = new Map()
    this.ticketCounter = 0
    this.nearTurnOffset = nearTurnOffset
    this.tickets = tickets.map((ticket) => ({ ...ticket }))
    this.notifications = []
    this.calls = []
    this.callHistory = []
    this.dailyCodes = new Map(dailyCodes)
    this.callCooldownSeconds = callCooldownSeconds
  }

  async query(sql, values = []) {
    this.calls.push({ sql, values })

    if (sql.includes('AS registered_device_count')) return { rows: [] }

    if (sql.includes('AS completed_count') && sql.includes('AS called_count')) {
      const currentTickets = this.tickets.filter(
        (ticket) => ticket.business_date === businessDate,
      )
      return {
        rows: [{
          business_date: businessDate,
          completed_count: currentTickets.filter(({ status }) => status === 'completed').length,
          skipped_count: currentTickets.filter(({ status }) => status === 'skipped').length,
          called_count: currentTickets.filter(({ called_at }) => Boolean(called_at)).length,
        }],
      }
    }

    if (sql.includes('AS expires_at')) {
      return {
        rows: [{
          business_date: businessDate,
          expires_at: '2026-11-13T16:00:00.000Z',
        }],
      }
    }
    if (sql.includes('INSERT INTO daily_queue_entry_codes')) {
      const [date, code] = values
      if (this.dailyCodes.has(date) || [...this.dailyCodes.values()].includes(code)) {
        return { rows: [] }
      }
      this.dailyCodes.set(date, code)
      return { rows: [{ code }] }
    }
    if (sql.includes('FROM daily_queue_entry_codes')) {
      const code = this.dailyCodes.get(values[0])
      return { rows: code ? [{ code }] : [] }
    }

    if (sql.includes('INSERT INTO audit_logs')) return { rows: [] }

    if (sql.includes('FROM staff s') && sql.includes('LEFT JOIN cashier_windows')) {
      return {
        rows: this.staff.is_active && values[0] === this.staff.username
          ? [{ ...this.staff }]
          : [],
      }
    }

    if (sql.includes('SELECT w.id, w.window_number, w.window_name')
      && sql.includes('NOT EXISTS')) {
      const occupied = this.staff.is_active
        && this.staff.assigned_window_id === this.window.id
      return {
        rows: this.window.is_active
          && this.window.availability_status === 'available'
          && !occupied
          ? [{
            id: this.window.id,
            window_number: this.window.window_number,
            window_name: this.window.window_name,
          }]
          : [],
      }
    }
    if (sql.includes('WHERE w.id = $1 AND w.is_active = true')) {
      return values[0] === this.staff.assigned_window_id
        ? {
          rows: [{
            window_number: this.window.window_number,
            window_name: this.window.window_name,
            availability_status: this.window.availability_status,
            business_date: businessDate,
            current_queue_number: null,
            current_ticket_business_date: null,
            current_transaction_type: null,
          }],
        }
        : { rows: [] }
    }
    if (sql.includes('INSERT INTO auth_sessions')) {
      this.sessions.set(values[0], {
        staffId: values[1],
        expiresAt: values[2],
        revoked: false,
      })
      return { rows: [] }
    }
    if (sql.includes('FROM auth_sessions a')) {
      const session = this.sessions.get(values[0])
      return {
        rows: session
          && session.staffId === values[1]
          && !session.revoked
          && session.expiresAt > new Date()
          && this.staff.is_active
          ? [{
            staff_id: this.staff.id,
            username: this.staff.username,
            display_name: this.staff.display_name,
            role: this.staff.role,
            assigned_window_id: this.staff.assigned_window_id,
            window_number: this.staff.window_number,
            window_name: this.staff.window_name,
            availability_status: this.window.availability_status,
          }]
          : [],
      }
    }
    if (sql.includes('WHERE q.id = $1 AND q.ticket_token_hash = $2')) {
      const ticket = this.tickets.find((item) => (
        item.id === values[0] && item.ticket_token_hash === values[1]
      ))
      return {
        rows: ticket
          ? [{
            business_date: ticket.business_date,
            queue_number: ticket.queue_number,
            status: ticket.status,
            issued_at: ticket.issued_at,
            called_at: ticket.called_at ?? null,
            completed_at: ticket.completed_at ?? null,
            skipped_at: ticket.skipped_at ?? null,
            transaction_type: ticket.transaction_type,
            window_number: ticket.window_id ? this.window.window_number : null,
            queue_position: ticket.status === 'waiting'
              ? this.tickets.filter((waitingTicket) => (
                waitingTicket.business_date === ticket.business_date
                && waitingTicket.status === 'waiting'
                && waitingTicket.queue_number <= ticket.queue_number
              )).length
              : null,
            near_turn_offset: 5,
          }]
          : [],
      }
    }

    throw new Error(`Unexpected database query: ${sql}`)
  }

  async connect() {
    return {
      query: async (sql, values = []) => this.runTransactionQuery(sql, values),
      release() {},
    }
  }

  async runTransactionQuery(sql, values = []) {
    this.calls.push({ sql, values })
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] }
    if (sql.includes('INSERT INTO audit_logs')) return { rows: [] }

    if (sql.includes('FROM staff') && sql.includes('FOR UPDATE')
      && sql.includes("role = 'cashier'")) {
      return this.staff.is_active && values[0] === this.staff.id
        ? {
          rows: [{
            id: this.staff.id,
            username: this.staff.username,
            is_active: this.staff.is_active,
            assigned_window_id: this.staff.assigned_window_id,
          }],
        }
        : { rows: [] }
    }

    if (sql.includes('FROM transaction_types')) {
      const knownTypes = new Map([
        ['SOA', 'type-soa'],
        ['Payment', 'type-payment'],
      ])
      const name = values[0]
      return knownTypes.has(name)
        ? { rows: [{ id: knownTypes.get(name), name }] }
        : { rows: [] }
    }
    if (sql.includes('AS expires_at')) {
      return {
        rows: [{
          business_date: businessDate,
          expires_at: '2026-11-13T16:00:00.000Z',
        }],
      }
    }
    if (sql.includes('INSERT INTO daily_queue_entry_codes')) {
      const [date, code] = values
      if (this.dailyCodes.has(date) || [...this.dailyCodes.values()].includes(code)) {
        return { rows: [] }
      }
      this.dailyCodes.set(date, code)
      return { rows: [{ code }] }
    }
    if (sql.includes('FROM daily_queue_entry_codes')) {
      const code = this.dailyCodes.get(values[0])
      return { rows: code ? [{ code }] : [] }
    }
    if (sql.includes('INSERT INTO daily_queue_counters')) {
      this.ticketCounter += 1
      return { rows: [{ last_number: this.ticketCounter }] }
    }
    if (sql.includes('INSERT INTO queue_tickets')) {
      const [date, number, _typeId, tokenHash] = values
      const typeById = new Map([
        ['type-soa', 'SOA'],
        ['type-payment', 'Payment'],
      ])
      const ticket = {
        id: randomUUID(),
        business_date: date,
        queue_number: number,
        transaction_type: typeById.get(_typeId),
        ticket_token_hash: tokenHash,
        issued_at: new Date().toISOString(),
        status: 'waiting',
        window_id: null,
      }
      this.tickets.push(ticket)
      return {
        rows: [{
          id: ticket.id,
          business_date: ticket.business_date,
          queue_number: ticket.queue_number,
          issued_at: ticket.issued_at,
          status: ticket.status,
        }],
      }
    }
    if (sql.includes('INSERT INTO queue_history')) {
      if (sql.includes("'called'")) {
        const history = {
          id: randomUUID(),
          ticketId: values[0],
          staffId: values[1],
          windowId: values[2],
          details: JSON.parse(values[3]),
          createdAt: Date.now(),
        }
        this.callHistory.push(history)
        return { rows: [{ id: history.id }] }
      }
      return { rows: [] }
    }
    if (sql.includes('WITH settings AS') && sql.includes('waiting_positions')) {
      const waiting = this.tickets
        .filter((ticket) => (
          ticket.business_date === values[0] && ticket.status === 'waiting'
        ))
        .sort((left, right) => left.queue_number - right.queue_number)
        .slice(0, this.nearTurnOffset)
      return {
        rows: waiting.map(({ id, queue_number }) => ({ id, queue_number })),
      }
    }
    if (sql.includes("VALUES ($1, 'near_turn')")) {
      const alreadyExists = this.notifications.some((notification) => (
        notification.ticket_id === values[0]
        && notification.alert_type === 'near_turn'
      ))
      if (alreadyExists) return { rows: [] }
      this.notifications.push({ ticket_id: values[0], alert_type: 'near_turn' })
      return { rows: [{ id: randomUUID() }] }
    }

    if (sql.includes('FROM cashier_windows') && sql.includes('FOR UPDATE')) {
      const ids = Array.isArray(values[0]) ? values[0] : [values[0]]
      return ids.includes(this.window.id) && this.window.is_active
        ? { rows: [{
          id: this.window.id,
          window_number: this.window.window_number,
          window_name: this.window.window_name,
          is_active: this.window.is_active,
          availability_status: this.window.availability_status,
        }] }
        : { rows: [] }
    }
    if (sql.includes("details->>'legacyCallOperation'")) {
      const operation = sql.includes("'queue_next'")
        ? 'queue_next'
        : 'repeat_current'
      const [staffId, windowId, ticketId] = values
      const history = this.callHistory.find((item) => (
        item.staffId === staffId
        && item.windowId === windowId
        && item.ticketId === (ticketId ?? item.ticketId)
        && item.details.legacyCallOperation === operation
        && Date.now() - item.createdAt < 5000
      ))
      const ticket = history && this.tickets.find(({ id, status }) => (
        id === history.ticketId && status === 'serving'
      ))
      return {
        rows: history && ticket
          ? [{
            ticket_id: ticket.id,
            call_id: history.id,
            call_attempt: history.details.callAttempt,
            queue_number: ticket.queue_number,
            business_date: ticket.business_date,
            transaction_type: ticket.transaction_type,
          }]
          : [],
      }
    }
    if (sql.includes("details->>'idempotencyKey'")) {
      if (sql.includes('WHERE ticket_id = $1')) {
        const history = this.callHistory.find((item) => (
          item.ticketId === values[0]
          && item.details.idempotencyKey === values[1]
        ))
        return {
          rows: history
            ? [{ id: history.id, call_attempt: history.details.callAttempt }]
            : [],
        }
      }
      const history = this.callHistory.find((item) => (
        item.staffId === values[0]
        && item.windowId === values[1]
        && item.details.idempotencyKey === values[2]
      ))
      const ticket = history && this.tickets.find(({ id }) => id === history.ticketId)
      return {
        rows: history && ticket
          ? [{
            ticket_id: ticket.id,
            call_id: history.id,
            call_attempt: history.details.callAttempt,
            queue_number: ticket.queue_number,
            business_date: ticket.business_date,
            transaction_type: ticket.transaction_type,
          }]
          : [],
      }
    }
    if (sql.includes('assigned_window_id = $1')) {
      const occupied = this.staff.is_active
        && this.staff.assigned_window_id === values[0]
        && this.staff.id !== values[1]
      return { rows: occupied ? [{ id: this.staff.id }] : [] }
    }
    if (/SELECT id\s+FROM queue_tickets/.test(sql)
      && sql.includes("status = 'serving'")) {
      return {
        rows: this.tickets
          .filter((ticket) => (
            ticket.window_id === values[0]
            && ticket.status === 'serving'
            && ticket.business_date === businessDate
          ))
          .map(({ id }) => ({ id })),
      }
    }
    if (sql.includes('UPDATE staff')
      && sql.includes('SET assigned_window_id = $2')) {
      this.staff.assigned_window_id = values[1]
      return { rows: [] }
    }
    if (sql.includes('UPDATE cashier_windows')
      && sql.includes('SET availability_status = $2')) {
      this.window.availability_status = values[1]
      return {
        rows: [{
          window_number: this.window.window_number,
          availability_status: this.window.availability_status,
        }],
      }
    }
    if (sql.includes('FOR UPDATE OF q') && !sql.includes("status = 'serving'")) {
      const ticket = this.tickets
        .filter((ticket) => (
          ticket.status === 'waiting' && ticket.business_date === businessDate
        ))
        .sort((left, right) => left.queue_number - right.queue_number)[0]
      return {
        rows: ticket
          ? [{
            id: ticket.id,
            business_date: ticket.business_date,
            queue_number: ticket.queue_number,
            status: ticket.status,
            transaction_type: ticket.transaction_type,
          }]
          : [],
      }
    }
    if (sql.includes("SET status = 'serving'")) {
      const ticket = this.tickets.find(({ id }) => id === values[0])
      Object.assign(ticket, {
        status: 'serving',
        window_id: values[1],
        called_at: new Date().toISOString(),
      })
      return { rows: [] }
    }
    if (sql.includes('UPDATE queue_tickets SET called_at = NOW()')) {
      return { rows: [] }
    }
    if (sql.includes("VALUES ($1, 'called')")) {
      const notification = { ticket_id: values[0], alert_type: 'called' }
      this.notifications.push(notification)
      return { rows: [{ id: randomUUID() }] }
    }
    if (sql.includes('WHERE business_date = $1 AND queue_number = $2')) {
      const ticket = this.tickets.find((item) => (
        item.business_date === values[0]
        && item.queue_number === values[1]
        && item.status === 'waiting'
      ))
      return { rows: ticket ? [{ id: ticket.id, queue_number: ticket.queue_number }] : [] }
    }
    if (sql.includes("VALUES ($1, 'near_turn')")) {
      const notification = { ticket_id: values[0], alert_type: 'near_turn' }
      this.notifications.push(notification)
      return { rows: [{ id: randomUUID() }] }
    }
    if (sql.includes('SELECT q.id, q.business_date::text AS business_date')
      && sql.includes("status = 'serving'")) {
      const ticket = this.tickets.find((item) => (
        item.window_id === values[0]
        && item.status === 'serving'
        && item.business_date === businessDate
      ))
      return {
        rows: ticket
          ? [{
            id: ticket.id,
            business_date: ticket.business_date,
            queue_number: ticket.queue_number,
            current_business_date: businessDate,
            transaction_type: ticket.transaction_type,
          }]
          : [],
      }
    }
    if (sql.includes('SELECT id, business_date::text AS business_date')
      && sql.includes("status = 'serving'")) {
      const ticket = this.tickets.find((item) => (
        item.window_id === values[0]
        && item.status === 'serving'
        && item.business_date === businessDate
      ))
      return {
        rows: ticket
          ? [{
            id: ticket.id,
            business_date: ticket.business_date,
            queue_number: ticket.queue_number,
            current_business_date: businessDate,
          }]
          : [],
      }
    }
    if (sql.includes('COUNT(*)::integer AS call_attempts')) {
      const callAttempts = this.callHistory.filter((item) => item.ticketId === values[0]).length
      return {
        rows: [{
          call_attempts: callAttempts,
          cooldown_seconds: this.callCooldownSeconds,
        }],
      }
    }
    if (sql.includes('FROM ticket_push_subscriptions')) return { rows: [] }
    if (sql.includes('INSERT INTO notifications')
      && sql.includes('VALUES ($1, $2)')) {
      const notification = { ticket_id: values[0], alert_type: values[1] }
      this.notifications.push(notification)
      return { rows: [{ id: randomUUID() }] }
    }
    if (/SET status = \$2, (?:completed_at|skipped_at) = NOW\(\)/.test(sql)) {
      const ticket = this.tickets.find(({ id }) => id === values[0])
      Object.assign(ticket, {
        status: values[1],
        [values[1] === 'completed' ? 'completed_at' : 'skipped_at']: new Date().toISOString(),
      })
      return { rows: [] }
    }

    throw new Error(`Unexpected transaction query: ${sql}`)
  }
}

async function createHttpFixture(t, database) {
  const app = createApp({ database, sessionSecret })
  const events = []
  app.set('io', {
    emit: (event, payload) => events.push({ event, payload }),
  })
  const server = createServer(app)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  }))

  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    events,
  }
}

async function requestJson(origin, path, { method = 'GET', token, body, ticketToken } = {}) {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(ticketToken ? { 'x-ticket-token': ticketToken } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return {
    status: response.status,
    body: response.status === 204 ? undefined : await response.json(),
  }
}

async function loginCashier(origin) {
  const response = await requestJson(origin, '/api/v1/auth/login', {
    method: 'POST',
    body: { username: 'cashier2', password: cashierPassword },
  })
  assert.equal(response.status, 200)
  return response.body.accessToken
}

function makeTicket(number, {
  date = businessDate,
  status = 'waiting',
  windowId = null,
  transactionType = 'SOA',
} = {}) {
  return {
    id: randomUUID(),
    business_date: date,
    queue_number: number,
    transaction_type: transactionType,
    ticket_token_hash: createHash('sha256').update(ticketAccessToken(number)).digest('hex'),
    issued_at: `${date}T00:00:00.000Z`,
    status,
    window_id: windowId,
  }
}

function ticketAccessToken(number) {
  return `${String(number).padStart(3, '0')}${'A'.repeat(40)}`
}

test('public HTTP ticket issuance numbers tickets, creates near-turn events, and tracks with its access token', async (t) => {
  const database = new QueueHttpDatabase()
  const { origin, events } = await createHttpFixture(t, database)
  const codeResponse = await requestJson(origin, '/api/v1/public/queue-entry-code')
  const repeatedCodeResponse = await requestJson(origin, '/api/v1/public/queue-entry-code')
  assert.equal(codeResponse.status, 200)
  assert.match(codeResponse.body.code, /^[A-Z0-9]{6}$/)
  assert.equal(codeResponse.body.businessDate, businessDate)
  assert.equal(repeatedCodeResponse.body.code, codeResponse.body.code)

  const first = await requestJson(origin, '/api/v1/public/tickets', {
    method: 'POST',
    body: { transactionType: 'SOA', dailyCode: codeResponse.body.code },
  })
  const second = await requestJson(origin, '/api/v1/public/tickets', {
    method: 'POST',
    body: { transactionType: 'Payment', dailyCode: codeResponse.body.code },
  })

  assert.equal(first.status, 201)
  assert.equal(second.status, 201)
  assert.equal(first.body.ticketNumber, '001')
  assert.equal(second.body.ticketNumber, '002')
  assert.equal(first.body.businessDate, businessDate)
  assert.match(first.body.ticketAccessToken, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(database.tickets[0].ticket_token_hash, createHash('sha256')
    .update(first.body.ticketAccessToken)
    .digest('hex'))
  assert.notEqual(database.tickets[0].ticket_token_hash, first.body.ticketAccessToken)

  const tracking = await requestJson(
    origin,
    `/api/v1/public/tickets/${first.body.ticketId}`,
    { ticketToken: first.body.ticketAccessToken },
  )
  assert.equal(tracking.status, 200)
  assert.deepEqual(tracking.body, {
    ticketNumber: '001',
    transactionType: 'SOA',
    businessDate,
    status: 'waiting',
    issuedAt: database.tickets[0].issued_at,
    calledAt: null,
    completedAt: null,
    skippedAt: null,
    queuePosition: 1,
    nearTurnOffset: 5,
  })

  const wrongToken = await requestJson(
    origin,
    `/api/v1/public/tickets/${first.body.ticketId}`,
    { ticketToken: 'x'.repeat(43) },
  )
  assert.equal(wrongToken.status, 404)

  assert.deepEqual(events.map(({ event }) => event), [
    'ticket:issued',
    'notification:created',
    'ticket:issued',
    'notification:created',
  ])
  assert.equal('ticketAccessToken' in events[0].payload, false)
})

test('public HTTP ticket issuance rejects unsupported Other Transactions', async (t) => {
  const database = new QueueHttpDatabase()
  const { origin } = await createHttpFixture(t, database)
  const codeResponse = await requestJson(origin, '/api/v1/public/queue-entry-code')

  const response = await requestJson(origin, '/api/v1/public/tickets', {
    method: 'POST',
    body: {
      transactionType: 'Other Transactions',
      dailyCode: codeResponse.body.code,
    },
  })

  assert.equal(response.status, 400)
  assert.equal(database.ticketCounter, 0)
  assert.equal(database.tickets.length, 0)
})

test('ticket issuance rejects incorrect, malformed, and previous-day codes without queue writes', async (t) => {
  const database = new QueueHttpDatabase({
    dailyCodes: new Map([
      ['2026-11-12', 'OLD123'],
      [businessDate, 'TODAY1'],
    ]),
  })
  const { origin } = await createHttpFixture(t, database)

  const wrongCode = await requestJson(origin, '/api/v1/public/tickets', {
    method: 'POST',
    body: { transactionType: 'SOA', dailyCode: 'WRONG1' },
  })
  const malformedCode = await requestJson(origin, '/api/v1/public/tickets', {
    method: 'POST',
    body: { transactionType: 'SOA', dailyCode: 'BAD!' },
  })
  const previousDayCode = await requestJson(origin, '/api/v1/public/tickets', {
    method: 'POST',
    body: { transactionType: 'SOA', dailyCode: 'OLD123' },
  })

  assert.equal(wrongCode.status, 403)
  assert.deepEqual(wrongCode.body, {
    error: { status: 403, message: 'Queue entry code is invalid or expired' },
  })
  assert.equal(malformedCode.status, 400)
  assert.equal(previousDayCode.status, 403)
  assert.equal(database.ticketCounter, 0)
  assert.equal(database.tickets.length, 0)
  assert.equal(database.calls.some(({ sql }) => (
    /INSERT INTO (?:daily_queue_counters|queue_tickets|queue_history)/.test(sql)
  )), false)
})

test('legacy cashier call requests without a body remain accepted', async (t) => {
  const database = new QueueHttpDatabase({ tickets: [makeTicket(1)] })
  const { origin } = await createHttpFixture(t, database)
  const token = await loginCashier(origin)

  const request = {
    method: 'POST',
    token,
  }
  const next = await requestJson(origin, '/api/v1/cashier/queue/next', request)
  const retry = await requestJson(origin, '/api/v1/cashier/queue/next', request)

  assert.equal(next.status, 200)
  assert.equal(next.body.callAttempt, 1)
  assert.equal(retry.status, 200)
  assert.equal(retry.body.callId, next.body.callId)
  assert.equal(database.callHistory.length, 1)
  assert.match(database.callHistory[0].details.idempotencyKey, /^[0-9a-f-]{36}$/)
  assert.equal(database.callHistory[0].details.legacyCallOperation, 'queue_next')
})

test('legacy repeat-call retries replay the prior action without creating another call', async (t) => {
  const database = new QueueHttpDatabase({
    tickets: [makeTicket(1, { status: 'serving', windowId: 'window-2' })],
  })
  const { origin } = await createHttpFixture(t, database)
  const token = await loginCashier(origin)

  const request = {
    method: 'POST',
    token,
  }
  const repeatedCall = await requestJson(origin, '/api/v1/cashier/current/call', request)
  const retry = await requestJson(origin, '/api/v1/cashier/current/call', request)

  assert.equal(repeatedCall.status, 200)
  assert.equal(repeatedCall.body.callAttempt, 1)
  assert.equal(retry.status, 200)
  assert.equal(retry.body.callId, repeatedCall.body.callId)
  assert.equal(retry.body.callAttempt, repeatedCall.body.callAttempt)
  assert.equal(database.callHistory.length, 1)
  assert.match(database.callHistory[0].details.idempotencyKey, /^[0-9a-f-]{36}$/)
  assert.equal(database.callHistory[0].details.legacyCallOperation, 'repeat_current')
})

test('push-token registration rejects malformed Expo tokens before database access', async (t) => {
  const database = new QueueHttpDatabase()
  const { origin } = await createHttpFixture(t, database)
  const initialCallCount = database.calls.length

  const response = await requestJson(
    origin,
    `/api/v1/public/tickets/${randomUUID()}/push-token`,
    {
      method: 'POST',
      ticketToken: 'a'.repeat(43),
      body: { expoPushToken: 'not-an-expo-token' },
    },
  )

  assert.equal(response.status, 400)
  assert.equal(database.calls.length, initialCallCount)
})

test('cashier HTTP queue operations call the oldest ticket, alert by live position, complete and skip', async (t) => {
  const database = new QueueHttpDatabase({
    tickets: [
      makeTicket(6),
      makeTicket(4),
      makeTicket(9),
    ],
  })
  const { origin, events } = await createHttpFixture(t, database)
  const token = await loginCashier(origin)

  const initialCallKey = randomUUID()
  const next = await requestJson(origin, '/api/v1/cashier/queue/next', {
    method: 'POST',
    token,
    body: { idempotencyKey: initialCallKey },
  })
  assert.equal(next.status, 200)
  assert.deepEqual(next.body, {
    ticketNumber: '004',
    transactionType: 'SOA',
    businessDate,
    status: 'serving',
    windowNumber: 2,
    callAttempt: 1,
    callId: database.callHistory[0].id,
  })
  const phoneStatus = await requestJson(
    origin,
    '/api/v1/cashier/current/notification-status',
    { token },
  )
  assert.equal(phoneStatus.status, 200)
  assert.equal(phoneStatus.body, null)
  const phoneStatusQuery = database.calls.find(({ sql }) => (
    sql.includes('AS registered_device_count')
  ))
  assert.deepEqual(phoneStatusQuery.values, ['window-2'])
  assert.equal(database.tickets.find(({ queue_number }) => queue_number === 4).status, 'serving')
  assert.equal(database.tickets.find(({ queue_number }) => queue_number === 6).status, 'waiting')
  assert.deepEqual(database.notifications.map(({ alert_type }) => alert_type), [
    'called',
    'near_turn',
    'near_turn',
  ])
  assert.deepEqual(events.slice(0, 4), [
    {
      event: 'ticket:called',
      payload: {
        ticketId: database.callHistory[0].ticketId,
        callId: database.callHistory[0].id,
        callAttempt: 1,
        ticketNumber: '004',
        businessDate,
        status: 'serving',
        windowNumber: 2,
      },
    },
    {
      event: 'notification:created',
      payload: { ticketNumber: '004', alertType: 'called' },
    },
    {
      event: 'notification:created',
      payload: { ticketNumber: '006', alertType: 'near_turn' },
    },
    {
      event: 'notification:created',
      payload: { ticketNumber: '009', alertType: 'near_turn' },
    },
  ])

  const idempotentRetry = await requestJson(origin, '/api/v1/cashier/queue/next', {
    method: 'POST',
    token,
    body: { idempotencyKey: initialCallKey },
  })
  assert.equal(idempotentRetry.status, 200)
  assert.equal(idempotentRetry.body.callId, next.body.callId)
  assert.equal(database.callHistory.length, 1)

  database.callCooldownSeconds = 5
  const cooldownResponse = await requestJson(origin, '/api/v1/cashier/current/call', {
    method: 'POST',
    token,
    body: { idempotencyKey: randomUUID() },
  })
  assert.equal(cooldownResponse.status, 429)
  assert.equal(database.callHistory.length, 1)
  database.callCooldownSeconds = 0

  const secondCallKey = randomUUID()
  for (const expectedAttempt of [2, 3]) {
    const repeatedCall = await requestJson(origin, '/api/v1/cashier/current/call', {
      method: 'POST',
      token,
      body: {
        idempotencyKey: expectedAttempt === 2 ? secondCallKey : randomUUID(),
      },
    })
    assert.equal(repeatedCall.status, 200)
    assert.equal(repeatedCall.body.callAttempt, expectedAttempt)
    if (expectedAttempt === 2) {
      const retry = await requestJson(origin, '/api/v1/cashier/current/call', {
        method: 'POST',
        token,
        body: { idempotencyKey: secondCallKey },
      })
      assert.equal(retry.status, 200)
      assert.equal(retry.body.callId, repeatedCall.body.callId)
      assert.equal(database.callHistory.length, 2)
    }
  }
  assert.deepEqual(
    events.filter(({ event }) => event === 'ticket:called')
      .map(({ payload }) => payload.callAttempt),
    [1, 2, 3],
  )

  const nextWaitingTicket = database.tickets.find(({ queue_number }) => queue_number === 6)
  const nextCalledEventsBeforeDone = events.filter(({ event, payload }) => (
    event === 'ticket:called' && payload.ticketId === nextWaitingTicket.id
  )).length
  const nextCalledNotificationsBeforeDone = database.notifications.filter(({
    ticket_id,
    alert_type,
  }) => ticket_id === nextWaitingTicket.id && alert_type === 'called').length
  const completed = await requestJson(origin, '/api/v1/cashier/current/complete', {
    method: 'POST',
    token,
  })
  assert.equal(completed.status, 200)
  assert.equal(completed.body.status, 'completed')
  assert.equal(database.tickets.find(({ queue_number }) => queue_number === 4).status, 'completed')
  assert.equal(nextWaitingTicket.status, 'waiting')
  assert.equal(database.callHistory.filter(({ ticketId }) => (
    ticketId === nextWaitingTicket.id
  )).length, 0)
  assert.equal(events.filter(({ event, payload }) => (
    event === 'ticket:called' && payload.ticketId === nextWaitingTicket.id
  )).length, nextCalledEventsBeforeDone)
  assert.equal(database.notifications.filter(({ ticket_id, alert_type }) => (
    ticket_id === nextWaitingTicket.id && alert_type === 'called'
  )).length, nextCalledNotificationsBeforeDone)
  assert.equal(events.at(-1).event, 'ticket:completed')
  const finishedCallRetry = await requestJson(origin, '/api/v1/cashier/current/call', {
    method: 'POST',
    token,
    body: { idempotencyKey: secondCallKey },
  })
  assert.equal(finishedCallRetry.status, 200)
  assert.equal(finishedCallRetry.body.callAttempt, 2)
  assert.equal(database.callHistory.length, 3)
  assert.deepEqual(events.at(-1), {
    event: 'ticket:completed',
    payload: {
      ticketId: database.tickets.find(({ queue_number }) => queue_number === 4).id,
      ticketNumber: '004',
      businessDate,
      status: 'completed',
      windowNumber: 2,
    },
  })
  const completedStatus = await requestJson(
    origin,
    `/api/v1/public/tickets/${database.tickets.find(({ queue_number }) => queue_number === 4).id}`,
    { ticketToken: ticketAccessToken(4) },
  )
  assert.equal(completedStatus.status, 200)
  assert.equal(completedStatus.body.status, 'completed')
  assert.equal(completedStatus.body.windowNumber, 2)

  const duplicateCompletion = await requestJson(
    origin,
    '/api/v1/cashier/current/complete',
    { method: 'POST', token },
  )
  assert.equal(duplicateCompletion.status, 409)
  assert.equal(duplicateCompletion.body.error.message, 'There is no current ticket')

  const skipTarget = database.tickets.find(({ queue_number }) => queue_number === 6)
  const nextForSkip = await requestJson(origin, '/api/v1/cashier/queue/next', {
    method: 'POST',
    token,
    body: { idempotencyKey: randomUUID() },
  })
  assert.equal(nextForSkip.status, 200)
  assert.equal(nextForSkip.body.ticketNumber, '006')
  assert.equal(nextForSkip.body.status, 'serving')
  assert.equal(nextForSkip.body.callAttempt, 1)
  const earlySkip = await requestJson(origin, '/api/v1/cashier/current/skip', {
    method: 'POST',
    token,
  })
  assert.equal(earlySkip.status, 409)
  assert.equal(skipTarget.status, 'serving')
  assert.equal(database.callHistory.filter(({ ticketId }) => ticketId === skipTarget.id).length, 1)
  assert.equal(database.notifications.filter(({ ticket_id, alert_type }) => (
    ticket_id === skipTarget.id && alert_type === 'called'
  )).length, 1)
  assert.equal(events.filter(({ event, payload }) => (
    event === 'ticket:called' && payload.ticketId === skipTarget.id
  )).length, 1)
  assert.equal(events.some(({ event, payload }) => (
    event === 'notification:created'
    && payload.ticketNumber === '006'
    && payload.alertType === 'called'
  )), true)
  const skipCallKey = randomUUID()
  for (const expectedAttempt of [2, 3]) {
    const repeatedCall = await requestJson(origin, '/api/v1/cashier/current/call', {
      method: 'POST',
      token,
      body: {
        idempotencyKey: expectedAttempt === 2 ? skipCallKey : randomUUID(),
      },
    })
    assert.equal(repeatedCall.status, 200)
    assert.equal(repeatedCall.body.callAttempt, expectedAttempt)
    if (expectedAttempt === 2) {
      const retry = await requestJson(origin, '/api/v1/cashier/current/call', {
        method: 'POST',
        token,
        body: { idempotencyKey: skipCallKey },
      })
      assert.equal(retry.status, 200)
      assert.equal(retry.body.callId, repeatedCall.body.callId)
      assert.equal(database.callHistory.length, 5)
      const skipAfterTwoCalls = await requestJson(origin, '/api/v1/cashier/current/skip', {
        method: 'POST',
        token,
      })
      assert.equal(skipAfterTwoCalls.status, 409)
      assert.equal(skipTarget.status, 'serving')
    }
  }
  const skipped = await requestJson(origin, '/api/v1/cashier/current/skip', {
    method: 'POST',
    token,
  })
  assert.equal(skipped.status, 200)
  assert.equal(skipped.body.status, 'skipped')
  assert.equal(skipTarget.status, 'skipped')
  assert.deepEqual(events.at(-1), {
    event: 'ticket:skipped',
    payload: {
      ticketId: skipTarget.id,
      ticketNumber: '006',
      businessDate,
      status: 'skipped',
      windowNumber: 2,
    },
  })
  const skippedStatus = await requestJson(
    origin,
    `/api/v1/public/tickets/${skipTarget.id}`,
    { ticketToken: ticketAccessToken(6) },
  )
  assert.equal(skippedStatus.status, 200)
  assert.equal(skippedStatus.body.status, 'skipped')
  assert.equal(skippedStatus.body.windowNumber, 2)

  const duplicateSkip = await requestJson(
    origin,
    '/api/v1/cashier/current/skip',
    { method: 'POST', token },
  )
  assert.equal(duplicateSkip.status, 409)
  assert.equal(duplicateSkip.body.error.message, 'There is no current ticket')
})

test('cashier cannot complete or skip a ticket that has not been called', async (t) => {
  const waitingTicket = makeTicket(1)
  const database = new QueueHttpDatabase({ tickets: [waitingTicket] })
  const { origin, events } = await createHttpFixture(t, database)
  const token = await loginCashier(origin)

  for (const action of ['complete', 'skip']) {
    const response = await requestJson(
      origin,
      `/api/v1/cashier/current/${action}`,
      { method: 'POST', token },
    )
    assert.equal(response.status, 409)
    assert.equal(response.body.error.message, 'There is no current ticket')
    assert.equal(waitingTicket.status, 'waiting')
  }
  assert.deepEqual(events, [])
})

test('HTTP Call Next selects today and leaves yesterday waiting tickets untouched', async (t) => {
  const yesterday = makeTicket(99, { date: '2026-11-12' })
  const today = makeTicket(1)
  const database = new QueueHttpDatabase({ tickets: [yesterday, today] })
  const { origin } = await createHttpFixture(t, database)
  const token = await loginCashier(origin)

  const response = await requestJson(origin, '/api/v1/cashier/queue/next', {
    method: 'POST',
    token,
    body: { idempotencyKey: randomUUID() },
  })

  assert.equal(response.status, 200)
  assert.equal(response.body.ticketNumber, '001')
  assert.equal(response.body.businessDate, businessDate)
  assert.equal(yesterday.status, 'waiting')
})

test('HTTP Call Next ignores a prior-day in-service ticket without altering it', async (t) => {
  const yesterday = makeTicket(3, {
    date: '2026-11-12',
    status: 'serving',
    windowId: 'window-2',
  })
  const today = makeTicket(1)
  const database = new QueueHttpDatabase({ tickets: [yesterday, today] })
  const { origin } = await createHttpFixture(t, database)
  const token = await loginCashier(origin)

  const response = await requestJson(origin, '/api/v1/cashier/queue/next', {
    method: 'POST',
    token,
    body: { idempotencyKey: randomUUID() },
  })

  assert.equal(response.status, 200)
  assert.equal(response.body.ticketNumber, '001')
  const preservedYesterday = database.tickets.find(({ id }) => id === yesterday.id)
  const calledToday = database.tickets.find(({ id }) => id === today.id)
  assert.equal(preservedYesterday.status, 'serving')
  assert.equal(preservedYesterday.window_id, 'window-2')
  assert.equal(calledToday.status, 'serving')
  assert.equal(calledToday.window_id, 'window-2')
})

test('cashier daily reporting endpoint separates called and completed tickets', async (t) => {
  const completed = makeTicket(1, { status: 'completed' })
  completed.called_at = '2026-11-13T01:00:00.000Z'
  const skipped = makeTicket(2, { status: 'skipped' })
  skipped.called_at = '2026-11-13T01:02:00.000Z'
  const called = makeTicket(3, { status: 'serving', windowId: 'window-2' })
  called.called_at = '2026-11-13T01:03:00.000Z'
  const waiting = makeTicket(4)
  const database = new QueueHttpDatabase({
    tickets: [completed, skipped, called, waiting],
  })
  const { origin } = await createHttpFixture(t, database)
  const token = await loginCashier(origin)

  const response = await requestJson(origin, '/api/v1/cashier/reports/daily', {
    token,
  })

  assert.equal(response.status, 200)
  assert.deepEqual(response.body, {
    businessDate,
    completedCount: 1,
    skippedCount: 1,
    calledCount: 3,
  })
})

test('HTTP Call Next rejects an unavailable window without claiming a ticket', async (t) => {
  const database = new QueueHttpDatabase({
    tickets: [makeTicket(1)],
    availabilityStatus: 'unavailable',
  })
  const { origin } = await createHttpFixture(t, database)
  const token = await loginCashier(origin)

  const response = await requestJson(origin, '/api/v1/cashier/queue/next', {
    method: 'POST',
    token,
    body: { idempotencyKey: randomUUID() },
  })

  assert.equal(response.status, 409)
  assert.deepEqual(response.body.error, {
    status: 409,
    message: 'Window is unavailable',
  })
  assert.equal(database.tickets[0].status, 'waiting')
})

test('marking a window unavailable preserves its active ticket and history', async (t) => {
  const activeTicket = makeTicket(4, { status: 'serving', windowId: 'window-2' })
  const database = new QueueHttpDatabase({ tickets: [activeTicket] })
  const { origin } = await createHttpFixture(t, database)
  const token = await loginCashier(origin)

  const unavailable = await requestJson(origin, '/api/v1/cashier/window/status', {
    method: 'PATCH',
    token,
    body: { availabilityStatus: 'unavailable' },
  })
  assert.equal(unavailable.status, 200)
  assert.equal(database.tickets[0].status, 'serving')
  assert.equal(database.callHistory.length, 0)
  assert.equal(database.calls.some(({ sql }) => (
    sql.includes('UPDATE queue_tickets') || sql.includes('INSERT INTO queue_history')
  )), false)

  const queueNext = await requestJson(origin, '/api/v1/cashier/queue/next', {
    method: 'POST',
    token,
    body: { idempotencyKey: randomUUID() },
  })
  assert.equal(queueNext.status, 409)
  assert.equal(database.tickets[0].status, 'serving')

  const available = await requestJson(origin, '/api/v1/cashier/window/status', {
    method: 'PATCH',
    token,
    body: { availabilityStatus: 'available' },
  })
  assert.equal(available.status, 200)
  assert.equal(database.tickets[0].status, 'serving')
  assert.equal(available.body.status, 'available')
})

test('unassigned cashier can list and securely select an available window', async (t) => {
  const database = new QueueHttpDatabase({ assignedWindowId: null })
  database.window.id = randomUUID()
  const { origin } = await createHttpFixture(t, database)
  const login = await requestJson(origin, '/api/v1/auth/login', {
    method: 'POST',
    body: { username: 'cashier2', password: cashierPassword },
  })
  assert.equal(login.status, 200)
  assert.equal(login.body.cashier.window, null)
  const token = login.body.accessToken

  const profile = await requestJson(origin, '/api/v1/cashier/me', { token })
  assert.equal(profile.status, 200)
  assert.equal(profile.body.window, null)

  const available = await requestJson(origin, '/api/v1/cashier/windows/available', { token })
  assert.equal(available.status, 200)
  assert.deepEqual(available.body.windows, [{
    id: database.window.id,
    number: 2,
    name: 'Window 2',
  }])

  const selected = await requestJson(origin, '/api/v1/cashier/window/assignment', {
    method: 'PATCH',
    token,
    body: { windowId: database.window.id },
  })
  assert.equal(selected.status, 200)
  assert.equal(database.staff.assigned_window_id, database.window.id)

  const assignedProfile = await requestJson(origin, '/api/v1/cashier/me', { token })
  assert.equal(assignedProfile.status, 200)
  assert.equal(assignedProfile.body.window.name, 'Window 2')
})
