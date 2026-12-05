import assert from 'node:assert/strict'
import { createCipheriv, createHash } from 'node:crypto'
import test from 'node:test'
import {
  buildExpoPushMessage,
  dispatchExpoPushNotification,
  isExpoPushToken,
  processPendingExpoPushNotifications,
  processExpoPushReceipts,
  registerTicketPushToken,
} from '../src/services/push-notification-service.js'

const encryptionKey = Buffer.alloc(32, 7).toString('base64')
const expoPushToken = 'ExponentPushToken[abc123_XYZ]'
const ticketAccessToken = 'a'.repeat(43)

function encryptExpoPushTokenForTest(token) {
  const iv = Buffer.alloc(12, 3)
  const cipher = createCipheriv('aes-256-gcm', Buffer.alloc(32, 7), iv)
  const ciphertext = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final(),
  ])
  return {
    expo_push_token_ciphertext: ciphertext.toString('base64'),
    expo_push_token_iv: iv.toString('base64'),
    expo_push_token_auth_tag: cipher.getAuthTag().toString('base64'),
  }
}

function createDatabase({ transactionQuery, query }) {
  const calls = []
  return {
    calls,
    async connect() {
      return {
        async query(sql, values = []) {
          calls.push({ sql, values, transaction: true })
          if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] }
          return transactionQuery(sql, values)
        },
        release() {},
      }
    },
    async query(sql, values = []) {
      calls.push({ sql, values, transaction: false })
      return query(sql, values)
    },
  }
}

test('push tokens are validated and called message data is safe and complete', () => {
  assert.equal(isExpoPushToken(expoPushToken), true)
  assert.equal(isExpoPushToken('not-a-push-token'), false)

  const message = buildExpoPushMessage({
    ticketId: 'ticket-1',
    alertType: 'called',
    ticketNumber: '001',
    windowNumber: 2,
    callId: 'call-history-id-1',
  }, expoPushToken)

  assert.equal(message.to, expoPushToken)
  assert.equal(message.body, 'Ticket 001 is now being called. Please proceed to Window 2.')
  assert.equal(message.channelId, 'queuemate-called-v1')
  assert.equal(message.sound, 'called.wav')
  assert.deepEqual(message.data, {
    ticketId: 'ticket-1',
    eventType: 'called',
    ticketNumber: '001',
    windowNumber: 2,
    callId: 'call-history-id-1',
    callAttempt: 1,
  })
  assert.equal(JSON.stringify(message).includes(ticketAccessToken), false)
})

test('near-turn push messages identify the ticket and tell the student to get ready', () => {
  const message = buildExpoPushMessage({
    ticketId: 'ticket-5',
    alertType: 'near_turn',
    ticketNumber: '005',
  }, expoPushToken)

  assert.equal(message.body, 'Ticket 005 is approaching. Please get ready.')
  assert.equal(message.channelId, 'queuemate-near-turn-v1')
  assert.equal(message.sound, 'near-turn.wav')
  assert.deepEqual(message.data, {
    ticketId: 'ticket-5',
    eventType: 'near_turn',
    ticketNumber: '005',
  })
})

