import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import bcrypt from 'bcrypt'
import jwt from 'jsonwebtoken'
import { createApp } from '../src/app.js'

const sessionSecret = 'isolated-admin-http-test-secret-at-least-32-bytes'
const adminPassword = 'admin-http-password-12'
const cashierPassword = 'cashier-http-password-12'
const adminPasswordHash = await bcrypt.hash(adminPassword, 4)
const cashierPasswordHash = await bcrypt.hash(cashierPassword, 4)

function makeWindow(number) {
  return {
    id: randomUUID(),
    window_number: number,
    window_name: `Window ${number}`,
    availability_status: 'unavailable',
    is_active: true,
  }
}

function makeStaff({
  username,
  displayName,
  role,
  assignedWindowId = null,
  isActive = true,
  passwordHash = cashierPasswordHash,
}) {
  return {
    id: randomUUID(),
    username,
    password_hash: passwordHash,
    display_name: displayName,
    role,
    assigned_window_id: assignedWindowId,
    is_active: isActive,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-01-01T00:00:00.000Z'),
  }
}

class AdminHttpDatabase {
  constructor() {
    this.windows = [1, 2, 3, 4].map(makeWindow)
    this.staff = [
      makeStaff({
        username: 'admin1',
        displayName: 'Admin One',
        role: 'admin',
        passwordHash: adminPasswordHash,
      }),
      makeStaff({
        username: 'cashier1',
        displayName: 'Cashier One',
        role: 'cashier',
        assignedWindowId: this.windows[0].id,
      }),
      makeStaff({
        username: 'retired1',
        displayName: 'Retired Cashier',
        role: 'cashier',
        assignedWindowId: this.windows[2].id,
        isActive: false,
      }),
    ]
    this.sessions = new Map()
    this.tickets = []
    this.calls = []
    this.databaseRoleRows = [
      {
        current_user: 'queuemate_backend',
        rolbypassrls: false,
        migration: '005',
        table_name: 'queue_tickets',
        table_exists: true,
        owner: 'queue_owner',
        owned_by_current_user: false,
      },
      {
        current_user: 'queuemate_backend',
        rolbypassrls: false,
        migration: '009',
        table_name: 'public_display_heartbeats',
        table_exists: true,
        owner: 'queue_owner',
        owned_by_current_user: false,
      },
    ]
    this.snapshot = null
    this.insertFailure = null
    this.staffListFailure = null
  }

  windowRow(window) {
    return {
      id: window.id,
      window_number: window.window_number,
      window_name: window.window_name,
      is_active: window.is_active,
      availability_status: window.availability_status,
    }
  }

  cashierRow(staff) {
    const window = this.windows.find(({ id }) => id === staff.assigned_window_id)
    return {
      id: staff.id,
      username: staff.username,
      display_name: staff.display_name,
      is_active: staff.is_active,
      assigned_window_id: staff.assigned_window_id,
      created_at: staff.created_at,
      updated_at: staff.updated_at,
      window_number: window?.window_number ?? null,
      window_name: window?.window_name ?? null,
      window_is_active: window?.is_active ?? null,
    }
  }

