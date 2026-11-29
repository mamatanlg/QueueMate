import { Server } from 'socket.io'
import { createCorsOrigin, isOriginAllowed } from '../config/cors.js'
import { config } from '../config/env.js'
import { registerSocketHandlers } from './register-handlers.js'

export function createSocketServer(httpServer) {
  const io = new Server(httpServer, {
    cors: {
      origin: createCorsOrigin(config.clientOrigins),
      methods: ['GET', 'POST'],
    },
    allowRequest: (request, callback) => {
      callback(null, isOriginAllowed(request.headers.origin, config.clientOrigins))
    },
  })

  registerSocketHandlers(io)
  return io
}
