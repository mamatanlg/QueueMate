import { Router } from 'express'
import { authenticateCashier } from '../middleware/authenticate-cashier.js'
import { validateRequest } from '../middleware/validate-request.js'
import {
  callNext,
  finishCurrentTicket,
  getDailyCashierSummary,
  getCashierWindow,
  getCurrentCallNotificationStatus,
  getWaitingQueue,
  repeatCurrentCall,
  setWindowAvailability,
} from '../services/queue-service.js'
import {
  listAvailableWindows,
  setCashierWindowAssignment,
} from '../services/window-assignment-service.js'
import {
  cashierCallSchema,
  cashierWindowAssignmentSchema,
  windowAvailabilitySchema,
} from '../validation/schemas.js'

export function createCashierRoutes({ database, sessionSecret }) {
  const router = Router()
  router.use(authenticateCashier({ database, sessionSecret }))

  const publicEvent = (request) => (event, payload) => (
    request.app.get('io')?.emit(event, payload)
  )

  router.get('/me', async (request, response) => {
    response.status(200).json(
      await getCashierWindow({ database, auth: request.auth }),
    )
  })

  router.get('/windows/available', async (_request, response) => {
    response.status(200).json({
      windows: await listAvailableWindows({ database }),
    })
  })

  router.patch(
    '/window/assignment',
    validateRequest({ body: cashierWindowAssignmentSchema.shape.body }),
    async (request, response) => {
      response.status(200).json(await setCashierWindowAssignment({
        database,
        actor: request.auth,
        staffId: request.auth.staff_id,
        windowId: request.validated.body.windowId,
      }))
    },
  )

  router.get('/queue', async (_request, response) => {
    response.status(200).json({ tickets: await getWaitingQueue({ database }) })
  })

  router.get('/reports/daily', async (_request, response) => {
    response.status(200).json(await getDailyCashierSummary({ database }))
  })

  router.get('/current/notification-status', async (request, response) => {
    response.status(200).json(await getCurrentCallNotificationStatus({
      database,
      auth: request.auth,
    }))
  })

  router.patch(
    '/window/status',
    validateRequest({ body: windowAvailabilitySchema.shape.body }),
    async (request, response) => {
      const result = await setWindowAvailability({
        database,
        auth: request.auth,
        availabilityStatus: request.validated.body.availabilityStatus,
        publicEvent: publicEvent(request),
      })
      response.status(200).json(result)
    },
  )

  router.post(
    '/queue/next',
    validateRequest({ body: cashierCallSchema.shape.body }),
    async (request, response) => {
      response.status(200).json(
        await callNext({
          database,
          auth: request.auth,
          idempotencyKey: request.validated.body.idempotencyKey,
          legacyRequest: request.validated.body.idempotencyKey === undefined,
          publicEvent: publicEvent(request),
        }),
      )
    },
  )

  router.post(
    '/current/call',
    validateRequest({ body: cashierCallSchema.shape.body }),
    async (request, response) => {
      response.status(200).json(
        await repeatCurrentCall({
          database,
          auth: request.auth,
          idempotencyKey: request.validated.body.idempotencyKey,
          legacyRequest: request.validated.body.idempotencyKey === undefined,
          publicEvent: publicEvent(request),
        }),
      )
    },
  )

  router.post('/current/complete', async (request, response) => {
    response.status(200).json(
      await finishCurrentTicket({
        database,
        auth: request.auth,
        action: 'completed',
        publicEvent: publicEvent(request),
      }),
    )
  })

  router.post('/current/skip', async (request, response) => {
    response.status(200).json(
      await finishCurrentTicket({
        database,
        auth: request.auth,
        action: 'skipped',
        publicEvent: publicEvent(request),
      }),
    )
  })

  return router
}
