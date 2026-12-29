# Curated Market v2 — DB-Agnostic Supply Catalog

**Status:** Living product contract on `feat/supply-catalog-v2`  
**Date:** 2026-12-28  
**Decision record:** [`docs/decisions/ADR-028-supply-catalog-boundary.md`](../../decisions/ADR-028-supply-catalog-boundary.md)  
**Contracts & schemas:** [`schemas/README.md`](../../../schemas/README.md)  
**Legacy snapshot:** `legacy` branch (`494fc37`) — preserves prior multi-plane `curated-market`

## One-line contract

**`curated-market` is a DB-agnostic sourcing, indexing, and surfacing layer for skills, MCPs, runtimes, and proxies — driven by whitelisted `.git` links, wired to any external database, with no built-in DB deliverable and no router.**

## Scope boundary

```mermaid
flowchart LR
  subgraph User["User (explicit action)"]
    gitlink[".git URL (+ optional ref/commit)"]
  end

  subgraph CM["curated-market v2 (IN SCOPE)"]
    wl["Whitelist Intake (.git only)"]
    idx["Inspector / Indexer (typed schema)"]
    surf["Surfacing Interface (read-only)"]
  end

  subgraph DB["Active Database (EXTERNAL — swappable)"]
    conn["DB Wiring Adapter (tools / SOPs / probes)"]
    store["Content & db_address routing"]
  end

  subgraph Hub["Runtime Hub & Hosts (OUT OF SCOPE)"]
    gate["DB Readiness Gate (verify or flag user)"]
    manual["Manual Router (e.g. $ picker)"]
    auto["Auto Router (ranking / hooks / SOPs)"]
    exec["Execution / MCP / Proxy Runtime"]
  end

  gitlink -->|"Option A: approved auto-install"| wl
  wl --> idx
  idx -->|"install + attach db_address + probe"| conn
  conn <--> store
  store -->|"interpret"| surf
  surf -->|"typed descriptors + readiness + flags"| gate
  gate -->|"ready only"| manual
  gate -->|"ready only"| auto
  manual --> exec
  auto --> exec
```

### In scope (`curated-market`)

1. **Sourcing:** Accept whitelisted `.git` URLs (with optional ref/commit SHA and subpath filter).
2. **Indexing:** Inspect `.git` sources and derive specialized typed item records (`skill`, `mcp`, `runtime`, `proxy`) with declared dependencies, readiness probes, SOP references, and descriptive routing hints.
3. **DB Wiring Contract:** Define how *any* external database attaches via a declarative wiring config and `DbWiringAdapter` interface (connector, address mapping, install/probe hooks).
4. **Surfacing:** Expose a normalized, read-only catalog surface (`schemas/catalog-surface.schema.json`) containing typed items, DB addresses, readiness status, and explicit user action flags.

### Explicitly out of scope

- **Auto-router functionality:** No candidate ranking, shell/prompt gating hooks, route-gate enforcement, or automatic tool selection (legacy `cursor-plugin-routing/` is deprecated and slated for extraction).
- **Manual router / UI pickers:** No host `$` pickers or T3/OpenCode/Cursor menu injectors.
- **Database deliverable:** A minimal default DB layout may exist only as a **reference example** demonstrating the wiring schema. It is **not** part of the deliverable.
- **Runtime execution & proxy hosting:** No MCP daemon management, runtime binary execution, OAuth account vaults, token leases, or Function Control (`ADR-027`).
- **Silent runtime installation:** Missing or broken items surfaced at runtime are flagged to the user (`needs_install`, `degraded`, `needs_auth`); the system never silently installs mid-task.

## Key flows

### 1. Onboarding flow (Option A — explicit `.git` submission)

Trigger: user explicitly submits a `.git` URL (optionally pinned to a tag/branch/commit SHA).

1. **Validate whitelist entry** against `schemas/git-source-whitelist.schema.json` (must be a valid Git URL; optional pin and subpath filter).
2. **Resolve immutable revision:** Fetch/ls-remote the repository and lock an exact 40-char commit SHA.
3. **Inspect & derive typed records:** Parse repository manifests, `SKILL.md` frontmatter, MCP server definitions, runtime specs, and proxy metadata into one or more typed records conforming to `schemas/catalog-item.schema.json`.
   - Multi-item repositories emit one record per discovered item, each anchored to `(git_url, commit_sha, subpath)`.
   - Non-git runtime/package coordinates (`npm:`, `uv:`, `oci:`, remote `https:` endpoints) are captured inside `dependencies[]` under the parent `.git` item's provenance — never as un-sourced top-level whitelist entries.
4. **Install & bind in active DB:** Invoke `DbWiringAdapter.install()` to store/register content in the active DB and return the concrete `db_address` and `content_uri`.
5. **Run initial readiness probe:** Invoke `DbWiringAdapter.probe()` using the item's `readiness_probe` SOP/tool specification.
6. **Record outcome (never silently drop):**
   - Probe passes → `readiness_status: "ready"`.
   - Installed but dependency/auth missing → `readiness_status: "needs_auth"` or `"degraded"`, emitting a structured `user_action_flags[]` entry.
   - Install or probe error → `readiness_status: "error"`, emitting an actionable diagnostic.

