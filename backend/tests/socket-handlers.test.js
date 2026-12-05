import assert from 'node:assert/strict'
import test from 'node:test'
import { registerSocketHandlers } from '../src/sockets/register-handlers.js'

test('unauthenticated socket clients cannot update trusted display heartbeats', () => {
  const socketEvents = new Map()
  const socket = {
    data: {},
    on(event, handler) {
      socketEvents.set(event, handler)
    },
  }
  const io = {
    on(event, handler) {
      if (event === 'connection') handler(socket)
    },
  }

  registerSocketHandlers(io)

  assert.equal(socketEvents.has('display:heartbeat'), false)
})
