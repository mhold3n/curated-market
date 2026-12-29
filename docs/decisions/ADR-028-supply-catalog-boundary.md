# ADR-028: Supply Catalog Boundary and Legacy Separation

## Status

Accepted (on `feat/supply-catalog-v2`; legacy multi-plane state preserved on `legacy`)

## Date

2026-12-28

## Context

Over time, `curated-market` accumulated four distinct authorities inside one repository and across diverging branches:

1. **Vended/Supply** (`registry/manifests/packages.lock.yaml`, `capabilities.yaml`, package preservation).
2. **Compatibility/Capability Realization** (`registry/adapters/*`, `lib/behavior-projection.mjs`, host symlink sync, `cursor-plugin-routing/`).
3. **Function Control** (`ADR-027`, `lib/function-control/*` — multi-account OAuth, encrypted vault, authorization leases, routing policy).
4. **Live Store / Host Picker Coupling** (`feat/market-input-output-control-plane` / PR #14, which framed Market as the live store and wired T3's `$` picker directly to local manifest files).

`ADR-026` explicitly recorded that co-location of Supply and Realization was a historical mismatch, not proof that `curated-market` owns execution, routing, or runtime realization. In addition, hard-coding local manifest files fused the **catalog interpretation logic** to one **default database**, preventing `curated-market` from interfacing with arbitrary external databases.

## Decision

Split the conceptual architecture into two independent deliverables and restrict **`curated-market`** strictly to the first:

1. **Supply Catalog (`curated-market`, this repository on `feat/supply-catalog-v2`)** — A DB-agnostic **sourcing, indexing, and surfacing** layer. It is **not** a database, **not** a runtime hub, **not** a credential vault, and **not** a router.
2. **Skill / MCP / Proxy Runtime Hub (separate downstream deliverable, out of scope here)** — Consumes the Catalog's surfaced descriptors, runs the DB readiness gate (*"downloaded and working in the active DB?"*), and exposes ready items to separate manual and automated routers.

### Core architectural decisions

- **Not a database:** The Catalog interprets any external database through a declarative wiring configuration and adapter interface (`schemas/db-wiring-config.schema.json`, `schemas/README.md`). A built-in default DB (e.g. legacy local manifest layout) may serve strictly as a **reference wiring example** and is **not** part of the Market deliverable.
- **Two-layer sourcing contract (`.git` whitelist + typed inner schema):**
  - *Outer layer (user-facing whitelist):* Pure `.git` URLs with optional pinned `ref` or commit SHA (`schemas/git-source-whitelist.schema.json`).
  - *Inner layer (machine-derived, specialized):* Typed records (`skill`, `mcp`, `runtime`, `proxy`) derived from inspecting the `.git` source (`schemas/catalog-item.schema.json`). Non-git package coordinates (`npm:`, `uv:`, `oci:`, remote MCP endpoints) appear as declared `dependencies` under a `.git` item's provenance rather than bypassing the `.git` whitelist.
- **DB owns content routing:** `.git` links are whitelisted sourcing pointers. Actual item content, installation artifacts, and content-routing addresses (`db_address`) live in the active database.
- **Option A onboarding vs. runtime trust boundary:**
  - *Onboarding (explicit user `.git` submission):* Submitting a `.git` link authorizes the stack to automatically inspect the repo, derive specialized typed records, install/attach items in the active DB via the DB connector, and run readiness probes.
  - *Runtime (surfacing & downstream use):* **Fail-closed and read-only.** Readiness checks verify *"downloaded and working in the active DB?"* using the DB connector's tools/pathways/SOPs. If missing or degraded, the item is surfaced with a user action flag (e.g., `needs_install`, `needs_auth`, `degraded`). Runtime never silently installs items mid-task.
- **Readiness gate vs. routing separation:** Verification of DB availability is distinct from manual or automated routing policy.
- **Auto-router removed from scope:** Auto-routing (`cursor-plugin-routing/` ranking scripts, hooks, and route-gate enforcement) and manual routing (e.g. T3 `$` picker integration) are **explicitly out of scope** for `curated-market`. The Catalog may carry opaque, descriptive `routing_hints` metadata derived from source items, but it never ranks, gates, selects, or invokes items.

## Relationship to prior ADRs and branches

| Artifact | Status under ADR-028 |
| --- | --- |
| `legacy` branch (`494fc37`) | Frozen snapshot of prior multi-plane `main` for reference and extraction |
| `ADR-026` (HHPE plane authority model) | Amended: resolves the Supply vs. Realization co-location mismatch by scoping `curated-market` to Supply/Catalog only |
| `ADR-027` (Function Control Plane) | Ownership unchanged as a separate logical authority; marked for extraction out of `curated-market` into the Runtime Hub or a sibling service |
| `feat/opencode_only` | Out of scope for v2 Catalog; OpenCode-specific personalization belongs to downstream Runtime Hub / host layer |
| `feat/market-input-output-control-plane` (PR #14) | Superseded conceptually: Market is **not** the live store, and T3 `$` picker is a downstream manual-router consumer, not Market scope |
| `cursor-plugin-routing/` | **Deprecated / out of scope** — auto-router belongs in Runtime Hub or host plugins |

## Legacy path disposition (executed on `feat/supply-catalog-v2`; see `docs/MIGRATION-FROM-LEGACY.md`)

> Extraction complete: `cursor-plugin-routing/` is extracted standalone on `extract/cursor-plugin-routing` (`51342e4`), and all legacy multi-plane paths remain preserved verbatim on `legacy` (`494fc37`).

| Existing path | v2 Disposition | Target home |
| --- | --- | --- |
| `registry/manifests/*.yaml`, `registry/packages/` | Reclassify as reference wiring example only | Example fixture / external active DB (not deliverable) |
| `lib/registry.mjs`, `lib/tool-contracts.mjs`, `lib/capability-checks.mjs` | Replace / refactor onto `DbWiringAdapter` + typed `catalog-item` schemas | `curated-market` v2 core |
| `cursor-plugin-routing/` | Deprecate & extract | Runtime Hub / Cursor host plugin |
| `lib/function-control/`, `registry/providers/` | Extract (not part of Catalog) | Runtime Hub or standalone Function Control service |
| `registry/adapters/`, `lib/behavior-projection.mjs`, `scripts/sync-adapters.mjs` | Extract (host realization) | Runtime Hub / host adapter layer |
| `docs/decisions/ADR-001`..`ADR-027` | Retain as historical record on `legacy` and branch archive | Historical provenance |

## Non-authority

`curated-market` v2 does **not** own:

- Item database storage or hosting (beyond a minimal reference wiring example)
- Auto-router ranking, gating, or prompt/shell interception hooks
- Manual router UI or host pickers (e.g., T3 `$`)
- Execution, MCP process hosting, proxy runtime, or credential vault / OAuth leases
- Silent mid-task installation or remediation of missing/broken DB items

## Consequences

- Any external DB (local filesystem/YAML, SQLite, Postgres, Git-backed store, HTTP API) can back `curated-market` by implementing `DbWiringAdapter` and supplying a wiring config matching `schemas/db-wiring-config.schema.json`.
- Downstream Runtime Hubs get a stable, typed, readiness-annotated surface (`schemas/catalog-surface.schema.json`) without coupling to any specific DB format or `.git` layout.
- Extraction of `cursor-plugin-routing/`, `lib/function-control/`, and host adapters occurs in separate follow-on PRs/repos; this ADR locks the boundary and contracts first.
