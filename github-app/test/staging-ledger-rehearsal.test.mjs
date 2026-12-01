import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import pg from 'pg'

const { Pool } = pg
const DATABASE_URL = process.env.DATABASE_URL ?? ''
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])
const ZERO_HASH = '0'.repeat(64)
const SOURCE_SHA = '5'.repeat(40)
const IMAGE_DIGEST = `sha256:${'6'.repeat(64)}`
const OWNER_FINGERPRINT = '7'.repeat(64)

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

async function candidateSql() {
  return readFile(
    new URL('../execution/staging-candidate/001_staging_ledger_candidate.sql.example', import.meta.url),
    'utf8',
  )
}

async function resetCandidate(pool) {
  await pool.query('DROP SCHEMA IF EXISTS execution_staging_candidate CASCADE')
  await pool.query(await candidateSql())
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function nonceHash(rawNonce) {
  return sha256(rawNonce)
}

function receiptPayload(row) {
  return JSON.stringify({
    tenant_id: row.tenant_id,
    environment: row.environment,
    authorization_id: row.authorization_id,
    sequence: row.sequence,
    action_id: row.action_id,
    adapter: row.adapter,
    state: row.state,
    timestamp: row.timestamp,
    source_sha: row.source_sha,
    image_digest: row.image_digest,
    nonce_hash: row.nonce_hash,
    summary: row.summary,
    execution_mode: row.execution_mode,
    prev_receipt_hash: row.prev_receipt_hash,
  })
}

function receiptHash(row) {
  return sha256(receiptPayload(row))
}

function checkpointHash(row) {
  return sha256(JSON.stringify({
    tenant_id: row.tenant_id,
    environment: row.environment,
    authorization_id: row.authorization_id,
    sequence: row.sequence,
    chain_head_hash: row.chain_head_hash,
    checkpointed_at: row.checkpointed_at,
  }))
}

function advisoryLockKey(tenantId, authorizationId) {
  const buffer = createHash('sha256')
    .update(`richo-staging-ledger:v1:${tenantId}:${authorizationId}`, 'utf8')
    .digest()
  return buffer.readBigInt64BE(0)
}

function safeRole(role) {
  assert.ok(['richo_exec_ledger_writer', 'richo_exec_ledger_reader'].includes(role))
  return role
}

async function withRoleContext(pool, { role, tenantId = null, environment = 'staging' }, fn) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query(`SET LOCAL ROLE ${safeRole(role)}`)
    if (tenantId !== null) {
      await client.query("SELECT set_config('app.environment', $1, true)", [environment])
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId])
    }
    return await fn(client)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

async function seedSession(pool, {
  tenantId,
  authorizationId,
  rawNonce,
  provider = 'render',
  region = 'singapore',
  state = 'OPEN',
}) {
  const hash = nonceHash(rawNonce)
  await pool.query(
    `INSERT INTO execution_staging_candidate.authorization_sessions
      (tenant_id, environment, authorization_id, nonce_hash, owner_key_fingerprint,
       source_sha, image_digest, provider, region, requested_spend_aud_cents, state)
     VALUES ($1, 'staging', $2, $3, $4, $5, $6, $7, $8, 0, $9)`,
    [tenantId, authorizationId, hash, OWNER_FINGERPRINT, SOURCE_SHA, IMAGE_DIGEST, provider, region, state],
  )
  return {
    tenant_id: tenantId,
    environment: 'staging',
    authorization_id: authorizationId,
    nonce_hash: hash,
    source_sha: SOURCE_SHA,
    image_digest: IMAGE_DIGEST,
  }
}

