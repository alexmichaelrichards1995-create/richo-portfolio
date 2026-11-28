#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const read = (name) => readFile(new URL(name, import.meta.url), 'utf8')
const [doc, sql, policyText] = await Promise.all([
  read('STAGING_LEDGER_DESIGN.md'),
  read('001_staging_ledger_candidate.sql.example'),
  read('staging-ledger-policy.json.example'),
])
const policy = JSON.parse(policyText)

assert.equal(policy.status, 'DESIGN_CANDIDATE_NO_EXECUTION_AUTHORITY')
assert.equal(policy.environment, 'staging')
assert.equal(policy.tenant_isolation.required, true)
assert.equal(policy.tenant_isolation.rls_required, true)
assert.equal(policy.tenant_isolation.fail_closed_on_missing_context, true)
assert.deepEqual(policy.tenant_isolation.session_settings, ['app.environment', 'app.tenant_id'])
assert.equal(policy.database.dedicated, true)
assert.equal(policy.database.customer_supabase_reuse, false)
assert.equal(policy.database.legacy_db_reuse, false)
assert.equal(policy.database.production_db_reuse, false)
assert.equal(policy.database.public_ingress, false)
assert.equal(policy.database.tls_required, true)
assert.equal(policy.database.verify_ca_required, true)
assert.ok(Number.isInteger(policy.database.max_pool_connections) && policy.database.max_pool_connections > 0 && policy.database.max_pool_connections <= 16)
assert.ok(policy.database.statement_timeout_ms > 0)
assert.ok(policy.database.lock_timeout_ms > 0)

for (const role of Object.values(policy.roles)) {
  assert.equal(role.login, false)
  assert.equal(role.superuser, false)
  assert.equal(role.createdb, false)
  assert.equal(role.createrole, false)
  assert.equal(role.replication, false)
  assert.equal(role.bypassrls, false)
}

assert.equal(policy.advisory_lock.required, true)
assert.equal(policy.advisory_lock.transaction_scoped, true)
assert.equal(policy.advisory_lock.unique_nonce_still_required, true)
assert.equal(policy.advisory_lock.row_lock_still_required, true)
assert.equal(policy.revocation.append_only, true)
assert.equal(policy.revocation.recheck_before_each_mutating_action, true)
assert.equal(policy.revocation.rollback_implied, false)
assert.equal(policy.checkpoints.append_only, true)
assert.equal(policy.checkpoints.hash_algorithm, 'sha256')
assert.equal(policy.checkpoints.external_anchor_enabled, false)
assert.ok(policy.retention.minimum_days >= 400)
assert.equal(policy.retention.application_hard_delete_allowed, false)
assert.equal(policy.retention.export_before_archive_or_delete, true)
assert.equal(policy.retention.manifest_sha256_required, true)
assert.equal(policy.retention.raw_nonce_export_allowed, false)
assert.ok(Object.values(policy.approvals).every((value) => value === false))

assert.match(doc, /DESIGN CANDIDATE ONLY/)
assert.match(doc, /Row-level security policies must fail closed/i)
assert.match(doc, /certificate verification required/i)
assert.match(doc, /transaction-scoped PostgreSQL advisory lock/i)
assert.match(doc, /Before every mutating action.*re-check revocation/is)
assert.match(doc, /400 days minimum/)
assert.match(doc, /restore into a fresh database/i)
assert.match(doc, /only then review whether a real staging mutation adapter should exist/i)

assert.match(sql, /CREATE ROLE richo_exec_ledger_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/)
assert.match(sql, /CREATE ROLE richo_exec_ledger_writer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/)
assert.match(sql, /CREATE ROLE richo_exec_ledger_reader NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/)
assert.match(sql, /environment text NOT NULL DEFAULT 'staging' CHECK \(environment = 'staging'\)/)
assert.match(sql, /UNIQUE \(tenant_id, environment, nonce_hash\)/)
assert.match(sql, /authorization_revocations/)
assert.match(sql, /receipt_checkpoints/)
assert.match(sql, /ENABLE ROW LEVEL SECURITY/)
assert.match(sql, /FORCE ROW LEVEL SECURITY/)
assert.match(sql, /current_setting\('app\.tenant_id', true\)/)
assert.match(sql, /current_setting\('app\.environment', true\)/)
assert.match(sql, /staging ledger evidence is append-only/)
assert.match(sql, /REVOKE ALL ON SCHEMA execution_staging_candidate FROM PUBLIC/)
assert.match(sql, /Writer DML remains intentionally ungranted/)
assert.doesNotMatch(sql, /PASSWORD\s+['"]/i)
assert.doesNotMatch(sql, /LOGIN(?!\s+NOSUPERUSER)/)
assert.doesNotMatch(sql, /BYPASSRLS(?!;)/)
assert.doesNotMatch(sql, /postgres(?:ql)?:\/\//i)

console.log('Staging ledger design candidate validated')