  async query(sql, values = []) {
    this.calls.push({ sql, values })

    if (sql.includes('WITH required_tables(migration, table_name)')) {
      return { rows: this.databaseRoleRows }
    }
    if (sql.includes('SELECT 1 AS connected')) return { rows: [{ connected: 1 }] }
    if (sql.includes('WITH business_day AS')) {
      return {
        rows: [{
          business_date: '2026-11-13',
          expires_at: '2026-11-13T16:00:00.000Z',
          daily_code_available: true,
          pending_ticket_count: 0,
          serving_ticket_count: 0,
          windows: [],
        }],
      }
    }
    if (sql.includes('FROM system_health_heartbeats')) return { rows: [] }
    if (sql.includes('FROM public_display_heartbeats')) {
      return { rows: [{ active_display_count: 0, last_seen_at: null }] }
    }
    if (sql.includes('FROM notification_push_deliveries')) {
      return {
        rows: [{
          pending_notification_count: 0,
          pending_delivery_count: 0,
          accepted_awaiting_receipt_count: 0,
          delivered_last_24_hours: 0,
          failed_last_24_hours: 0,
          last_delivered_at: null,
        }],
      }
    }
    if (sql.includes('FROM system_health_errors')) return { rows: [] }
    if (sql.includes('INSERT INTO audit_logs')) return { rows: [] }
    if (sql.includes('FROM audit_logs')) return { rows: [] }
    if (sql.includes("q.status = 'serving'") && sql.includes('FROM queue_tickets q')) {
      return { rows: [] }
    }

    if (sql.includes('FROM staff s') && sql.includes('WHERE s.username = $1')) {
      const staff = this.staff.find((account) => (
        account.is_active && account.username === values[0]
      ))
      return { rows: staff ? [{ ...staff, ...this.cashierRow(staff) }] : [] }
    }

    if (sql.includes('FROM auth_sessions a')) {
      const session = this.sessions.get(values[0])
      const staff = this.staff.find((account) => account.id === values[1])
      if (!session || session.staffId !== values[1] || session.revoked
        || session.expiresAt <= new Date() || !staff?.is_active) {
        return { rows: [] }
      }
      const window = this.windows.find(({ id }) => id === staff.assigned_window_id)
      return {
        rows: [{
          staff_id: staff.id,
          username: staff.username,
          display_name: staff.display_name,
          role: staff.role,
          assigned_window_id: staff.assigned_window_id,
          window_number: window?.window_number ?? null,
          window_name: window?.window_name ?? null,
          availability_status: window?.availability_status ?? null,
        }],
      }
    }

    if (sql.includes('INSERT INTO auth_sessions')) {
      this.sessions.set(values[0], {
        staffId: values[1],
        expiresAt: values[2],
        revoked: false,
      })
      return { rows: [] }
    }

    if (sql.includes('UPDATE auth_sessions')) {
      if (sql.includes('WHERE session_id = $1')) {
        const session = this.sessions.get(values[0])
        if (session) session.revoked = true
      } else {
        for (const session of this.sessions.values()) {
          if (session.staffId === values[0]) session.revoked = true
        }
      }
      return { rows: [] }
    }

    if (sql.includes('s.role, s.is_active')) {
      if (this.staffListFailure) throw this.staffListFailure
      return {
        rows: this.staff.map((staff) => ({
          ...this.cashierRow(staff),
          role: staff.role,
          is_active: staff.is_active,
        })),
      }
    }

    if (sql.includes('FROM cashier_windows w') && sql.includes('LEFT JOIN staff s')) {
      return {
        rows: this.windows.map((window) => {
          const cashier = this.staff.find((staff) => (
            staff.role === 'cashier'
            && staff.is_active
            && staff.assigned_window_id === window.id
          ))
          return {
            ...this.windowRow(window),
            cashier_id: cashier?.id ?? null,
            cashier_username: cashier?.username ?? null,
            cashier_display_name: cashier?.display_name ?? null,
          }
        }),
      }
    }

    if (sql.includes("WHERE s.role = 'cashier'")) {
      let cashiers = this.staff.filter(({ role }) => role === 'cashier')
      if (sql.includes('AND s.id = $1')) {
        cashiers = cashiers.filter(({ id }) => id === values[0])
      } else {
        cashiers.sort((left, right) => left.username.localeCompare(right.username))
      }
      return { rows: cashiers.map((cashier) => this.cashierRow(cashier)) }
    }

    throw new Error(`Unexpected database query: ${sql}`)
  }

  async connect() {
    return {
      query: async (sql, values = []) => this.transactionQuery(sql, values),
      release() {},
    }
  }

