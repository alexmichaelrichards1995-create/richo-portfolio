import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const read = (name) => readFile(new URL(`../execution/staging-candidate/${name}`, import.meta.url), 'utf8')

test('staging ledger candidate is isolated, least-privilege and owner-gated', async () => {
  const [doc, sql, policyText] = await Promise.all([
    read('STAGING_LEDGER_DESIGN.md'),
    read('001_staging_ledger_candidate.sql.example'),
    read('staging-ledger-policy.json.example'),
  ])
  const policy = JSON.parse(policyText)

  assert.equal(policy.status, 'DESIGN_CANDIDATE_NO_EXECUTION_AUTHORITY')
  assert.equal(policy.environment, 'staging')
  assert.equal(policy.database.dedicated, true)
  assert.equal(policy.database.public_ingress, false)
  assert.equal(policy.database.tls_required, true)
  assert.equal(policy.database.verify_ca_required, true)
  assert.equal(policy.tenant_isolation.rls_required, true)
  assert.ok(Object.values(policy.roles).every((role) => Object.entries(role).every(([key, value]) => key === 'name' || value === false)))
  assert.ok(Object.values(policy.approvals).every((value) => value === false))

  assert.match(sql, /FORCE ROW LEVEL SECURITY/)
  assert.match(sql, /UNIQUE \(tenant_id, environment, nonce_hash\)/)
  assert.match(sql, /authorization_revocations/)
  assert.match(sql, /receipt_checkpoints/)
  assert.match(sql, /NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/)
  assert.match(sql, /Writer DML remains intentionally ungranted/)
  assert.doesNotMatch(sql, /PASSWORD\s+['"]/i)

  assert.match(doc, /Revocation is append-only/)
  assert.match(doc, /external anchoring as a future integration point/)
  assert.match(doc, /exports use JSON Lines/)
  assert.match(doc, /replay protection still rejects previously claimed nonce hashes after restore/)
  assert.match(doc, /does not authorize.*provisioning/is)
})