async function appendReceipt(pool, session, sequence, actionId, prevReceiptHash) {
  const timestamp = new Date(Date.UTC(2026, 11, 1, 13, 30, sequence)).toISOString()
  const row = {
    ...session,
    sequence,
    action_id: actionId,
    adapter: 'mock-provider',
    state: 'SUCCEEDED',
    timestamp,
    summary: `mock staging rehearsal receipt ${sequence}`,
    execution_mode: 'MOCK_ONLY',
    prev_receipt_hash: prevReceiptHash,
  }
  const hash = receiptHash(row)
  await pool.query(
    `INSERT INTO execution_staging_candidate.execution_receipts
      (tenant_id, environment, authorization_id, sequence, action_id, adapter, state, occurred_at,
       source_sha, image_digest, nonce_hash, summary, execution_mode, prev_receipt_hash, receipt_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      row.tenant_id,
      row.environment,
      row.authorization_id,
      row.sequence,
      row.action_id,
      row.adapter,
      row.state,
      row.timestamp,
      row.source_sha,
      row.image_digest,
      row.nonce_hash,
      row.summary,
      row.execution_mode,
      row.prev_receipt_hash,
      hash,
    ],
  )
  await pool.query(
    `UPDATE execution_staging_candidate.authorization_sessions
        SET receipt_count = $4, last_receipt_hash = $5
      WHERE tenant_id = $1 AND environment = $2 AND authorization_id = $3`,
    [row.tenant_id, row.environment, row.authorization_id, sequence, hash],
  )
  return { ...row, receipt_hash: hash }
}

async function addCheckpoint(pool, session, sequence, chainHeadHash) {
  const checkpointedAt = new Date(Date.UTC(2026, 11, 1, 13, 35, sequence)).toISOString()
  const row = {
    tenant_id: session.tenant_id,
    environment: session.environment,
    authorization_id: session.authorization_id,
    sequence,
    chain_head_hash: chainHeadHash,
    checkpointed_at: checkpointedAt,
  }
  const hash = checkpointHash(row)
  await pool.query(
    `INSERT INTO execution_staging_candidate.receipt_checkpoints
      (tenant_id, environment, authorization_id, sequence, chain_head_hash, checkpoint_hash, checkpointed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      row.tenant_id,
      row.environment,
      row.authorization_id,
      row.sequence,
      row.chain_head_hash,
      hash,
      row.checkpointed_at,
    ],
  )
  return { ...row, checkpoint_hash: hash }
}

async function verifyReceiptChain(pool, tenantId, authorizationId) {
  const result = await pool.query(
    `SELECT tenant_id, environment, authorization_id, sequence, action_id, adapter, state, occurred_at,
            source_sha, image_digest, nonce_hash, summary, execution_mode, prev_receipt_hash, receipt_hash
       FROM execution_staging_candidate.execution_receipts
      WHERE tenant_id = $1 AND environment = 'staging' AND authorization_id = $2
      ORDER BY sequence`,
    [tenantId, authorizationId],
  )

  let previous = ZERO_HASH
  for (let index = 0; index < result.rows.length; index += 1) {
    const dbRow = result.rows[index]
    const row = {
      tenant_id: dbRow.tenant_id,
      environment: dbRow.environment,
      authorization_id: dbRow.authorization_id,
      sequence: Number(dbRow.sequence),
      action_id: dbRow.action_id,
      adapter: dbRow.adapter,
      state: dbRow.state,
      timestamp: new Date(dbRow.occurred_at).toISOString(),
      source_sha: dbRow.source_sha,
      image_digest: dbRow.image_digest,
      nonce_hash: dbRow.nonce_hash,
      summary: dbRow.summary,
      execution_mode: dbRow.execution_mode,
      prev_receipt_hash: dbRow.prev_receipt_hash,
    }
    assert.equal(row.sequence, index + 1)
    assert.equal(row.prev_receipt_hash, previous)
    assert.equal(dbRow.receipt_hash, receiptHash(row))
    previous = dbRow.receipt_hash
  }

  const session = await pool.query(
    `SELECT receipt_count, last_receipt_hash
       FROM execution_staging_candidate.authorization_sessions
      WHERE tenant_id = $1 AND environment = 'staging' AND authorization_id = $2`,
    [tenantId, authorizationId],
  )
  assert.equal(session.rowCount, 1)
  assert.equal(Number(session.rows[0].receipt_count), result.rows.length)
  assert.equal(session.rows[0].last_receipt_hash, previous)
  return { count: result.rows.length, head_hash: previous }
}

async function guardedMockDispatch(pool, tenantId, authorizationId, counter) {
  return withRoleContext(
    pool,
    { role: 'richo_exec_ledger_writer', tenantId },
    async (client) => {
      await client.query(
        "SELECT execution_staging_candidate.assert_authorization_active($1, 'staging', $2)",
        [tenantId, authorizationId],
      )
      counter.count += 1
      return 'MOCK_DISPATCHED'
    },
  )
}

const EXPORT_TABLES = [
  'authorization_sessions',
  'execution_receipts',
  'authorization_revocations',
  'receipt_checkpoints',
]

