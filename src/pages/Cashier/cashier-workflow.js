const CALL_IDEMPOTENCY_STORAGE_KEY = 'queuemate.cashier.call.v1'

export function getPreparedTicket(currentTicket, waitingTickets) {
  return currentTicket ?? waitingTickets[0] ?? null
}

export function getCallOperationId(ticket) {
  if (!ticket
    || typeof ticket.businessDate !== 'string'
    || !ticket.businessDate
    || typeof ticket.number !== 'string'
    || !ticket.number) {
    return null
  }
  return `${ticket.businessDate}:${ticket.number}`
}

function getCallOperationScope({ cashierId, windowId, ticket }) {
  const operationId = getCallOperationId(ticket)
  if (!cashierId || windowId === null || windowId === undefined || !operationId) {
    throw new Error('A cashier, assigned window, and ticket are required before calling.')
  }

  return {
    cashierId: String(cashierId),
    windowId: String(windowId),
    operationId,
  }
}

function readCallIdempotencyRecord(storage) {
  const serializedRecord = storage.getItem(CALL_IDEMPOTENCY_STORAGE_KEY)
  if (serializedRecord === null) return null

  let record
  try {
    record = JSON.parse(serializedRecord)
  } catch {
    throw new Error('Saved CALL / RECALL retry data is invalid; no call was sent.')
  }

  if (!record
    || typeof record.cashierId !== 'string'
    || typeof record.windowId !== 'string'
    || typeof record.operationId !== 'string'
    || typeof record.idempotencyKey !== 'string'
    || !record.idempotencyKey) {
    throw new Error('Saved CALL / RECALL retry data is invalid; no call was sent.')
  }

  return record
}

function matchesCallOperation(record, scope) {
  return record.cashierId === scope.cashierId
    && record.windowId === scope.windowId
    && record.operationId === scope.operationId
}

export function getCallIdempotencyKey(storage, callContext, createKey = () => crypto.randomUUID()) {
  const scope = getCallOperationScope(callContext)
  const existing = readCallIdempotencyRecord(storage)
  if (existing && matchesCallOperation(existing, scope)) {
    return existing.idempotencyKey
  }

  const idempotencyKey = createKey()
  storage.setItem(CALL_IDEMPOTENCY_STORAGE_KEY, JSON.stringify({
    ...scope,
    idempotencyKey,
  }))
  return idempotencyKey
}

export function clearCallIdempotencyKey(storage, callContext, idempotencyKey) {
  const scope = getCallOperationScope(callContext)
  const existing = readCallIdempotencyRecord(storage)
  if (!existing
    || !matchesCallOperation(existing, scope)
    || existing.idempotencyKey !== idempotencyKey) {
    return false
  }

  storage.removeItem(CALL_IDEMPOTENCY_STORAGE_KEY)
  return true
}

export function isSkipAvailable(callAttempts) {
  return Number.isInteger(callAttempts) && callAttempts >= 3
}

export function getPhoneNotificationStatusLabel(notificationStatus) {
  if (!notificationStatus) return 'Notification status unavailable'

  const totalDevices = Math.max(
    notificationStatus.registeredDeviceCount ?? 0,
    notificationStatus.deliveryCount ?? 0,
    notificationStatus.acceptedCount ?? 0,
    notificationStatus.receiptConfirmedCount ?? 0,
  )
  const additionalDeliveryStates = []
  if (notificationStatus.status === 'receipt_confirmed' && notificationStatus.acceptedCount > 0) {
    additionalDeliveryStates.push(`${notificationStatus.acceptedCount} accepted`)
  }
  if (notificationStatus.pendingCount > 0) {
    additionalDeliveryStates.push(`${notificationStatus.pendingCount} pending`)
  }
  if (notificationStatus.failedCount > 0) {
    additionalDeliveryStates.push(`${notificationStatus.failedCount} failed`)
  }
  const additionalDeliveryDetails = additionalDeliveryStates.length
    ? `; ${additionalDeliveryStates.join(', ')}`
    : ''

  switch (notificationStatus.status) {
    case 'no_registered_device':
      return 'No registered student device'
    case 'pending':
      return notificationStatus.failedCount > 0
        ? `Notification pending (${notificationStatus.failedCount} device${notificationStatus.failedCount === 1 ? '' : 's'} failed)`
        : 'Notification pending'
    case 'accepted_by_provider':
      return `Accepted by notification provider (${notificationStatus.acceptedCount}/${totalDevices} devices accepted${additionalDeliveryDetails})`
    case 'receipt_confirmed':
      return `Delivery receipt confirmed (${notificationStatus.receiptConfirmedCount}/${totalDevices} devices${additionalDeliveryDetails})`
    case 'failed':
      return 'Delivery failed'
    default:
      return 'Notification status unavailable'
  }
}
