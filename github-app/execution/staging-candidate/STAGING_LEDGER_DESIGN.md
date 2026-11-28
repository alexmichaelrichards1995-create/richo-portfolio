# R.I.C.H.O. Marketplace Staging Ledger Design Candidate

Status: **DESIGN CANDIDATE ONLY / NO STAGING DATABASE / NO MIGRATION AUTHORITY / NO PROVIDER ACTIVATION**

This package extends the verified local/CI execution ledger into a reviewable design for a future shared staging ledger. Any real staging executor must use a durable shared nonce ledger so replay state survives process, container, and worker boundaries. It does not provision a database, create remote roles, install secrets, alter GitHub configuration, or authorize any staging mutation.

## Security boundary

A future staging ledger must be isolated from:
- customer-commerce Supabase;
- canonical Marketplace runtime tables;
- legacy Marketplace compatibility tables;
- production databases;
- public database ingress.

The future database identity must be dedicated to the staging execution ledger. Production and customer-commerce credentials are forbidden.

## Environment and tenant isolation

Every authorization session, receipt, revocation and checkpoint is bound to:
- `environment = 'staging'`;
- a non-empty `tenant_id`;
- exact authorization ID;
- exact source SHA and OCI digest;
- exact provider and region.

Tenant access is mediated by database session context:
- `app.environment`;
- `app.tenant_id`.

Row-level security policies must fail closed if either setting is absent or mismatched.

## Least-privilege roles

Candidate roles are NOLOGIN roles:
- `richo_exec_ledger_owner` — owns candidate schema/functions; not an application login;
- `richo_exec_ledger_writer` — may execute approved mutation functions only;
- `richo_exec_ledger_reader` — read-only access through filtered views/functions.

No candidate role may have SUPERUSER, CREATEDB, CREATEROLE, REPLICATION or BYPASSRLS.

Future login identities must be separately created by an owner-approved infrastructure action and granted only one required role.

## Connection and TLS policy

Future shared staging requires:
- TLS required;
- certificate verification required;
- no `sslmode=disable`, `allow`, `prefer` or `require` without CA verification;
- private networking or provider-private ingress;
- connection pool limit documented and bounded;
- statement timeout and lock timeout;
- application_name identifying the staging executor;
- no production database hostname;
- no localhost assumptions outside local/CI tests.

The repository contains no staging database URL or CA material.

## Advisory-lock namespace

A future executor must obtain a transaction-scoped PostgreSQL advisory lock derived from:
`sha256('richo-staging-ledger:v1:' + tenant_id + ':' + authorization_id)`.

Only a deterministic 64-bit projection may be used as the advisory-lock key. The lock supplements, but never replaces, the unique nonce constraint and row locks.

## Revocation law

Authorization can be revoked after signature issuance but before or during execution.

Revocation is append-only:
- authorization ID;
- tenant/environment;
- revocation ID;
- reason code;
- revoked timestamp;
- actor/key fingerprint reference.

Before every mutating action, the execution controller must re-check revocation state. A revoked authorization cannot dispatch additional actions. Existing receipts remain immutable evidence.

Revocation itself does not imply rollback. Compensation remains separately scoped and owner-gated.

## Receipt-chain checkpoints

Receipts retain per-session SHA-256 chaining. A checkpoint records:
- tenant/environment;
- authorization ID;
- receipt sequence;
- current receipt-chain head;
- checkpoint timestamp;
- checkpoint hash.

Checkpoint records are append-only. The candidate supports external anchoring as a future integration point, but this repository does not contact an external transparency service or blockchain.

## Retention and export

Default candidate policy:
- authorization/session metadata: 400 days minimum;
- receipts/revocations/checkpoints: 400 days minimum;
- no automatic hard-delete by the application role;
- export before any owner-approved archival/deletion process;
- exports use JSON Lines with a manifest containing row counts, first/last sequence, chain head and SHA-256 file digest;
- exports exclude raw nonce values and secret material.

Retention changes are owner-gated policy changes.

## Disaster recovery

A staging ledger is not acceptable until a local/CI rehearsal proves:
1. schema creation from an empty database;
2. deterministic seed fixture;
3. logical backup/export;
4. destructive loss simulation in an isolated test database;
5. restore into a fresh database;
6. authorization/session count equality;
7. receipt/revocation/checkpoint count equality;
8. receipt-chain verification after restore;
9. checkpoint head equality;
10. replay protection still rejects previously claimed nonce hashes after restore.

## Migration from local/CI ledger

The future owner-approved path is:
1. freeze an exact reviewed Git SHA;
2. approve the staging-ledger policy version;
3. approve provider/database and spend separately;
4. provision a dedicated staging database;
5. create least-privilege roles;
6. apply the candidate schema as an explicit migration;
7. validate TLS/private-ingress controls;
8. install only staging ledger credentials;
9. import no historical CI secrets;
10. run a synthetic staging authorization with mock action adapters first;
11. produce RCP-STG receipts and DR evidence;
12. only then review whether a real staging mutation adapter should exist.

## Hard stops

This design candidate does not authorize:
- provisioning;
- remote database access;
- production migration;
- production credentials;
- provider/GitHub mutation adapters;
- DNS changes;
- live payments/Connect/payouts;
- PR merge;
- treating CI success as owner approval.