### 2. Surfacing & readiness flow (fail-closed, read-only)

Trigger: a downstream Runtime Hub, manual router, or auto router requests the catalog surface.

1. **Interpret active DB** through `DbWiringAdapter.listBindings()` and the configured `db-wiring-config` field mappings.
2. **Check readiness (read-only):** For each bound item (or on-demand cache refresh), verify *"downloaded and working in the active DB?"* using `DbWiringAdapter.probe()` / the DB's connector SOPs. Never call `install()` during surfacing.
3. **Emit catalog surface** conforming to `schemas/catalog-surface.schema.json`:
   - `items[]`: typed item descriptor + `db_binding` + `readiness_status` + `routing_hints`.
   - `user_action_flags[]`: explicit flags (`needs_install`, `needs_auth`, `probe_failed`, `drift_detected`, `source_unpinned`) telling the user what needs attention, with the whitelisted `.git` URL and remediation SOP.
4. **Downstream separation:** The Runtime Hub filters on `readiness_status === "ready"` (or honors operator overrides) before exposing items to manual or auto routers.

## Specialized item kinds

| `kind` | Purpose | Key typed metadata |
| --- | --- | --- |
| `skill` | Reusable agent instruction/workflow package (`SKILL.md` + assets) | `entry_file`, `trigger_hints`, `host_compatibility`, `required_files`, `sop_summary` |
| `mcp` | Model Context Protocol server definition | `transport` (`stdio` / `sse` / `streamable_http`), `launch_hint` / `endpoint_template`, `tool_names_hint`, `auth_requirement` (name/scheme only — no secrets) |
| `runtime` | CLI/binary tool runtime required by skills or MCPs | `commands`, `discovery_method`, `version_probe`, `version_requirement`, `provisioning_hint` |
| `proxy` | Protocol/API proxy adapter metadata | `upstream_protocol`, `auth_scheme_ref`, `exposed_capabilities`, `health_probe_hint` |

> **Security invariant:** No schema accepts raw secrets, bearer tokens, private keys, or inline credentials. Auth fields declare *scheme/reference names only*.

## Edge cases & invariants

1. **Multi-item `.git` repositories:** Uniqueness is keyed by `item_id` (`<source_id>/<kind>/<slug>`), not by `.git` URL alone. Every item retains its exact `source_ref.commit_sha` and `source_ref.subpath`.
2. **Standalone non-git CLIs/MCPs:** Tools shipped primarily via `npm:` or `uv:` (e.g., `ast-grep`, `ctx7`, `playwright-cli` in legacy `tools.yaml`) are modeled either as `dependencies[]` of a `.git` item or via a thin `.git` wrapper repository. Unwrapped non-git whitelist entries require an explicit future ADR — they are rejected by default.
3. **Read-only surfacing guarantee:** `surface()` must have no side effects on the active DB, host filesystem, or network installs.
4. **DB swappability:** Replacing a YAML/filesystem DB with SQLite, Postgres, a Git-backed content store, or an HTTP API requires only a new `db-wiring-config` and `DbWiringAdapter` implementation — zero changes to the item or surface schemas.
5. **Versioned drift detection:** If the active DB's bound `commit_sha` differs from the whitelist's pinned commit, surfacing emits a `drift_detected` flag without silently overwriting the DB binding.
6. **Legacy coexistence:** The prior multi-plane `curated-market` remains untouched on the `legacy` branch. Existing runtime/routing directories on `feat/supply-catalog-v2` are marked for extraction/deprecation in `ADR-028` and will be removed only in dedicated extraction steps.

## Migration overview (from `legacy`)

| Legacy artifact | v2 Role | Action |
| --- | --- | --- |
| `cursor-plugin-routing/` | Auto-router (ranking, hooks, route gate) | **Remove / extract** — out of scope |
| `lib/market-skill-catalog.mjs` (on PR #14) | Skill-only hard-coded reader + T3 `$` formatting | **Replace** with DB-agnostic `surface()` + move `$` picker to Runtime Hub |
| `lib/function-control/`, `registry/providers/` | OAuth vault, leases, routing (`ADR-027`) | **Extract** to Runtime Hub / sibling service |
| `registry/adapters/`, `lib/behavior-projection.mjs` | Host-specific realization & symlinks | **Extract** to Runtime Hub / host adapters |
| `registry/manifests/*.yaml` | Legacy default DB data | **Demote** to reference wiring example (not deliverable) |
| `lib/tool-contracts.mjs` | ToolSpec validation & probe hashing | **Reuse/adapt** into `runtime` item probes & canonical hashing |
| `schemas/` (new) | Exact v2 contracts & example fixtures | **Adopt** as source of truth |

## Next planning milestones

1. Implement a minimal `curated-market` v2 reference library validating the four schemas, executing Option A onboarding against a mock/reference `DbWiringAdapter`, and emitting a verified `catalog-surface`.
2. Extract `cursor-plugin-routing/`, `lib/function-control/`, and `registry/adapters/` into their target downstream repo(s) (Runtime Hub / host plugins).
3. Wire the first real external DB adapter (e.g., local filesystem/YAML reference example or SQLite/HTTP DB) and verify full DB-swap equivalence against the same surface contract.
