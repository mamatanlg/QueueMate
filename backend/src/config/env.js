import 'dotenv/config'
import { z } from 'zod'

const emptyToUndefined = (value) => (
  typeof value === 'string' && value.trim() === '' ? undefined : value
)

const clientOrigins = z.preprocess(
  (value) => (
    typeof value === 'string'
      ? value.split(',').map((origin) => origin.trim()).filter(Boolean)
      : value
  ),
  z.array(z.string().refine((value) => {
    try {
      const url = new URL(value)
      return ['http:', 'https:'].includes(url.protocol)
        && url.origin === value
        && !url.username
        && !url.password
    } catch {
      return false
    }
  }, 'CLIENT_ORIGINS entries must be exact origins without paths or credentials'))
    .default([]),
)

const pushTokenEncryptionKey = z.preprocess(
  emptyToUndefined,
  z.string()
    .refine((value) => {
      const decoded = Buffer.from(value, 'base64')
      return decoded.length === 32 && decoded.toString('base64') === value
    }, 'EXPO_PUSH_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key')
    .optional(),
)

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.preprocess(
    emptyToUndefined,
    z.string().url()
      .refine((value) => ['postgres:', 'postgresql:'].includes(new URL(value).protocol))
      .optional(),
  ),
  SESSION_SECRET: z.preprocess(
    emptyToUndefined,
    z.string().min(32).optional(),
  ),
  TRUST_PROXY_HOPS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().min(0).max(5).default(0),
  ),
  EXPO_PUSH_TOKEN_ENCRYPTION_KEY: pushTokenEncryptionKey,
  EXPO_PUSH_ACCESS_TOKEN: z.preprocess(
    emptyToUndefined,
    z.string().min(1).optional(),
  ),
  CLIENT_ORIGINS: clientOrigins,
}).superRefine((env, context) => {
  if (env.NODE_ENV === 'production' && !env.DATABASE_URL) {
    context.addIssue({
      code: 'custom',
      path: ['DATABASE_URL'],
      message: 'DATABASE_URL is required in production',
    })
  }

  if (env.NODE_ENV === 'production' && !env.SESSION_SECRET) {
    context.addIssue({
      code: 'custom',
      path: ['SESSION_SECRET'],
      message: 'SESSION_SECRET must contain at least 32 characters in production',
    })
  }

  if (env.NODE_ENV === 'production' && env.TRUST_PROXY_HOPS < 1) {
    context.addIssue({
      code: 'custom',
      path: ['TRUST_PROXY_HOPS'],
      message: 'TRUST_PROXY_HOPS must match the hosting proxy chain in production',
    })
  }

  if (env.NODE_ENV === 'production' && env.CLIENT_ORIGINS.length === 0) {
    context.addIssue({
      code: 'custom',
      path: ['CLIENT_ORIGINS'],
      message: 'At least one HTTPS frontend origin is required in production',
    })
  }

  if (
    env.NODE_ENV === 'production'
    && env.CLIENT_ORIGINS.some((origin) => !origin.startsWith('https://'))
  ) {
    context.addIssue({
      code: 'custom',
      path: ['CLIENT_ORIGINS'],
      message: 'All production CLIENT_ORIGINS entries must use HTTPS',
    })
  }
})

const parsedEnv = envSchema.safeParse(process.env)

if (!parsedEnv.success) {
  const invalidVariables = parsedEnv.error.issues
    .map((issue) => issue.path.join('.'))
    .join(', ')

  throw new Error(`Invalid backend environment configuration: ${invalidVariables}`)
}

const env = parsedEnv.data
const defaultDevelopmentOrigins = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3002',
  'http://127.0.0.1:3002',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
  'http://localhost:5176',
  'http://127.0.0.1:5176',
]

export const config = Object.freeze({
  nodeEnv: env.NODE_ENV,
  port: env.PORT,
  databaseUrl: env.DATABASE_URL,
  sessionSecret: env.SESSION_SECRET,
  trustProxyHops: env.TRUST_PROXY_HOPS,
  expoPushTokenEncryptionKey: env.EXPO_PUSH_TOKEN_ENCRYPTION_KEY,
  expoPushAccessToken: env.EXPO_PUSH_ACCESS_TOKEN,
  clientOrigins: Object.freeze(
    [...new Set([
      ...(env.NODE_ENV === 'development' ? defaultDevelopmentOrigins : []),
      ...env.CLIENT_ORIGINS,
    ])],
  ),
  isProduction: env.NODE_ENV === 'production',
})
