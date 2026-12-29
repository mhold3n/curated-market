# Architecture (Curated Market v2)

Canonical boundary record: [ADR-028: Supply Catalog Boundary and Legacy Separation](decisions/ADR-028-supply-catalog-boundary.md).  
Living contract: [Curated Market v2 Design](superpowers/specs/2026-12-28-supply-catalog-v2-design.md).  
Interface contracts & schemas: [schemas/README.md](../schemas/README.md).

## Two-layer sourcing contract

1. **Outer layer (user whitelist):** Pure `.git` URLs with optional pinned commit SHA and subpath filters (`schemas/git-source-whitelist.schema.json`). Non-git package schemes (`npm:`, `uv:`, `oci:`, `file:`, `local:`) are rejected.
2. **Inner layer (machine-derived, typed):** Inspecting a resolved `.git` commit emits specialized records (`skill`, `mcp`, `runtime`, `proxy`) conforming to `schemas/catalog-item.schema.json`. Underlying package coordinates live in `dependencies[]` under parent `.git` provenance.

## DB-agnostic wiring

`lib/supply-catalog/catalog.mjs` contains no hard-coded database implementation. Any external store connects via:

- A declarative `db-wiring-config` (`schemas/db-wiring-config.schema.json`) mapping native DB fields, addressing templates, capabilities, and read-only `verification_sops`.
- A `DbWiringAdapter` implementation providing `describe()`, read-only `listBindings()` / `resolveContentUri()` / `probe()`, and onboarding-only idempotent `install()`.

`examples/reference-fs-db/` is strictly a reference wiring example, not a Market deliverable.

## Separation from Runtime Hub & routers

`curated-market` emits a read-only `CatalogSurface` (`schemas/catalog-surface.schema.json`). The downstream Runtime Hub (out of scope here) consumes that surface, gates on `readiness_status === "ready"`, forwards `user_action_flags[]` to the user when items need install/auth/repair, and feeds separate manual and automated routers.

Legacy multi-plane code (`cursor-plugin-routing/`, `lib/function-control/`, `registry/adapters/`, legacy default DB manifests) has been removed from this branch and preserved on `legacy` (`494fc37`) — see [MIGRATION-FROM-LEGACY.md](MIGRATION-FROM-LEGACY.md).
