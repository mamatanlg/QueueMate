import pg from 'pg'
import { config } from '../config/env.js'
import { createDatabasePoolOptions } from './pool-config.js'

const { Pool } = pg

export const pool = config.databaseUrl
  ? new Pool(createDatabasePoolOptions(config.databaseUrl))
  : null

pool?.on('error', (error) => {
  console.error('Unexpected PostgreSQL pool error', error.code ?? 'unknown')
})

export async function checkDatabaseConnection() {
  if (!pool) {
    const error = new Error('Database is not configured')
    error.code = 'DATABASE_NOT_CONFIGURED'
    throw error
  }

  await pool.query('SELECT 1')
}