  async transactionQuery(sql, values = []) {
    this.calls.push({ sql, values })
    if (sql.includes('INSERT INTO audit_logs')) return { rows: [] }
    if (sql === 'BEGIN') {
      this.snapshot = {
        staff: this.staff.map((staff) => ({ ...staff })),
        sessions: new Map([...this.sessions].map(([id, session]) => [
          id,
          { ...session },
        ])),
      }
      return { rows: [] }
    }
    if (sql === 'COMMIT') {
      this.snapshot = null
      return { rows: [] }
    }
    if (sql === 'ROLLBACK') {
      if (this.snapshot) {
        this.staff = this.snapshot.staff
        this.sessions = this.snapshot.sessions
      }
      this.snapshot = null
      return { rows: [] }
    }

    if (sql.includes("WHERE s.role = 'cashier'")) {
      let cashiers = this.staff.filter(({ role }) => role === 'cashier')
      if (sql.includes('AND s.id = $1')) {
        cashiers = cashiers.filter(({ id }) => id === values[0])
      }
      return { rows: cashiers.map((cashier) => this.cashierRow(cashier)) }
    }

    if (sql.includes('FROM cashier_windows') && sql.includes('FOR UPDATE')) {
      const ids = Array.isArray(values[0]) ? values[0] : [values[0]]
      return {
        rows: this.windows
          .filter(({ id }) => ids.includes(id))
          .map((window) => ({
            ...this.windowRow(window),
            availability_status: window.availability_status,
          })),
      }
    }

    if (sql.includes('FROM queue_tickets') && sql.includes("status = 'serving'")) {
      return {
        rows: this.tickets
          .filter((ticket) => ticket.window_id === values[0] && ticket.status === 'serving')
          .map(({ id }) => ({ id })),
      }
    }

    if (sql.includes('FROM staff')
      && sql.includes('lower(username) = lower($1)')) {
      const staffId = values[1]
      const duplicate = this.staff.find((staff) => (
        staff.username.toLowerCase() === values[0].toLowerCase()
        && (staffId === null || staff.id !== staffId)
      ))
      return { rows: duplicate ? [{ id: duplicate.id }] : [] }
    }

    if (sql.includes('FROM staff')
      && sql.includes("role = 'cashier'")
      && sql.includes('assigned_window_id = $1')) {
      const cashierId = values[1]
      const assigned = this.staff.find((staff) => (
        staff.role === 'cashier'
        && staff.is_active
        && staff.assigned_window_id === values[0]
        && (cashierId === null || staff.id !== cashierId)
      ))
      return { rows: assigned ? [{ id: assigned.id }] : [] }
    }

    if (sql.includes('FROM staff')
      && sql.includes("role = 'cashier'")
      && sql.includes('FOR UPDATE')) {
      const cashier = this.staff.find((staff) => (
        staff.id === values[0] && staff.role === 'cashier'
      ))
      return {
        rows: cashier
          ? [{
              id: cashier.id,
              username: cashier.username,
              is_active: cashier.is_active,
              assigned_window_id: cashier.assigned_window_id,
            }]
          : [],
      }
    }

    if (sql.includes('INSERT INTO staff')) {
      if (this.insertFailure) throw this.insertFailure
      const [username, passwordHash, displayName, assignedWindowId] = values
      const cashier = makeStaff({
        username,
        passwordHash,
        displayName,
        role: 'cashier',
        assignedWindowId,
      })
      this.staff.push(cashier)
      return { rows: [{ id: cashier.id }] }
    }

    if (sql.includes('UPDATE auth_sessions')) {
      for (const session of this.sessions.values()) {
        if (session.staffId === values[0]) session.revoked = true
      }
      return { rows: [] }
    }

    if (sql.includes('UPDATE cashier_windows')) {
      const window = this.windows.find(({ id }) => id === values[0])
      window.availability_status = values[1]
      return {
        rows: [{
          window_number: window.window_number,
          availability_status: window.availability_status,
        }],
      }
    }

    if (sql.includes('UPDATE staff')) {
      const idMatch = sql.match(/WHERE id = \$(\d+)/)
      const cashier = this.staff.find((staff) => (
        staff.id === values[Number(idMatch[1]) - 1]
        && staff.role === 'cashier'
      ))
      if (!cashier) return { rows: [] }

      const setClause = sql.split('SET')[1].split('WHERE')[0]
      for (const match of setClause.matchAll(/([a-z_]+) = \$(\d+)/g)) {
        cashier[match[1]] = values[Number(match[2]) - 1]
      }
      if (setClause.includes('updated_at = NOW()')) {
        cashier.updated_at = new Date()
      }
      return { rows: sql.includes('RETURNING id') ? [{ id: cashier.id }] : [] }
    }

    throw new Error(`Unexpected transaction query: ${sql}`)
  }
}

async function startTestServer(database) {
  const server = createServer(createApp({ database, sessionSecret }))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    }),
  }
}

