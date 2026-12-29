# Curated Market (v2)

**DB-agnostic sourcing, indexing, and surfacing catalog** for skills, MCP servers, runtimes, and proxies.

> **Branch note:** This branch (`feat/supply-catalog-v2`) implements **Curated Market v2** per [`ADR-028`](docs/decisions/ADR-028-supply-catalog-boundary.md) and [`docs/superpowers/specs/2026-12-28-supply-catalog-v2-design.md`](docs/superpowers/specs/2026-12-28-supply-catalog-v2-design.md).
> The prior multi-plane implementation is preserved intact on the [`legacy`](https://github.com/mhold3n/curated-market/tree/legacy) branch (`494fc37`), and `cursor-plugin-routing` is extracted standalone on [`extract/cursor-plugin-routing`](https://github.com/mhold3n/curated-market/tree/extract/cursor-plugin-routing).

## What `curated-market` Is (and Is Not)

| In scope | Out of scope (downstream / extracted) |
| --- | --- |
| `.git`-only whitelist sourcing (`schemas/git-source-whitelist.schema.json`) | Auto-router ranking, hooks, route-gate (`extract/cursor-plugin-routing`) |
| Typed item indexing: `skill`, `mcp`, `runtime`, `proxy` (`schemas/catalog-item.schema.json`) | Manual router UI / host pickers (e.g. T3 `$`) |
| Declarative DB wiring contract (`schemas/db-wiring-config.schema.json`, `DbWiringAdapter`) | Database storage deliverable (`examples/reference-fs-db/` is wiring example only) |
| Read-only surfacing with readiness status & user flags (`schemas/catalog-surface.schema.json`) | Runtime execution, MCP/proxy hosting, Function Control OAuth vault (`ADR-027`) |

## Trust Boundary (Option A)

- **Onboarding (`onboardSource`):** Explicit user `.git` submission authorizes automated inspect → derive typed records → install into active DB → initial readiness probe.
- **Surfacing (`surface`):** Strictly read-only and fail-closed. Verifies *"downloaded and working in the active DB?"* via the DB connector's SOPs; flags missing/broken items (`needs_install`, `needs_auth`, `drift_detected`, `db_unreachable`) and **never** silently installs mid-task.

## Layout

- `lib/supply-catalog/` — Zero-dependency ESM core (`validate`, `git-source`, `inspector`, `catalog`).
- `schemas/` — Normative Draft 2020-12 JSON Schemas, `DbWiringAdapter` / `SupplyCatalog` contracts, and schema examples.
- `bin/curated-market` — CLI (`validate-schemas`, `validate-*`, `onboard`, `surface`).
- `examples/reference-fs-db/` — **Reference wiring example only** (not a Market-owned DB deliverable).
- `tests/` — Hermetic unit & end-to-end tests (`node --test`).
- `docs/MIGRATION-FROM-LEGACY.md` — Map of every subsystem extracted/removed from `legacy`.

## Quickstart

```sh
# Validate all schemas and reference examples (zero external dependencies)
npm run validate:schemas
npm run validate:examples
npm test

# Surface items from an active DB (read-only)
node bin/curated-market surface \
  --wiring examples/reference-fs-db/db-wiring-config.json \
  --db-root /path/to/active-db

# Onboard an explicit .git source into the active DB (Option A)
node bin/curated-market onboard \
  --git https://github.com/obra/superpowers.git \
  --ref main \
  --subpath skills/brainstorming \
  --wiring examples/reference-fs-db/db-wiring-config.json \
  --db-root /path/to/active-db
```

Non-git package coordinates (`npm:`, `uv:`, `oci:`, etc.) are rejected at the `.git` whitelist boundary and belong inside derived items' `dependencies[]` under parent `.git` provenance.
