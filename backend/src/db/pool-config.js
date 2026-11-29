import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const supabaseCaPath = fileURLToPath(
  new URL('../../certs/prod-ca-2021.crt', import.meta.url),
)

function isLocalDatabase(databaseUrl) {
  const hostname = new URL(databaseUrl).hostname.replace(/^\[|\]$/g, '')
  return ['localhost', '127.0.0.1', '::1'].includes(hostname)
}

function withoutConnectionStringSslOptions(databaseUrl) {
  const url = new URL(databaseUrl)
  const sslOptions = [...url.searchParams.keys()].filter((key) => (
    key.toLowerCase().startsWith('ssl')
    || key.toLowerCase() === 'uselibpqcompat'
  ))

  for (const key of sslOptions) {
    url.searchParams.delete(key)
  }

  return url.toString()
}

export function createDatabasePoolOptions(databaseUrl) {
  return {
    connectionString: withoutConnectionStringSslOptions(databaseUrl),
    ssl: isLocalDatabase(databaseUrl)
      ? false
      : {
          ca: readFileSync(supabaseCaPath, 'utf8'),
          rejectUnauthorized: true,
        },
  }
}