test('registration authenticates the ticket and dispatches its encrypted token to Expo', async () => {
  let encryptedToken
  const database = createDatabase({
    transactionQuery(sql, values) {
      if (sql.includes('FROM queue_tickets')) {
        assert.deepEqual(values, [
          'ticket-1',
          createHash('sha256').update(ticketAccessToken).digest('hex'),
        ])
        return { rows: [{ id: 'ticket-1', status: 'waiting' }] }
      }
      if (sql.includes('INSERT INTO ticket_push_subscriptions')) {
        assert.equal(values[0], 'ticket-1')
        assert.equal(values[1], createHash('sha256').update(expoPushToken).digest('hex'))
        assert.notEqual(values[2], expoPushToken)
        encryptedToken = {
          expo_push_token_ciphertext: values[2],
          expo_push_token_iv: values[3],
          expo_push_token_auth_tag: values[4],
        }
        return { rows: [] }
      }
      if (sql.includes("delivery_status = 'pending'")) return { rows: [] }
      throw new Error(`Unexpected transaction query: ${sql}`)
    },
    query() {
      throw new Error('No direct query expected during registration')
    },
  })

  const registered = await registerTicketPushToken({
    database,
    ticketId: 'ticket-1',
    accessToken: ticketAccessToken,
    expoPushToken,
    tokenEncryptionKey: encryptionKey,
  })
  assert.deepEqual(registered, { registered: true })

  let expoRequest
  const notificationDatabase = createDatabase({
    transactionQuery(sql, values) {
      if (sql.includes('SELECT n.id, n.ticket_id')) {
        assert.match(sql, /FROM queue_history h/)
        assert.match(sql, /callAttempt/)
        assert.deepEqual(values, ['notification-1'])
        return {
          rows: [{
            id: 'notification-1',
            ticket_id: 'ticket-1',
            alert_type: 'called',
            queue_number: 1,
            call_id: 'call-history-id-1',
            status: 'serving',
            window_number: 2,
          }],
        }
      }
      if (sql.includes("SET delivery_status = 'pending'")) {
        assert.deepEqual(values, ['notification-1', 10 * 60 * 1000])
        return { rows: [] }
      }
      if (sql.includes('SELECT id') && sql.includes('ticket_push_subscriptions')) {
        assert.deepEqual(values, ['ticket-1'])
        return { rows: [{ id: 'subscription-1' }] }
      }
      if (sql.includes('INSERT INTO notification_push_deliveries')) {
        assert.deepEqual(values, ['notification-1', 'subscription-1'])
        return { rows: [] }
      }
      if (sql.includes('WITH claimable AS')) {
        assert.deepEqual(values, ['notification-1'])
        return { rows: [{ id: 'delivery-1' }] }
      }
      if (sql.includes('SELECT delivery.id, subscription.id')) {
        return {
          rows: [{
            id: 'delivery-1',
            subscription_id: 'subscription-1',
            expo_push_token_hash: createHash('sha256').update(expoPushToken).digest('hex'),
            ...encryptedToken,
          }],
        }
      }
      throw new Error(`Unexpected transaction query: ${sql}`)
    },
    query(sql, values) {
      if (sql.includes("SET delivery_status = 'accepted'")) {
        assert.deepEqual(values, ['delivery-1', 'expo-ticket-1'])
        return { rows: [] }
      }
      if (sql.includes('UPDATE notifications')) {
        assert.deepEqual(values, ['notification-1'])
        return { rows: [] }
      }
      throw new Error(`Unexpected direct query: ${sql}`)
    },
  })

  await dispatchExpoPushNotification({
    database: notificationDatabase,
    notificationId: 'notification-1',
    tokenEncryptionKey: encryptionKey,
    fetchImpl: async (url, options) => {
      expoRequest = { url, options }
      return {
        ok: true,
        async json() {
          return { data: [{ status: 'ok', id: 'expo-ticket-1' }] }
        },
      }
    },
    logger: { warn() {}, error() {} },
  })

  const message = JSON.parse(expoRequest.options.body)[0]
  assert.equal(expoRequest.url, 'https://exp.host/--/api/v2/push/send')
  assert.equal(message.to, expoPushToken)
  assert.equal(message.body, 'Ticket 001 is now being called. Please proceed to Window 2.')
  assert.equal(message.channelId, 'queuemate-called-v1')
  assert.deepEqual(message.data, {
    ticketId: 'ticket-1',
    eventType: 'called',
    ticketNumber: '001',
    windowNumber: 2,
    callId: 'call-history-id-1',
    callAttempt: 1,
  })
  assert.equal(JSON.stringify(message).includes(ticketAccessToken), false)
  assert.equal(
    notificationDatabase.calls.some(({ sql }) => sql.includes('SKIP LOCKED')),
    true,
  )
})

