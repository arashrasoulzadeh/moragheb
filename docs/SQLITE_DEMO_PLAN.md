# Persistent SQLite demo (proposal)

Status: design proposal only; SQLite is not implemented.

## Goal

Provide a zero-Docker, single-process demo with durable configuration and incident history, while preserving the existing PostgreSQL/Redis production mode.

## Proposed implementation

- Review existing storage interfaces and architecture before changing schemas.
- Implement SQLite-specific Drizzle schema, migrations and repository adapters; preserve IDs, timestamps, JSON and transaction semantics.
- Select backend explicitly with `MORAGHEB_STORAGE=sqlite` and `MORAGHEB_SQLITE_PATH=./data/moragheb.db`.
- Initialize database automatically; keep database and key files outside version control. Persist a securely generated vault key with restricted permissions; never silently replace a key for an existing database.
- Reuse or implement a single-process scheduler without Redis; document limitations around distributed jobs, locking and restart recovery.
- Preserve PostgreSQL/Redis and memory behavior.
- After implementation and validation, switch `make demo` to SQLite and add `make demo-memory` for the current behavior. Update README and environment example.

## Acceptance criteria

- Fresh demo starts without Docker, PostgreSQL or Redis.
- Configuration, encrypted credentials and incident history survive restart.
- Migrations are repeatable and do not destroy existing data.
- Scheduled checks work locally without Redis, with documented restart behavior.
- Storage contract tests cover memory, SQLite and PostgreSQL where applicable.
- Run build, typecheck, tests and a restart smoke test before merging implementation.

Do not treat this proposal as a working SQLite backend.