async function requestJson(origin, path, {
  method = 'GET',
  token,
  body,
} = {}) {
  const response = await fetch(new URL(path, origin), {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return {
    status: response.status,
    body: response.status === 204 ? undefined : await response.json(),
  }
}

function sessionToken(database, username) {
  const staff = database.staff.find((account) => account.username === username)
  assert.ok(staff)
  const sessionId = randomUUID()
  database.sessions.set(sessionId, {
    staffId: staff.id,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    revoked: false,
  })
  return jwt.sign(
    { sid: sessionId },
    sessionSecret,
    {
      algorithm: 'HS256',
      audience: 'queuemate-cashier',
      issuer: 'queuemate-backend',
      subject: staff.id,
      expiresIn: '1h',
    },
  )
}

function adminToken(database) {
  return sessionToken(database, 'admin1')
}

test('admin endpoints require authentication and reject cashiers', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())

  const unauthenticated = await requestJson(server.origin, '/api/v1/admin/cashiers')
  assert.equal(unauthenticated.status, 401)

  const cashier = sessionToken(database, 'cashier1')
  const forbidden = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    token: cashier,
  })

  assert.equal(forbidden.status, 403)
  const forbiddenStaff = await requestJson(server.origin, '/api/v1/admin/staff', {
    token: cashier,
  })
  assert.equal(forbiddenStaff.status, 403)

  const admin = adminToken(database)
  const allowed = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    token: admin,
  })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.body.cashiers.length, 2)
  assert.equal('password_hash' in allowed.body.cashiers[0], false)

  const windows = await requestJson(server.origin, '/api/v1/admin/windows', {
    token: admin,
  })
  assert.equal(windows.status, 200)
  assert.equal(windows.body.windows.length, 4)

  const staff = await requestJson(server.origin, '/api/v1/admin/staff', {
    token: admin,
  })
  assert.equal(staff.status, 200)
  assert.equal(staff.body.staff.length, 3)
  assert.deepEqual(new Set(staff.body.staff.map(({ role }) => role)), new Set(['admin', 'cashier']))
  assert.equal(staff.body.staff[0].username !== undefined, true)
  assert.equal(staff.body.staff[0].displayName !== undefined, true)
  assert.equal(staff.body.staff[0].isActive !== undefined, true)
  assert.equal(staff.body.staff.some((account) => 'password_hash' in account), false)
})

test('System Admin can use admin endpoints and audit logs while Admin cannot read audit logs', async (t) => {
  const database = new AdminHttpDatabase()
  database.staff.push(makeStaff({
    username: 'sysadmin1',
    displayName: 'System Admin One',
    role: 'system_admin',
  }))
  const server = await startTestServer(database)
  t.after(() => server.close())

  const adminAudit = await requestJson(server.origin, '/api/v1/admin/audit-logs', {
    token: adminToken(database),
  })

  assert.equal(adminAudit.status, 403)

  const systemAdmin = sessionToken(database, 'sysadmin1')
  const staff = await requestJson(server.origin, '/api/v1/admin/staff', {
    token: systemAdmin,
  })
  assert.equal(staff.status, 200)
  assert.ok(staff.body.staff.some(({ role }) => role === 'system_admin'))

  const audit = await requestJson(server.origin, '/api/v1/admin/audit-logs', {
    token: systemAdmin,
  })
  assert.equal(audit.status, 200)
  assert.deepEqual(audit.body, { auditLogs: [] })

  const adminHealth = await requestJson(server.origin, '/api/v1/admin/system-health', {
    token: adminToken(database),
  })
  assert.equal(adminHealth.status, 403)

  const health = await requestJson(server.origin, '/api/v1/admin/system-health', {
    token: systemAdmin,
  })
  assert.equal(health.status, 200)
  assert.equal(health.body.backend.status, 'online')
  assert.deepEqual(health.body.recentErrors, [])

  const removedPairingEndpoint = await requestJson(
    server.origin,
    '/api/v1/admin/system-health/public-display/pairing',
    { method: 'POST', token: systemAdmin, body: { pairingCode: 'ABCD2345' } },
  )
  assert.equal(removedPairingEndpoint.status, 404)

  const removedRevokeEndpoint = await requestJson(
    server.origin,
    '/api/v1/admin/system-health/public-display/revoke',
    { method: 'POST', token: systemAdmin },
  )
  assert.equal(removedRevokeEndpoint.status, 404)
})

test('prior-day ticket review and resolution require a System Admin and a reason', async (t) => {
  const database = new AdminHttpDatabase()
  database.staff.push(makeStaff({
    username: 'sysadmin1',
    displayName: 'System Admin One',
    role: 'system_admin',
  }))
  const server = await startTestServer(database)
  t.after(() => server.close())
  const path = '/api/v1/admin/prior-day-tickets'

  const unauthenticated = await requestJson(server.origin, path)
  assert.equal(unauthenticated.status, 401)

  const adminList = await requestJson(server.origin, path, {
    token: adminToken(database),
  })
  assert.equal(adminList.status, 403)

  const systemAdminToken = sessionToken(database, 'sysadmin1')
  const list = await requestJson(server.origin, path, { token: systemAdminToken })
  assert.equal(list.status, 200)
  assert.deepEqual(list.body, { tickets: [] })

  const missingReason = await requestJson(
    server.origin,
    `${path}/${randomUUID()}/expire`,
    { method: 'POST', token: systemAdminToken, body: {} },
  )
  assert.equal(missingReason.status, 400)

  const forbiddenResolution = await requestJson(
    server.origin,
    `${path}/${randomUUID()}/expire`,
    {
      method: 'POST',
      token: adminToken(database),
      body: { reason: 'Reviewed with the cashier.' },
    },
  )
  assert.equal(forbiddenResolution.status, 403)
})

