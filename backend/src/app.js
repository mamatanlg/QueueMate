import cors from 'cors'
import express from 'express'
import rateLimit from 'express-rate-limit'
import helmet from 'helmet'
import { createCorsOrigin } from './config/cors.js'
import { config } from './config/env.js'
import { errorHandler, notFoundHandler } from './middleware/error-handler.js'
import { pool } from './db/pool.js'
import { createApiRoutes } from './routes/index.js'
import { recordSystemHealthError } from './services/system-health-service.js'

export function createApp({
  database = pool,
  sessionSecret = config.sessionSecret,
} = {}) {
  const app = express()

  app.set('database', database)
  app.set('trust proxy', config.trustProxyHops)
  app.disable('x-powered-by')
  app.use(helmet())
  app.use(cors({
    origin: createCorsOrigin(config.clientOrigins),
    methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
  }))
  app.use(express.json({ limit: '100kb' }))
  app.use('/api', rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  }))
  app.use('/api/v1', createApiRoutes({ database, sessionSecret }))
  app.use(notFoundHandler)
  app.use((error, request, response, next) => {
    errorHandler(error, request, response, next)
    const status = response.statusCode
    const database = request.app.get('database')
    if (status >= 500 && database) {
      void recordSystemHealthError(database, error, status).catch((recordError) => {
        console.error(
          'System health error could not be recorded',
          recordError.code ?? 'unknown',
        )
      })
    }
  })

  return app
}