test('repeated dispatch does not send the same ticket event twice', async () => {
  let notificationStatus = 'pending'
  let deliveryStatus = 'missing'
  let expoSendCount = 0
  const encryptedToken = encryptExpoPushTokenForTest(expoPushToken)
  const database = createDatabase({
    transactionQuery(sql) {
      if (sql.includes('SELECT n.id, n.ticket_id')) {
        return notificationStatus === 'pending'
          ? {
            rows: [{
              id: 'notification-1',
              ticket_id: 'ticket-1',
              alert_type: 'called',
              queue_number: 1,
              ticketNumber: '001',
              status: 'serving',
              window_number: 2,
            }],
          }
          : { rows: [] }
      }
      if (sql.includes("SET delivery_status = 'pending'")) return { rows: [] }
      if (sql.includes('FROM ticket_push_subscriptions')) {
        return { rows: [{ id: 'subscription-1' }] }
      }
      if (sql.includes('INSERT INTO notification_push_deliveries')) {
        if (deliveryStatus === 'missing') deliveryStatus = 'pending'
        return { rows: [] }
      }
      if (sql.includes('WITH claimable AS')) {
        if (deliveryStatus !== 'pending') return { rows: [] }
        deliveryStatus = 'sending'
        return { rows: [{ id: 'delivery-1' }] }
      }
      if (sql.includes('SELECT delivery.id, subscription.id')) {
        return {
          rows: [{
            id: 'delivery-1',
            subscription_id: 'subscription-1',
            expo_push_token_hash: createHash('sha256').update(expoPushToken).digest('hex'),
            ...encryptedToken,
          }],
        }
      }
      throw new Error(`Unexpected transaction query: ${sql}`)
    },
    query(sql) {
      if (sql.includes("SET delivery_status = 'accepted'")) {
        deliveryStatus = 'accepted'
        return { rows: [] }
      }
      if (sql.includes('UPDATE notifications')) {
        notificationStatus = 'sent'
        return { rows: [] }
      }
      throw new Error(`Unexpected direct query: ${sql}`)
    },
  })
  const fetchImpl = async () => {
    expoSendCount += 1
    return {
      ok: true,
      async json() {
        return { data: [{ status: 'ok', id: 'expo-ticket-1' }] }
      },
    }
  }

  await dispatchExpoPushNotification({
    database,
    notificationId: 'notification-1',
    tokenEncryptionKey: encryptionKey,
    fetchImpl,
    logger: { warn() {}, error() {} },
  })
  await dispatchExpoPushNotification({
    database,
    notificationId: 'notification-1',
    tokenEncryptionKey: encryptionKey,
    fetchImpl,
    logger: { warn() {}, error() {} },
  })

  assert.equal(expoSendCount, 1)
  assert.equal(deliveryStatus, 'accepted')
  assert.equal(notificationStatus, 'sent')
})

test('terminal tickets are not sent push alerts', async () => {
  for (const status of ['completed', 'skipped', 'expired']) {
    let fetchCalled = false
    let markedFailed = false
    const database = createDatabase({
      transactionQuery(sql) {
        if (sql.includes('SELECT n.id, n.ticket_id')) {
          return {
            rows: [{
              id: 'notification-1',
              ticket_id: 'ticket-1',
              alert_type: 'called',
              queue_number: 1,
              status,
              window_number: 2,
            }],
          }
        }
        if (sql.includes('UPDATE notifications')) {
          markedFailed = true
          return { rows: [] }
        }
        throw new Error(`Unexpected transaction query: ${sql}`)
      },
      query() {
        throw new Error('No direct query expected for an ineligible ticket')
      },
    })

    await dispatchExpoPushNotification({
      database,
      notificationId: 'notification-1',
      tokenEncryptionKey: encryptionKey,
      fetchImpl: async () => {
        fetchCalled = true
        throw new Error('Unexpected Expo request')
      },
    })

    assert.equal(fetchCalled, false, `${status} tickets must not receive push alerts`)
    assert.equal(markedFailed, true)
  }
})

test('push outbox scans only pending notifications with active ticket registrations', async () => {
  let query
  const database = {
    async query(sql) {
      query = sql
      return { rows: [] }
    },
  }

  await processPendingExpoPushNotifications({ database })

  assert.match(query, /notification\.delivery_status = 'pending'/)
  assert.match(query, /subscription\.ticket_id = notification\.ticket_id/)
  assert.match(query, /subscription\.is_active = true/)
})

test('Expo device-not-registered receipts deactivate that push token', async () => {
  const calls = []
  const database = {
    async query(sql, values = []) {
      calls.push({ sql, values })
      if (sql.includes('SELECT delivery.id, delivery.notification_id')) {
        assert.deepEqual(values, [15 * 60 * 1000])
        return {
          rows: [{
            id: 'delivery-1',
            notification_id: 'notification-1',
            expo_ticket_id: 'expo-ticket-1',
            expo_push_token_hash: 'b'.repeat(64),
          }],
        }
      }
      return { rows: [] }
    },
  }

  await processExpoPushReceipts({
    database,
    fetchImpl: async (_url, options) => {
      assert.deepEqual(JSON.parse(options.body), { ids: ['expo-ticket-1'] })
      return {
        ok: true,
        async json() {
          return {
            data: {
              'expo-ticket-1': {
                status: 'error',
                details: { error: 'DeviceNotRegistered' },
              },
            },
          }
        },
      }
    },
    logger: { warn() {}, error() {} },
  })

  assert.equal(calls.some(({ sql }) => sql.includes('SET is_active = false')), true)
  assert.equal(calls.some(({ sql }) => sql.includes('SET delivery_status = $2')), true)
  assert.equal(calls.some(({ sql }) => sql.includes('UPDATE notifications')), true)
})
