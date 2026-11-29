import assert from 'node:assert/strict'
import test from 'node:test'
import pg from 'pg'
import { createDatabasePoolOptions } from '../src/db/pool-config.js'

test('database pool enforces the Supabase CA when the URI contains TLS options', () => {
  const options = createDatabasePoolOptions(
    'postgresql://postgres.projectref:placeholder@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres'
      + '?sslmode=no-verify&sslrootcert=C%3A%5Cmissing.crt&application_name=queuemate-test',
  )
  const parameters = new pg.Client(options).connectionParameters
  const url = new URL(options.connectionString)

  assert.equal(parameters.user, 'postgres.projectref')
  assert.equal(parameters.host, 'aws-0-ap-southeast-1.pooler.supabase.com')
  assert.equal(parameters.port, 5432)
  assert.equal(parameters.ssl.rejectUnauthorized, true)
  assert.equal(typeof parameters.ssl.ca, 'string')
  assert.equal(url.searchParams.get('application_name'), 'queuemate-test')
  assert.deepEqual(
    [...url.searchParams.keys()].filter((key) => key.toLowerCase().startsWith('ssl')),
    [],
  )
})

test('database pool preserves disabled TLS for local connection strings', () => {
  const options = createDatabasePoolOptions(
    'postgresql://queue:placeholder@127.0.0.1:5432/queuemate?sslmode=require',
  )
  const parameters = new pg.Client(options).connectionParameters

  assert.equal(parameters.ssl, false)
})