test('database role diagnostic is read-only and restricted to System Admin', async (t) => {
  const database = new AdminHttpDatabase()
  database.staff.push(makeStaff({
    username: 'sysadmin1',
    displayName: 'System Admin One',
    role: 'system_admin',
  }))
  const server = await startTestServer(database)
  t.after(() => server.close())
  const path = '/api/v1/admin/system-health/database-role-diagnostic'

  const unauthenticated = await requestJson(server.origin, path)
  assert.equal(unauthenticated.status, 401)

  const admin = await requestJson(server.origin, path, {
    token: adminToken(database),
  })
  assert.equal(admin.status, 403)

  const systemAdmin = await requestJson(server.origin, path, {
    token: sessionToken(database, 'sysadmin1'),
  })
  assert.equal(systemAdmin.status, 200)
  assert.deepEqual(systemAdmin.body, {
    currentUser: 'queuemate_backend',
    rolbypassrls: false,
    tables: [
      {
        migration: '005',
        table: 'queue_tickets',
        exists: true,
        owner: 'queue_owner',
        ownedByCurrentUser: false,
      },
      {
        migration: '009',
        table: 'public_display_heartbeats',
        exists: true,
        owner: 'queue_owner',
        ownedByCurrentUser: false,
      },
    ],
  })
  const diagnosticQuery = database.calls.find(({ sql }) => (
    sql.includes('WITH required_tables(migration, table_name)')
  ))
  assert.ok(diagnosticQuery)
  assert.match(diagnosticQuery.sql, /FROM pg_roles/)
  assert.doesNotMatch(diagnosticQuery.sql, /\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|CREATE)\b/i)
  assert.deepEqual(diagnosticQuery.values, [])
})

test('admin can change window availability but cashiers cannot use the admin endpoint', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())
  const window = database.windows[0]
  const path = `/api/v1/admin/windows/${window.id}/status`

  const updated = await requestJson(server.origin, path, {
    method: 'PATCH',
    token: adminToken(database),
    body: { availabilityStatus: 'available' },
  })
  assert.equal(updated.status, 200)
  assert.deepEqual(updated.body, {
    windowNumber: 1,
    status: 'available',
  })
  assert.equal(window.availability_status, 'available')
  const audit = database.calls.find(({ sql, values }) => (
    sql.includes('INSERT INTO audit_logs')
    && values[3] === 'window.availability.changed'
  ))
  assert.ok(audit)
  assert.equal(audit.values[0], database.staff[0].id)

  const forbidden = await requestJson(server.origin, `/api/v1/admin/windows/${database.windows[1].id}/status`, {
    method: 'PATCH',
    token: sessionToken(database, 'cashier1'),
    body: { availabilityStatus: 'available' },
  })
  assert.equal(forbidden.status, 403)
})

test('admin can view cashier details and create a cashier without exposing secrets', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())
  const admin = adminToken(database)
  const windowId = database.windows[1].id

  const created = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: admin,
    body: {
      username: 'NewCashier',
      displayName: 'New Cashier',
      password: 'new-cashier-password',
      windowId,
    },
  })

  assert.equal(created.status, 201)
  assert.equal(created.body.username, 'newcashier')
  assert.equal(created.body.assignedWindow.id, windowId)
  assert.equal('password_hash' in created.body, false)
  assert.equal('password' in created.body, false)
  const stored = database.staff.find(({ id }) => id === created.body.id)
  assert.equal(stored.role, 'cashier')
  assert.equal(await bcrypt.compare('new-cashier-password', stored.password_hash), true)
  const creationAudit = database.calls.find(({ sql, values }) => (
    sql.includes('INSERT INTO audit_logs')
    && values[3] === 'staff.account.created'
  ))
  assert.ok(creationAudit)
  assert.equal(creationAudit.values[0], database.staff[0].id)
  assert.equal(JSON.stringify(creationAudit.values).includes('new-cashier-password'), false)

  const detail = await requestJson(
    server.origin,
    `/api/v1/admin/cashiers/${created.body.id}`,
    { token: admin },
  )
  assert.equal(detail.status, 200)
  assert.equal(detail.body.displayName, 'New Cashier')
  assert.equal('password_hash' in detail.body, false)
})

