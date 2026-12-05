import { z } from 'zod'

export const loginSchema = z.object({
  body: z.object({
    username: z.string().trim().min(1).max(100),
    password: z.string().min(1)
      .refine((value) => Buffer.byteLength(value, 'utf8') <= 72),
  }).strict(),
})

export const issueTicketSchema = z.object({
  body: z.object({
    transactionType: z.enum(['SOA', 'Payment']),
    dailyCode: z.string().regex(/^[A-Za-z0-9]{6}$/).transform((value) => (
      value.toUpperCase()
    )),
  }).strict(),
})

export const dailyQueueEntryCodeSchema = z.object({
  body: z.object({
    dailyCode: z.string().regex(/^[A-Za-z0-9]{6}$/).transform((value) => (
      value.toUpperCase()
    )),
  }).strict(),
})

const displayPublicKeySchema = z.object({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  y: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
}).strict()

export const displayPairingSchema = z.object({
  body: z.object({
    publicKey: displayPublicKeySchema,
  }).strict(),
})

export const displaySessionParamsSchema = z.object({
  params: z.object({
    sessionId: z.uuid(),
  }).strict(),
})

export const displayPairingCodeSchema = z.object({
  body: z.object({
    pairingCode: z.string().regex(/^[A-HJ-NP-Z2-9]{8}$/).transform((value) => (
      value.toUpperCase()
    )),
  }).strict(),
})

export const displayHeartbeatSchema = z.object({
  body: z.object({
    nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  }).strict(),
})

export const cashierCallSchema = z.object({
  body: z.object({
    idempotencyKey: z.uuid().optional(),
  }).strict().default({}),
})

export const ticketStatusSchema = z.object({
  params: z.object({
    ticketId: z.uuid(),
  }).strict(),
  headers: z.object({
    'x-ticket-token': z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  }),
})

export const ticketPushTokenSchema = z.object({
  params: ticketStatusSchema.shape.params,
  headers: ticketStatusSchema.shape.headers,
  body: z.object({
    expoPushToken: z.string()
      .max(200)
      .regex(/^(?:Exponent|Expo)PushToken\[[A-Za-z0-9_-]+\]$/),
  }).strict(),
})

export const windowAvailabilitySchema = z.object({
  body: z.object({
    availabilityStatus: z.enum(['available', 'unavailable']),
  }).strict(),
})

const cashierUsernameSchema = z.string()
  .trim()
  .min(3)
  .max(100)
  .regex(/^[A-Za-z0-9._-]+$/)

const cashierDisplayNameSchema = z.string().trim().min(1).max(150)

const cashierPasswordSchema = z.string()
  .refine((value) => Buffer.byteLength(value, 'utf8') >= 12)
  .refine((value) => Buffer.byteLength(value, 'utf8') <= 72)

export const cashierIdSchema = z.object({
  params: z.object({
    staffId: z.uuid(),
  }).strict(),
})

export const windowIdSchema = z.object({
  params: z.object({
    windowId: z.uuid(),
  }).strict(),
})

export const createCashierSchema = z.object({
  body: z.object({
    username: cashierUsernameSchema,
    displayName: cashierDisplayNameSchema,
    password: cashierPasswordSchema,
    windowId: z.uuid().optional(),
  }).strict(),
})

export const updateCashierSchema = z.object({
  body: z.object({
    username: cashierUsernameSchema.optional(),
    displayName: cashierDisplayNameSchema.optional(),
    password: cashierPasswordSchema.optional(),
    windowId: z.uuid().nullable().optional(),
  }).strict().refine(
    (body) => Object.values(body).some((value) => value !== undefined),
    { message: 'At least one cashier field must be provided' },
  ),
})

export const cashierWindowAssignmentSchema = z.object({
  body: z.object({
    windowId: z.uuid().nullable(),
  }).strict(),
})

export const cashierStatusSchema = z.object({
  body: z.object({
    isActive: z.boolean(),
  }).strict(),
})