async function exportTenantLedger(pool, tenantId) {
  const rowsByTable = {}
  for (const table of EXPORT_TABLES) {
    const order =
      table === 'execution_receipts' ? 'authorization_id, sequence'
      : table === 'authorization_revocations' ? 'authorization_id, revoked_at, revocation_id'
      : table === 'receipt_checkpoints' ? 'authorization_id, sequence, checkpointed_at'
      : 'authorization_id'
    const result = await pool.query(
      `SELECT * FROM execution_staging_candidate.${table}
        WHERE tenant_id = $1 AND environment = 'staging'
        ORDER BY ${order}`,
      [tenantId],
    )
    rowsByTable[table] = result.rows
  }

  const lines = []
  for (const table of EXPORT_TABLES) {
    for (const row of rowsByTable[table]) {
      lines.push(JSON.stringify({ table, row }))
    }
  }
  const body = lines.length ? `${lines.join('\n')}\n` : ''
  const manifest = {
    schema_version: 1,
    tenant_id: tenantId,
    environment: 'staging',
    format: 'jsonl',
    row_counts: Object.fromEntries(EXPORT_TABLES.map((table) => [table, rowsByTable[table].length])),
    body_sha256: sha256(body),
  }
  return {
    text: `${JSON.stringify({ manifest })}\n${body}`,
    manifest,
  }
}

async function importTenantLedger(pool, exportText) {
  const lines = exportText.trimEnd().split('\n')
  const { manifest } = JSON.parse(lines[0])
  const body = lines.length > 1 ? `${lines.slice(1).join('\n')}\n` : ''
  assert.equal(sha256(body), manifest.body_sha256)

  const records = lines.slice(1).filter(Boolean).map((line) => JSON.parse(line))
  for (const table of EXPORT_TABLES) {
    for (const record of records.filter((item) => item.table === table)) {
      const row = record.row
      const columns = Object.keys(row)
      const values = columns.map((column) => row[column])
      const placeholders = columns.map((_, index) => `$${index + 1}`).join(',')
      await pool.query(
        `INSERT INTO execution_staging_candidate.${table} (${columns.join(',')})
         VALUES (${placeholders})`,
        values,
      )
    }
  }
  return manifest
}

function freshDatabaseUrls(databaseUrl) {
  const base = new URL(databaseUrl)
  const dbName = `richo_stg_restore_${randomBytes(4).toString('hex')}`
  assert.match(dbName, /^[a-z0-9_]+$/)

  const admin = new URL(base)
  admin.pathname = '/postgres'

  const target = new URL(base)
  target.pathname = `/${dbName}`

  return { dbName, adminUrl: admin.toString(), targetUrl: target.toString() }
}

