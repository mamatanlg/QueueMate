import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import { validateRequest } from '../middleware/validate-request.js'
import {
  getPublicQueue,
  getTicketStatus,
  issueTicket,
} from '../services/queue-service.js'
import {
  getCurrentDailyQueueEntryCode,
  validateDailyQueueEntryCode,
} from '../services/daily-queue-entry-code.js'
import {
  createDisplayHeartbeatChallenge,
  createDisplayPairingChallenge,
  getDisplayPairingStatus,
  recordDisplayHeartbeat,
} from '../services/public-display-session-service.js'
import { registerTicketPushToken } from '../services/push-notification-service.js'
import { HttpError } from '../middleware/http-error.js'
import {
  dailyQueueEntryCodeSchema,
  displayHeartbeatSchema,
  displayPairingSchema,
  displaySessionParamsSchema,
  issueTicketSchema,
  ticketPushTokenSchema,
  ticketStatusSchema,
} from '../validation/schemas.js'

const issuanceRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_request, response) => {
    response.status(429).json({
      error: { status: 429, message: 'Too many ticket requests' },
    })
  },
})

const pushTokenRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
})

const dailyCodeRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_request, response) => {
    response.status(429).json({
      error: { status: 429, message: 'Too many queue-entry code requests' },
    })
  },
})

const displaySessionRateLimit = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_request, response) => {
    response.status(429).json({
      error: { status: 429, message: 'Too many display session requests' },
    })
  },
})

const displayPairingRateLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_request, response) => {
    response.status(429).json({
      error: { status: 429, message: 'Too many display pairing requests' },
    })
  },
})

export function createPublicRoutes({ database }) {
  const router = Router()

  router.post(
    '/display-sessions',
    displayPairingRateLimit,
    validateRequest({ body: displayPairingSchema.shape.body }),
    async (request, response) => {
      response.status(201).json(await createDisplayPairingChallenge({
        database,
        publicKey: request.validated.body.publicKey,
      }))
    },
  )

  router.get(
    '/display-sessions/:sessionId',
    displaySessionRateLimit,
    validateRequest({ params: displaySessionParamsSchema.shape.params }),
    async (request, response) => {
      response.status(200).json(await getDisplayPairingStatus({
        database,
        sessionId: request.validated.params.sessionId,
      }))
    },
  )

  router.post(
    '/display-sessions/:sessionId/heartbeat-challenge',
    displaySessionRateLimit,
    validateRequest({ params: displaySessionParamsSchema.shape.params }),
    async (request, response) => {
      response.status(200).json(await createDisplayHeartbeatChallenge({
        database,
        sessionId: request.validated.params.sessionId,
      }))
    },
  )

  router.post(
    '/display-sessions/:sessionId/heartbeat',
    displaySessionRateLimit,
    validateRequest({
      params: displaySessionParamsSchema.shape.params,
      body: displayHeartbeatSchema.shape.body,
    }),
    async (request, response) => {
      response.status(200).json(await recordDisplayHeartbeat({
        database,
        sessionId: request.validated.params.sessionId,
        ...request.validated.body,
      }))
    },
  )

  router.get('/queue-entry-code', dailyCodeRateLimit, async (_request, response) => {
    response.status(200).json(await getCurrentDailyQueueEntryCode(database))
  })

  router.post(
    '/queue-entry-code/validate',
    dailyCodeRateLimit,
    validateRequest({ body: dailyQueueEntryCodeSchema.shape.body }),
    async (request, response) => {
      const result = await validateDailyQueueEntryCode(
        database,
        request.validated.body.dailyCode,
      )
      if (!result.valid) {
        throw new HttpError(403, 'Queue entry code is invalid or expired')
      }
      response.status(200).json({
        valid: true,
        businessDate: result.businessDate,
        expiresAt: result.expiresAt,
      })
    },
  )

  router.post(
    '/tickets',
    issuanceRateLimit,
    validateRequest({ body: issueTicketSchema.shape.body }),
    async (request, response) => {
      const result = await issueTicket({
        database,
        transactionType: request.validated.body.transactionType,
        dailyCode: request.validated.body.dailyCode,
        publicEvent: (event, payload) => request.app.get('io')?.emit(event, payload),
      })
      response.status(201).json(result)
    },
  )

  router.get('/queue', async (_request, response) => {
    response.status(200).json(await getPublicQueue({ database }))
  })

  router.get(
    '/tickets/:ticketId',
    validateRequest({
      params: ticketStatusSchema.shape.params,
      headers: ticketStatusSchema.shape.headers,
    }),
    async (request, response) => {
      const result = await getTicketStatus({
        database,
        ticketId: request.validated.params.ticketId,
        accessToken: request.validated.headers['x-ticket-token'],
      })
      response.status(200).json(result)
    },
  )

  router.post(
    '/tickets/:ticketId/push-token',
    pushTokenRateLimit,
    validateRequest({
      params: ticketPushTokenSchema.shape.params,
      headers: ticketPushTokenSchema.shape.headers,
      body: ticketPushTokenSchema.shape.body,
    }),
    async (request, response) => {
      const result = await registerTicketPushToken({
        database,
        ticketId: request.validated.params.ticketId,
        accessToken: request.validated.headers['x-ticket-token'],
        expoPushToken: request.validated.body.expoPushToken,
      })
      response.status(200).json(result)
    },
  )

  return router
}