test('admin can create an unassigned cashier and see it in User Management', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())
  const existingStaff = database.staff.map(({
    id,
    username,
    display_name,
    role,
    is_active,
    assigned_window_id,
  }) => ({ id, username, display_name, role, is_active, assigned_window_id }))

  const created = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: adminToken(database),
    body: {
      username: 'unassigned',
      displayName: 'Unassigned Cashier',
      password: 'unassigned-cashier-password',
    },
  })

  assert.equal(created.status, 201)
  assert.equal(created.body.isActive, true)
  assert.equal(created.body.assignedWindow, null)
  const listed = await requestJson(server.origin, '/api/v1/admin/staff', {
    token: adminToken(database),
  })
  assert.equal(listed.status, 200)
  assert.ok(listed.body.staff.some((account) => (
    account.username === 'unassigned'
    && account.displayName === 'Unassigned Cashier'
    && account.role === 'cashier'
    && account.isActive === true
    && account.assignedWindow === null
  )))
  assert.deepEqual(
    database.staff
      .filter(({ id }) => existingStaff.some((existing) => existing.id === id))
      .map(({
        id,
        username,
        display_name,
        role,
        is_active,
        assigned_window_id,
      }) => ({ id, username, display_name, role, is_active, assigned_window_id })),
    existingStaff,
  )
})

test('cashier creation rejects duplicate usernames, assignments, admin roles, and invalid windows', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())
  const admin = adminToken(database)
  const initialCount = database.staff.length

  const duplicateUsername = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: admin,
    body: {
      username: 'CASHIER1',
      displayName: 'Duplicate User',
      password: 'another-cashier-password',
      windowId: database.windows[1].id,
    },
  })
  assert.equal(duplicateUsername.status, 409)
  assert.equal(duplicateUsername.body.error.message, 'Username is already in use')

  const missingFields = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: admin,
    body: {},
  })
  assert.equal(missingFields.status, 400)
  assert.equal(
    missingFields.body.error.message,
    'Request validation failed: username, displayName, password',
  )

  const invalidFields = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: admin,
    body: {
      username: 'x',
      displayName: '',
      password: 'short',
    },
  })
  assert.equal(invalidFields.status, 400)
  assert.equal(
    invalidFields.body.error.message,
    'Request validation failed: username, displayName, password',
  )

  const occupiedWindow = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: admin,
    body: {
      username: 'newcashier',
      displayName: 'New Cashier',
      password: 'another-cashier-password',
      windowId: database.windows[0].id,
    },
  })
  assert.equal(occupiedWindow.status, 409)

  const adminRole = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: admin,
    body: {
      username: 'newadmin',
      displayName: 'Not an Admin',
      password: 'another-cashier-password',
      windowId: database.windows[1].id,
      role: 'admin',
    },
  })
  assert.equal(adminRole.status, 400)

  const invalidWindow = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: admin,
    body: {
      username: 'newcashier',
      displayName: 'New Cashier',
      password: 'another-cashier-password',
      windowId: 'not-a-uuid',
    },
  })
  assert.equal(invalidWindow.status, 400)

  const missingWindow = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: admin,
    body: {
      username: 'newcashier',
      displayName: 'New Cashier',
      password: 'another-cashier-password',
      windowId: randomUUID(),
    },
  })
  assert.equal(missingWindow.status, 404)
  assert.equal(database.staff.length, initialCount)
})

test('cashier creation reports the missing flexible-assignment migration', async (t) => {
  const database = new AdminHttpDatabase()
  database.insertFailure = Object.assign(
    new Error('database details must not be sent to the client'),
    { code: '23514', constraint: 'staff_window_role_check' },
  )
  const server = await startTestServer(database)
  t.after(() => server.close())
  const logs = []
  t.mock.method(console, 'error', (...args) => logs.push(args))

  const response = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: adminToken(database),
    body: {
      username: 'unassigned',
      displayName: 'Unassigned Cashier',
      password: 'unassigned-cashier-password',
    },
  })

  assert.equal(response.status, 503)
  assert.match(response.body.error.message, /migrations 002 and 003/)
  assert.doesNotMatch(response.body.error.message, /database details/)
  assert.deepEqual(logs, [
    [
      'Cashier assignment schema blocks an unassigned account',
      { code: '23514', constraint: 'staff_window_role_check' },
    ],
    ['System health error could not be recorded', 'unknown'],
  ])
  assert.equal(database.staff.length, 3)
})

