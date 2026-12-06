import { Router } from 'express'
import {
  authenticateAdmin,
  authorizeSystemAdmin,
} from '../middleware/authenticate-cashier.js'
import { validateRequest } from '../middleware/validate-request.js'
import {
  createCashier,
  getCashier,
  listCashiers,
  listStaff,
  listWindows,
  setAdminWindowAvailability,
  setCashierActive,
  updateCashier,
} from '../services/admin-service.js'
import { listAuditLogs } from '../services/audit-service.js'
import {
  expirePriorDayServingTicket,
  listPriorDayServingTickets,
} from '../services/admin-ticket-service.js'
import {
  getDatabaseRoleDiagnostic,
  getSystemHealth,
} from '../services/system-health-service.js'
import {
  cashierIdSchema,
  cashierStatusSchema,
  createCashierSchema,
  updateCashierSchema,
  windowAvailabilitySchema,
  windowIdSchema,
  priorDayTicketResolutionSchema,
} from '../validation/schemas.js'

export function createAdminRoutes({ database, sessionSecret }) {
  const router = Router()
  router.use(authenticateAdmin({ database, sessionSecret }))

  router.get('/cashiers', async (_request, response) => {
    response.status(200).json({ cashiers: await listCashiers({ database }) })
  })

  router.get('/staff', async (_request, response) => {
    response.status(200).json({ staff: await listStaff({ database }) })
  })

  router.get(
    '/cashiers/:staffId',
    validateRequest({ params: cashierIdSchema.shape.params }),
    async (request, response) => {
      response.status(200).json(await getCashier({
        database,
        staffId: request.validated.params.staffId,
      }))
    },
  )

  router.post(
    '/cashiers',
    validateRequest({ body: createCashierSchema.shape.body }),
    async (request, response) => {
      const cashier = await createCashier({
        database,
        actor: request.auth,
        ...request.validated.body,
      })
      response.status(201).json(cashier)
    },
  )

  router.patch(
    '/cashiers/:staffId',
    validateRequest({
      params: cashierIdSchema.shape.params,
      body: updateCashierSchema.shape.body,
    }),
    async (request, response) => {
      response.status(200).json(await updateCashier({
        database,
        actor: request.auth,
        staffId: request.validated.params.staffId,
        ...request.validated.body,
      }))
    },
  )

  router.patch(
    '/cashiers/:staffId/status',
    validateRequest({
      params: cashierIdSchema.shape.params,
      body: cashierStatusSchema.shape.body,
    }),
    async (request, response) => {
      response.status(200).json(await setCashierActive({
        database,
        staffId: request.validated.params.staffId,
        actor: request.auth,
        actorStaffId: request.auth.staff_id,
        isActive: request.validated.body.isActive,
      }))
    },
  )

  router.get('/windows', async (_request, response) => {
    response.status(200).json({ windows: await listWindows({ database }) })
  })

  router.get(
    '/prior-day-tickets',
    authorizeSystemAdmin(),
    async (_request, response) => {
      response.status(200).json({
        tickets: await listPriorDayServingTickets({ database }),
      })
    },
  )

  router.post(
    '/prior-day-tickets/:ticketId/expire',
    authorizeSystemAdmin(),
    validateRequest({
      params: priorDayTicketResolutionSchema.shape.params,
      body: priorDayTicketResolutionSchema.shape.body,
    }),
    async (request, response) => {
      const ticket = await expirePriorDayServingTicket({
        database,
        actor: request.auth,
        ticketId: request.validated.params.ticketId,
        reason: request.validated.body.reason,
        publicEvent: (event, payload) => {
          request.app.get('io')?.emit(event, payload)
        },
      })
      response.status(200).json(ticket)
    },
  )

  router.patch(
    '/windows/:windowId/status',
    validateRequest({
      params: windowIdSchema.shape.params,
      body: windowAvailabilitySchema.shape.body,
    }),
    async (request, response) => {
      const result = await setAdminWindowAvailability({
        database,
        actor: request.auth,
        windowId: request.validated.params.windowId,
        availabilityStatus: request.validated.body.availabilityStatus,
      })
      if (result.changed) {
        request.app.get('io')?.emit('window:updated', {
          windowNumber: result.windowNumber,
          status: result.status,
        })
      }
      response.status(200).json({
        windowNumber: result.windowNumber,
        status: result.status,
      })
    },
  )

  router.get('/audit-logs', authorizeSystemAdmin(), async (_request, response) => {
    response.status(200).json({ auditLogs: await listAuditLogs({ database }) })
  })

  router.get('/system-health', authorizeSystemAdmin(), async (_request, response) => {
    response.status(200).json(await getSystemHealth({ database }))
  })

  // Temporary diagnostic; remove after the production role has been verified.
  router.get(
    '/system-health/database-role-diagnostic',
    authorizeSystemAdmin(),
    async (_request, response) => {
      response.status(200).json(await getDatabaseRoleDiagnostic(database))
    },
  )

  return router
}
