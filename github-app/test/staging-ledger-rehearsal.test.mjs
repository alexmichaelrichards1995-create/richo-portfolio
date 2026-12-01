import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import pg from 'pg'

const { Pool } = pg
const DATABASE_URL = process.env.DATABASE_URL ?? ''
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

function localCiDatabaseAvailable() {
  try {
    assert.equal(process.env.NODE_ENV, 'test')
    const url = new URL(DATABASE_URL)
    assert.ok(['postgres:', 'postgresql:'].includes(url.protocol))
    assert.ok(LOOPBACK_HOSTS.has(url.hostname))
    return true
  } catch {
    return false
  }
}

const available = localCiDatabaseAvailable()

async function resetCandidate(pool) {
  await pool.query('DROP SCHEMA IF EXISTS execution_staging_candidate CASCADE')
  const sql = await readFile(
    new URL('../execution/staging-candidate/001_staging_ledger_candidate.sql.example', import.meta.url),
    'utf8',
  )
  await pool.query(sql)
}

test('staging candidate exposes a fail-closed authorization-active guard for revocation checks', { skip: !available }, async () => {
  const pool = new Pool({ connectionString: DATABASE_URL, max: 1 })
  try {
    await resetCandidate(pool)
    const result = await pool.query(
      "SELECT to_regprocedure('execution_staging_candidate.assert_authorization_active(text,text,text)')::text AS signature",
    )
    assert.equal(
      result.rows[0].signature,
      'execution_staging_candidate.assert_authorization_active(text,text,text)',
      'candidate must expose an authorization-active guard before local rehearsal can dispatch mock actions',
    )
  } finally {
    await pool.end()
  }
})