test('database username conflicts return a specific duplicate message', async (t) => {
  const database = new AdminHttpDatabase()
  database.insertFailure = Object.assign(
    new Error('unique constraint details'),
    { code: '23505', constraint: 'staff_username_key' },
  )
  const server = await startTestServer(database)
  t.after(() => server.close())

  const response = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: adminToken(database),
    body: {
      username: 'duplicate-race',
      displayName: 'Duplicate Race',
      password: 'duplicate-race-password',
    },
  })

  assert.equal(response.status, 409)
  assert.equal(response.body.error.message, 'Username is already in use')
  assert.equal(database.staff.length, 3)
})

test('database read failures return service unavailable and log safe diagnostics', async (t) => {
  const database = new AdminHttpDatabase()
  database.staffListFailure = Object.assign(
    new Error('syntax error at or near "missing_table"'),
    {
      code: '42601',
      position: '37',
      where: 'PL/pgSQL function example() line 2 at SQL statement',
      constraint: 'staff_read_constraint',
      table: 'staff',
      column: 'password_hash',
      parameters: ['secret-parameter'],
      password: 'secret-password',
      token: 'secret-token',
      connectionString: 'postgres://secret-connection',
    },
  )
  const server = await startTestServer(database)
  t.after(() => server.close())
  const logs = []
  t.mock.method(console, 'error', (...args) => logs.push(args))

  const response = await requestJson(server.origin, '/api/v1/admin/staff', {
    token: adminToken(database),
  })

  assert.equal(response.status, 503)
  assert.equal(
    response.body.error.message,
    'A database operation failed. Please try again; contact an administrator if it continues.',
  )
  assert.doesNotMatch(
    JSON.stringify(response.body),
    /syntax error|password_hash|secret-/,
  )
  assert.deepEqual(logs, [
    [
      'Database operation failed',
      {
        name: 'Error',
        code: '42601',
        message: 'syntax error at or near "missing_table"',
        position: '37',
        where: 'PL/pgSQL function example() line 2 at SQL statement',
        constraint: 'staff_read_constraint',
        table: 'staff',
        column: 'password_hash',
      },
    ],
    ['System health error could not be recorded', 'unknown'],
  ])
})

test('admin can update cashier details and reassign to an unoccupied window', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())
  const admin = adminToken(database)
  const cashier = database.staff.find(({ username }) => username === 'cashier1')
  const cashierSession = sessionToken(database, 'cashier1')

  const updated = await requestJson(
    server.origin,
    `/api/v1/admin/cashiers/${cashier.id}`,
    {
      method: 'PATCH',
      token: admin,
      body: {
        displayName: 'Updated Cashier',
        windowId: database.windows[1].id,
      },
    },
  )

  assert.equal(updated.status, 200)
  assert.equal(updated.body.displayName, 'Updated Cashier')
  assert.equal(updated.body.assignedWindow.id, database.windows[1].id)
  const updateAudit = database.calls.find(({ sql, values }) => (
    sql.includes('INSERT INTO audit_logs')
    && values[3] === 'staff.account.updated'
  ))
  assert.ok(updateAudit)
  assert.equal(updateAudit.values[0], database.staff[0].id)

  const revokedSession = await requestJson(
    server.origin,
    '/api/v1/cashier/me',
    { token: cashierSession },
  )
  assert.equal(revokedSession.status, 401)

  const windows = await requestJson(server.origin, '/api/v1/admin/windows', {
    token: admin,
  })
  assert.equal(
    windows.body.windows.find((window) => window.id === database.windows[1].id)
      .assignedCashier.id,
    cashier.id,
  )
})

test('admin can release a cashier assignment but cannot release a window with a serving ticket', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())
  const admin = adminToken(database)
  const cashier = database.staff.find(({ username }) => username === 'cashier1')
  const path = `/api/v1/admin/cashiers/${cashier.id}`

  database.tickets.push({
    id: 'serving-ticket',
    window_id: cashier.assigned_window_id,
    status: 'serving',
  })
  const blocked = await requestJson(server.origin, path, {
    method: 'PATCH',
    token: admin,
    body: { windowId: null },
  })
  assert.equal(blocked.status, 409)
  assert.equal(cashier.assigned_window_id, database.windows[0].id)

  database.tickets = []
  const released = await requestJson(server.origin, path, {
    method: 'PATCH',
    token: admin,
    body: { windowId: null },
  })
  assert.equal(released.status, 200)
  assert.equal(released.body.assignedWindow, null)
  assert.equal(
    database.staff.find(({ id }) => id === cashier.id).assigned_window_id,
    null,
  )
})