test('isolated local PostgreSQL staging-candidate rehearsal', { skip: !available }, async (t) => {
  const pool = new Pool({ connectionString: DATABASE_URL, max: 6 })
  await resetCandidate(pool)

  await t.test('candidate exposes and enforces a fail-closed revocation guard before mock dispatch', async () => {
    const signature = await pool.query(
      "SELECT to_regprocedure('execution_staging_candidate.assert_authorization_active(text,text,text)')::text AS signature",
    )
    assert.equal(
      signature.rows[0].signature,
      'execution_staging_candidate.assert_authorization_active(text,text,text)',
    )

    const tenantId = 'tenant-revocation'
    const authorizationId = 'auth-revocation-001'
    await seedSession(pool, {
      tenantId,
      authorizationId,
      rawNonce: 'revocation-raw-nonce-never-persisted',
    })

    const dispatchCounter = { count: 0 }
    assert.equal(await guardedMockDispatch(pool, tenantId, authorizationId, dispatchCounter), 'MOCK_DISPATCHED')
    assert.equal(dispatchCounter.count, 1)

    await pool.query(
      `INSERT INTO execution_staging_candidate.authorization_revocations
        (tenant_id, environment, authorization_id, revocation_id, reason_code, actor_key_fingerprint, revoked_at)
       VALUES ($1, 'staging', $2, 'revoke-001', 'OWNER_REVOKED', $3, $4)`,
      [tenantId, authorizationId, OWNER_FINGERPRINT, new Date('2026-12-01T13:40:00.000Z').toISOString()],
    )

    await assert.rejects(
      guardedMockDispatch(pool, tenantId, authorizationId, dispatchCounter),
      /authorization revoked/,
    )
    assert.equal(dispatchCounter.count, 1)
  })

  await t.test('RLS exposes only the active tenant and fails closed without tenant context', async () => {
    await seedSession(pool, {
      tenantId: 'tenant-alpha',
      authorizationId: 'auth-alpha-001',
      rawNonce: 'alpha-nonce',
    })
    await seedSession(pool, {
      tenantId: 'tenant-beta',
      authorizationId: 'auth-beta-001',
      rawNonce: 'beta-nonce',
    })

    const alpha = await withRoleContext(
      pool,
      { role: 'richo_exec_ledger_reader', tenantId: 'tenant-alpha' },
      (client) => client.query(
        'SELECT tenant_id, authorization_id FROM execution_staging_candidate.authorization_sessions ORDER BY authorization_id',
      ),
    )
    assert.deepEqual(alpha.rows, [{ tenant_id: 'tenant-alpha', authorization_id: 'auth-alpha-001' }])

    const noContext = await withRoleContext(
      pool,
      { role: 'richo_exec_ledger_reader', tenantId: null },
      (client) => client.query(
        'SELECT tenant_id, authorization_id FROM execution_staging_candidate.authorization_sessions',
      ),
    )
    assert.equal(noContext.rowCount, 0)
  })

  await t.test('writer and reader roles cannot bypass raw table privilege boundaries', async () => {
    await assert.rejects(
      withRoleContext(
        pool,
        { role: 'richo_exec_ledger_writer', tenantId: 'tenant-alpha' },
        (client) => client.query(
          `INSERT INTO execution_staging_candidate.authorization_sessions
            (tenant_id, environment, authorization_id, nonce_hash, owner_key_fingerprint,
             source_sha, image_digest, provider, region, requested_spend_aud_cents)
           VALUES ('tenant-alpha','staging','forbidden-writer-insert',$1,$2,$3,$4,'render','singapore',0)`,
          ['8'.repeat(64), OWNER_FINGERPRINT, SOURCE_SHA, IMAGE_DIGEST],
        ),
      ),
      /permission denied/i,
    )

    await assert.rejects(
      withRoleContext(
        pool,
        { role: 'richo_exec_ledger_reader', tenantId: 'tenant-alpha' },
        (client) => client.query(
          "DELETE FROM execution_staging_candidate.authorization_sessions WHERE tenant_id = 'tenant-alpha'",
        ),
      ),
      /permission denied/i,
    )
  })

  await t.test('transaction-scoped advisory lock serializes the same tenant/authorization key', async () => {
    const key = advisoryLockKey('tenant-lock', 'auth-lock-001').toString()
    const first = await pool.connect()
    const second = await pool.connect()
    try {
      await first.query('BEGIN')
      await second.query('BEGIN')
      await first.query('SELECT pg_advisory_xact_lock($1::bigint)', [key])

      const blocked = await second.query('SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired', [key])
      assert.equal(blocked.rows[0].acquired, false)

      await first.query('COMMIT')
      const acquired = await second.query('SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired', [key])
      assert.equal(acquired.rows[0].acquired, true)
      await second.query('ROLLBACK')
    } finally {
      await first.query('ROLLBACK').catch(() => {})
      await second.query('ROLLBACK').catch(() => {})
      first.release()
      second.release()
    }
  })

  await t.test('receipt checkpoints bind to an intact append-only hash chain', async () => {
    const session = await seedSession(pool, {
      tenantId: 'tenant-checkpoint',
      authorizationId: 'auth-checkpoint-001',
      rawNonce: 'checkpoint-nonce',
    })
    const first = await appendReceipt(pool, session, 1, 'STG-ACT-003', ZERO_HASH)
    const second = await appendReceipt(pool, session, 2, 'STG-ACT-004', first.receipt_hash)
    const chain = await verifyReceiptChain(pool, session.tenant_id, session.authorization_id)
    assert.equal(chain.count, 2)
    assert.equal(chain.head_hash, second.receipt_hash)

    const checkpoint = await addCheckpoint(pool, session, chain.count, chain.head_hash)
    const stored = await pool.query(
      `SELECT tenant_id, environment, authorization_id, sequence, chain_head_hash, checkpoint_hash, checkpointed_at
         FROM execution_staging_candidate.receipt_checkpoints
        WHERE tenant_id = $1 AND authorization_id = $2`,
      [session.tenant_id, session.authorization_id],
    )
    assert.equal(stored.rowCount, 1)
    assert.equal(stored.rows[0].chain_head_hash, chain.head_hash)
    assert.equal(
      stored.rows[0].checkpoint_hash,
      checkpointHash({
        tenant_id: stored.rows[0].tenant_id,
        environment: stored.rows[0].environment,
        authorization_id: stored.rows[0].authorization_id,
        sequence: Number(stored.rows[0].sequence),
        chain_head_hash: stored.rows[0].chain_head_hash,
        checkpointed_at: new Date(stored.rows[0].checkpointed_at).toISOString(),
      }),
    )
    assert.equal(stored.rows[0].checkpoint_hash, checkpoint.checkpoint_hash)

    await assert.rejects(
      pool.query(
        `UPDATE execution_staging_candidate.receipt_checkpoints
            SET chain_head_hash = $3
          WHERE tenant_id = $1 AND authorization_id = $2`,
        [session.tenant_id, session.authorization_id, '9'.repeat(64)],
      ),
      /append-only/,
    )
  })

  await t.test('JSONL export restores into a fresh local database with replay protection intact', async () => {
    const tenantId = 'tenant-dr'
    const active = await seedSession(pool, {
      tenantId,
      authorizationId: 'auth-dr-active',
      rawNonce: 'dr-active-raw-nonce-never-exported',
    })
    const revoked = await seedSession(pool, {
      tenantId,
      authorizationId: 'auth-dr-revoked',
      rawNonce: 'dr-revoked-raw-nonce-never-exported',
    })

    const first = await appendReceipt(pool, active, 1, 'STG-ACT-003', ZERO_HASH)
    const second = await appendReceipt(pool, active, 2, 'STG-ACT-004', first.receipt_hash)
    await addCheckpoint(pool, active, 2, second.receipt_hash)
    await pool.query(
      `INSERT INTO execution_staging_candidate.authorization_revocations
        (tenant_id, environment, authorization_id, revocation_id, reason_code, actor_key_fingerprint, revoked_at)
       VALUES ($1,'staging',$2,'revoke-dr-001','OWNER_REVOKED',$3,$4)`,
      [tenantId, revoked.authorization_id, OWNER_FINGERPRINT, new Date('2026-12-01T13:50:00.000Z').toISOString()],
    )

    const exported = await exportTenantLedger(pool, tenantId)
    assert.equal(exported.manifest.row_counts.authorization_sessions, 2)
    assert.equal(exported.manifest.row_counts.execution_receipts, 2)
    assert.equal(exported.manifest.row_counts.authorization_revocations, 1)
    assert.equal(exported.manifest.row_counts.receipt_checkpoints, 1)
    assert.equal(exported.text.includes('dr-active-raw-nonce-never-exported'), false)
    assert.equal(exported.text.includes('dr-revoked-raw-nonce-never-exported'), false)

    const { dbName, adminUrl, targetUrl } = freshDatabaseUrls(DATABASE_URL)
    const adminPool = new Pool({ connectionString: adminUrl, max: 1 })
    let restorePool
    let created = false
    try {
      await adminPool.query(`CREATE DATABASE "${dbName}"`)
      created = true
      restorePool = new Pool({ connectionString: targetUrl, max: 4 })
      await resetCandidate(restorePool)
      const manifest = await importTenantLedger(restorePool, exported.text)
      assert.deepEqual(manifest.row_counts, exported.manifest.row_counts)

      const restoredChain = await verifyReceiptChain(restorePool, tenantId, active.authorization_id)
      assert.equal(restoredChain.count, 2)
      assert.equal(restoredChain.head_hash, second.receipt_hash)

      const checkpoint = await restorePool.query(
        `SELECT sequence, chain_head_hash
           FROM execution_staging_candidate.receipt_checkpoints
          WHERE tenant_id = $1 AND authorization_id = $2`,
        [tenantId, active.authorization_id],
      )
      assert.deepEqual(
        checkpoint.rows.map((row) => ({ sequence: Number(row.sequence), chain_head_hash: row.chain_head_hash })),
        [{ sequence: 2, chain_head_hash: second.receipt_hash }],
      )

      await assert.rejects(
        guardedMockDispatch(restorePool, tenantId, revoked.authorization_id, { count: 0 }),
        /authorization revoked/,
      )

      await assert.rejects(
        restorePool.query(
          `INSERT INTO execution_staging_candidate.authorization_sessions
            (tenant_id, environment, authorization_id, nonce_hash, owner_key_fingerprint,
             source_sha, image_digest, provider, region, requested_spend_aud_cents)
           VALUES ($1,'staging','auth-dr-replay-attempt',$2,$3,$4,$5,'render','singapore',0)`,
          [tenantId, active.nonce_hash, OWNER_FINGERPRINT, SOURCE_SHA, IMAGE_DIGEST],
        ),
        (error) => error?.code === '23505',
      )
    } finally {
      if (restorePool) await restorePool.end()
      if (created) {
        await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
      }
      await adminPool.end()
    }
  })

  await pool.end()
})
