# Reference Filesystem DB Adapter (Example Wiring Only)

> **Not part of the `curated-market` deliverable.** This example exists solely to demonstrate the **default wiring schema** and `DbWiringAdapter` contract (`schemas/README.md`).

Replace this directory's wiring config and adapter module with any external database connector (SQLite, Postgres, Git-backed store, HTTP API, S3/object store) without changing `lib/supply-catalog/` or the JSON Schemas.

## Files

- `db-wiring-config.json` — Declarative `db-wiring-config` (`is_reference_example: true`).
- `reference-fs-manifest-adapter.mjs` — Minimal `DbWiringAdapter` implementation storing immutable commit snapshots under `<dbRoot>/packages/` and an index in `<dbRoot>/items-index.json`.

## Invariants demonstrated

- `listBindings()`, `resolveContentUri()`, and `probe()` are strictly read-only.
- `install()` is onboarding-only (Option A) and idempotent per `(item_id, commit_sha)`.
- Raw secrets are never stored; `auth_requirement` checks logical env var *presence* only.