test('deactivation preserves historical assignments, revokes sessions, and permits takeover', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())
  const admin = adminToken(database)
  const cashier = database.staff.find(({ username }) => username === 'cashier1')
  const cashierSession = sessionToken(database, 'cashier1')

  const deactivated = await requestJson(
    server.origin,
    `/api/v1/admin/cashiers/${cashier.id}/status`,
    {
      method: 'PATCH',
      token: admin,
      body: { isActive: false },
    },
  )
  assert.equal(deactivated.status, 200)
  assert.equal(deactivated.body.isActive, false)
  assert.equal(deactivated.body.assignedWindow.id, database.windows[0].id)

  const oldSession = await requestJson(
    server.origin,
    '/api/v1/cashier/me',
    { token: cashierSession },
  )
  assert.equal(oldSession.status, 401)

  const replacement = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: admin,
    body: {
      username: 'replacement',
      displayName: 'Replacement Cashier',
      password: 'replacement-password',
      windowId: database.windows[0].id,
    },
  })
  assert.equal(replacement.status, 201)

  const oldAccount = await requestJson(
    server.origin,
    `/api/v1/admin/cashiers/${cashier.id}`,
    { token: admin },
  )
  assert.equal(oldAccount.body.isActive, false)
  assert.equal(oldAccount.body.assignedWindow.id, database.windows[0].id)
})

test('reactivation requires an unoccupied active window and admin accounts cannot be deactivated', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())
  const admin = adminToken(database)
  const retired = database.staff.find(({ username }) => username === 'retired1')
  retired.is_active = true
  const staleSession = sessionToken(database, 'retired1')
  retired.is_active = false

  const replacement = await requestJson(server.origin, '/api/v1/admin/cashiers', {
    method: 'POST',
    token: admin,
    body: {
      username: 'replacement',
      displayName: 'Replacement Cashier',
      password: 'replacement-password',
      windowId: database.windows[2].id,
    },
  })
  assert.equal(replacement.status, 201)

  const blockedReactivation = await requestJson(
    server.origin,
    `/api/v1/admin/cashiers/${retired.id}/status`,
    {
      method: 'PATCH',
      token: admin,
      body: { isActive: true },
    },
  )
  assert.equal(blockedReactivation.status, 409)

  const releaseWindow = await requestJson(
    server.origin,
    `/api/v1/admin/cashiers/${replacement.body.id}/status`,
    {
      method: 'PATCH',
      token: admin,
      body: { isActive: false },
    },
  )
  assert.equal(releaseWindow.status, 200)

  const reactivated = await requestJson(
    server.origin,
    `/api/v1/admin/cashiers/${retired.id}/status`,
    {
      method: 'PATCH',
      token: admin,
      body: { isActive: true },
    },
  )
  assert.equal(reactivated.status, 200)
  assert.equal(reactivated.body.isActive, true)

  const oldSession = await requestJson(
    server.origin,
    '/api/v1/cashier/me',
    { token: staleSession },
  )
  assert.equal(oldSession.status, 401)

  const adminDeactivation = await requestJson(
    server.origin,
    `/api/v1/admin/cashiers/${database.staff[0].id}/status`,
    {
      method: 'PATCH',
      token: admin,
      body: { isActive: false },
    },
  )
  assert.equal(adminDeactivation.status, 409)
  assert.equal(database.staff[0].is_active, true)
})

test('invalid cashier updates do not partially modify the account', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())
  const admin = adminToken(database)
  const cashier = database.staff.find(({ username }) => username === 'cashier1')
  const originalName = cashier.display_name

  const invalid = await requestJson(
    server.origin,
    `/api/v1/admin/cashiers/${cashier.id}`,
    {
      method: 'PATCH',
      token: admin,
      body: {
        username: 'retired1',
        displayName: 'Must Not Be Applied',
      },
    },
  )
  assert.equal(invalid.status, 409)
  assert.equal(cashier.display_name, originalName)
  assert.equal(cashier.username, 'cashier1')
})

test('admin receives an actionable error when assigning an inactive cashier', async (t) => {
  const database = new AdminHttpDatabase()
  const server = await startTestServer(database)
  t.after(() => server.close())
  const retired = database.staff.find(({ username }) => username === 'retired1')

  const response = await requestJson(
    server.origin,
    `/api/v1/admin/cashiers/${retired.id}`,
    {
      method: 'PATCH',
      token: adminToken(database),
      body: { windowId: database.windows[3].id },
    },
  )

  assert.equal(response.status, 409)
  assert.equal(
    response.body.error.message,
    'Reactivate the cashier before assigning a window',
  )
  assert.equal(retired.assigned_window_id, database.windows[2].id)
})
