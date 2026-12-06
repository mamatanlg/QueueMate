import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clearCallIdempotencyKey,
  getCallIdempotencyKey,
  getPhoneNotificationStatusLabel,
  getCallOperationId,
  getPreparedTicket,
  isSkipAvailable,
} from './cashier-workflow.js'

class MemoryStorage {
  values = new Map()

  getItem(key) {
    return this.values.get(key) ?? null
  }

  setItem(key, value) {
    this.values.set(key, String(value))
  }

  removeItem(key) {
    this.values.delete(key)
  }
}

test('prepares the oldest waiting ticket without calling it', () => {
  const waiting = [
    { number: '001', businessDate: '2026-12-06', status: 'waiting' },
    { number: '002', businessDate: '2026-12-06', status: 'waiting' },
  ]

  assert.equal(getPreparedTicket(null, waiting), waiting[0])
  assert.equal(getPreparedTicket({ number: '000', status: 'serving' }, waiting).number, '000')
  assert.equal(getPreparedTicket(null, []), null)
  assert.equal(waiting[0].status, 'waiting')
  assert.equal(getCallOperationId(waiting[0]), '2026-12-06:001')
  assert.equal(getCallOperationId({ number: '001' }), null)
})

test('reuses the persisted idempotency key after reload while a call outcome is uncertain', () => {
  const storage = new MemoryStorage()
  let generated = 0
  const createKey = () => `call-${++generated}`
  const callContext = {
    cashierId: 'cashier-torres',
    windowId: 1,
    ticket: { number: '001', businessDate: '2026-12-06' },
  }

  const initialKey = getCallIdempotencyKey(storage, callContext, createKey)
  assert.equal(initialKey, 'call-1')

  const keyAfterReload = getCallIdempotencyKey(
    storage,
    { ...callContext, ticket: { ...callContext.ticket, status: 'serving' } },
    createKey,
  )
  assert.equal(keyAfterReload, initialKey)
  assert.equal(generated, 1)
})

test('replaces the persisted key when cashier, window, or active ticket changes', () => {
  const storage = new MemoryStorage()
  let generated = 0
  const createKey = () => `call-${++generated}`
  const baseContext = {
    cashierId: 'cashier-torres',
    windowId: 1,
    ticket: { number: '001', businessDate: '2026-12-06' },
  }

  const firstKey = getCallIdempotencyKey(storage, baseContext, createKey)
  const changedTicketKey = getCallIdempotencyKey(storage, {
    ...baseContext,
    ticket: { ...baseContext.ticket, number: '002' },
  }, createKey)
  assert.notEqual(changedTicketKey, firstKey)

  const changedWindowKey = getCallIdempotencyKey(storage, {
    ...baseContext,
    windowId: 2,
  }, createKey)
  assert.notEqual(changedWindowKey, changedTicketKey)

  const changedCashierKey = getCallIdempotencyKey(storage, {
    ...baseContext,
    cashierId: 'cashier-santos',
  }, createKey)
  assert.notEqual(changedCashierKey, changedWindowKey)
  assert.equal(storage.values.size, 1)
})

test('clears the persisted key only when the matching call succeeds', () => {
  const storage = new MemoryStorage()
  let generated = 0
  const createKey = () => `call-${++generated}`
  const callContext = {
    cashierId: 'cashier-torres',
    windowId: 1,
    ticket: { number: '001', businessDate: '2026-12-06' },
  }
  const firstKey = getCallIdempotencyKey(storage, callContext, createKey)

  assert.equal(clearCallIdempotencyKey(storage, callContext, 'another-key'), false)
  assert.equal(getCallIdempotencyKey(storage, callContext, createKey), firstKey)
  assert.equal(clearCallIdempotencyKey(storage, callContext, firstKey), true)
  assert.equal(
    getCallIdempotencyKey(storage, callContext, createKey),
    'call-2',
  )
})

test('makes Skip available only after three persisted call attempts', () => {
  assert.equal(isSkipAvailable(0), false)
  assert.equal(isSkipAvailable(1), false)
  assert.equal(isSkipAvailable(2), false)
  assert.equal(isSkipAvailable(3), true)
  assert.equal(isSkipAvailable(3.5), false)
})

test('shows phone notification states without treating provider acceptance as delivery', () => {
  assert.equal(getPhoneNotificationStatusLabel({
    status: 'no_registered_device',
  }), 'No registered student device')
  assert.equal(getPhoneNotificationStatusLabel({ status: 'pending' }), 'Notification pending')
  assert.equal(getPhoneNotificationStatusLabel({
    status: 'pending',
    failedCount: 1,
  }), 'Notification pending (1 device failed)')
  assert.equal(getPhoneNotificationStatusLabel({
    status: 'accepted_by_provider',
    registeredDeviceCount: 2,
    deliveryCount: 2,
    acceptedCount: 1,
    failedCount: 1,
  }), 'Accepted by notification provider (1/2 devices accepted; 1 failed)')
  assert.equal(getPhoneNotificationStatusLabel({
    status: 'receipt_confirmed',
    registeredDeviceCount: 2,
    deliveryCount: 2,
    receiptConfirmedCount: 1,
    pendingCount: 1,
  }), 'Delivery receipt confirmed (1/2 devices; 1 pending)')
  assert.equal(getPhoneNotificationStatusLabel({ status: 'failed' }), 'Delivery failed')
  assert.equal(getPhoneNotificationStatusLabel(null), 'Notification status unavailable')
})
