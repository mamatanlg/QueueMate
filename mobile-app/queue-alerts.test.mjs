import assert from 'node:assert/strict'
import test from 'node:test'
import {
  claimAlertOnce,
  getTicketView,
  hasReachedNearTurn,
  isCalledTransition,
  isTerminalStatus,
  parseTicketAlertEvent,
  triggerAlertOnce,
} from './queue-alerts.mjs'

test('near-turn threshold uses actual waiting position and configured offset', () => {
  assert.equal(hasReachedNearTurn({
    status: 'waiting',
    queuePosition: 6,
    nearTurnOffset: 5,
  }), false)
  assert.equal(hasReachedNearTurn({
    status: 'waiting',
    queuePosition: 5,
    nearTurnOffset: 5,
  }), true)
  assert.equal(hasReachedNearTurn({
    status: 'waiting',
    queuePosition: 2,
    nearTurnOffset: 5,
  }), true)
})

test('near-turn alerts are not shown for non-waiting or invalid position data', () => {
  for (const ticket of [
    { status: 'serving', queuePosition: 1, nearTurnOffset: 5 },
    { status: 'completed', queuePosition: 1, nearTurnOffset: 5 },
    { status: 'skipped', queuePosition: 1, nearTurnOffset: 5 },
    { status: 'waiting', queuePosition: 0, nearTurnOffset: 5 },
    { status: 'waiting', queuePosition: 1, nearTurnOffset: null },
  ]) {
    assert.equal(hasReachedNearTurn(ticket), false)
  }
})

test('called alerts are triggered only on transition into serving', () => {
  assert.equal(isCalledTransition('waiting', 'serving'), true)
  assert.equal(isCalledTransition('serving', 'serving'), false)
  assert.equal(isCalledTransition('waiting', 'completed'), false)
})

test('call alerts deduplicate by call attempt while other events remain single-shot', () => {
  const alertedEvents = new Set()
  assert.equal(claimAlertOnce(alertedEvents, 'ticket-a', 'near-turn'), true)
  assert.equal(claimAlertOnce(alertedEvents, 'ticket-a', 'near-turn'), false)
  assert.equal(claimAlertOnce(alertedEvents, 'ticket-a', 'called', '1'), true)
  assert.equal(claimAlertOnce(alertedEvents, 'ticket-a', 'called', '1'), false)
  assert.equal(claimAlertOnce(alertedEvents, 'ticket-a', 'called', '2'), true)
  assert.equal(claimAlertOnce(alertedEvents, 'ticket-b', 'near-turn'), true)
})

test('polling, socket, and push call alerts share one event ID', () => {
  const callId = 'call-history-id-1'
  const pollingEvent = { ticketId: 'ticket-a', eventType: 'called', callId }
  const socketEvent = { ticketId: 'ticket-a', eventType: 'called', callId }
  const pushEvent = parseTicketAlertEvent({
    ticketId: 'ticket-a',
    eventType: 'called',
    callId,
    callAttempt: 1,
  })
  const alertedEvents = new Set()

  assert.equal(pollingEvent.callId, socketEvent.callId)
  assert.equal(pollingEvent.callId, pushEvent.eventId)
  assert.equal(claimAlertOnce(alertedEvents, 'ticket-a', 'called', pollingEvent.callId), true)
  assert.equal(claimAlertOnce(alertedEvents, 'ticket-a', 'called', socketEvent.callId), false)
  assert.equal(claimAlertOnce(alertedEvents, 'ticket-a', 'called', pushEvent.eventId), false)
  assert.equal(claimAlertOnce(alertedEvents, 'ticket-a', 'called', 'call-history-id-2'), true)
})

test('near-turn and called effects each play sound and vibrate only once', () => {
  const alertedEvents = new Set()
  const effects = { sound: 0, vibration: 0 }

  for (const eventType of ['near-turn', 'called']) {
    const eventEffects = {
      playSound: () => { effects.sound += 1 },
      vibrate: () => { effects.vibration += 1 },
    }
    assert.equal(
      triggerAlertOnce(alertedEvents, 'ticket-a', eventType, eventEffects, '1'),
      true,
    )
    assert.equal(
      triggerAlertOnce(alertedEvents, 'ticket-a', eventType, eventEffects, '1'),
      false,
    )
  }

  assert.deepEqual(effects, { sound: 2, vibration: 2 })
})

test('push alert payloads are normalized and invalid or unrelated events are ignored', () => {
  assert.deepEqual(parseTicketAlertEvent({
    ticketId: 'ticket-1',
    eventType: 'near_turn',
  }), {
    ticketId: 'ticket-1',
    eventType: 'near-turn',
    eventId: null,
  })
  assert.deepEqual(parseTicketAlertEvent({
    ticketId: 'ticket-2',
    eventType: 'called',
    callAttempt: 2,
  }), {
    ticketId: 'ticket-2',
    eventType: 'called',
    eventId: '2',
  })
  assert.deepEqual(parseTicketAlertEvent({
    ticketId: 'ticket-3',
    eventType: 'completed',
  }), {
    ticketId: 'ticket-3',
    eventType: 'completed',
    eventId: null,
  })
  assert.equal(parseTicketAlertEvent({ ticketId: 'ticket-1', eventType: 'other' }), null)
  assert.equal(parseTicketAlertEvent({ eventType: 'called' }), null)
})

test('ticket views and polling terminal states follow backend statuses', () => {
  assert.equal(getTicketView('waiting'), 'ticket')
  assert.equal(getTicketView('serving'), 'called')
  assert.equal(getTicketView('completed'), 'completed')
  assert.equal(getTicketView('skipped'), 'skipped')
  assert.equal(isTerminalStatus('completed'), true)
  assert.equal(isTerminalStatus('skipped'), true)
  assert.equal(isTerminalStatus('expired'), true)
  assert.equal(isTerminalStatus('serving'), false)
})
