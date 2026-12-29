# Curated Market v2 — Schemas & Interface Contracts

These Draft 2020-12 JSON Schemas define the normative boundary for `curated-market` v2 (see [`ADR-028`](../docs/decisions/ADR-028-supply-catalog-boundary.md) and [`2026-12-28-supply-catalog-v2-design.md`](../docs/superpowers/specs/2026-12-28-supply-catalog-v2-design.md)).

## Schema Index

| Schema | Role | Consumer / Producer |
| --- | --- | --- |
| [`git-source-whitelist.schema.json`](./git-source-whitelist.schema.json) | Outer user-facing `.git` whitelist input | User → Catalog Collector (Option A onboarding) |
| [`catalog-item.schema.json`](./catalog-item.schema.json) | Inner machine-derived specialized typed item (`skill`, `mcp`, `runtime`, `proxy`) | Catalog Inspector → DB Binding & Surfacing |
| [`db-wiring-config.schema.json`](./db-wiring-config.schema.json) | Declarative wiring mapping *any* external DB onto the Catalog | DB Integrator → Catalog |
| [`catalog-surface.schema.json`](./catalog-surface.schema.json) | Read-only surfaced output with readiness status & user action flags | Catalog → Runtime Hub / Routers |

Reference wiring examples (demonstrating the **default wiring schema only — not the DB deliverable**) live under [`examples/`](./examples/).

---

## Interface Contract: `DbWiringAdapter`

Any external database (local YAML/filesystem, SQLite, Postgres, Git-backed store, HTTP API) connects to `curated-market` by providing a `db-wiring-config` document and implementing `DbWiringAdapter`.

```ts
export interface DbWiringAdapter {
  /** Returns validated wiring metadata for this DB instance. */
  describe(): DbWiringConfig;

  /**
   * Read-only: lists current bindings stored in the active DB.
   * Must NOT clone, download, install, or mutate DB state.
   */
  listBindings(filter?: {
    source_id?: string;
    kind?: "skill" | "mcp" | "runtime" | "proxy";
    item_id?: string;
  }): Promise<DbBindingRecord[]>;

  /**
   * Read-only: resolves a DB address to a content-routing URI for the Runtime Hub.
   * Returns null if absent; never fetches from upstream .git links.
   */
  resolveContentUri(dbAddress: string): Promise<string | null>;

  /**
   * Read-only: verifies "downloaded and working in the active DB?"
   * Uses the DB connector's tools/pathways/SOPs declared in verification_sops.
   * Must honor readiness_probe.side_effect_free === true.
   */
  probe(item: CatalogItem, binding: DbBindingRecord): Promise<ProbeResult>;

  /**
   * ONBOARDING ONLY (Option A — explicit user .git submission).
   * Installs/attaches a derived item and its resolved source revision into the active DB.
   * Idempotent for identical (item_id, commit_sha).
   * Forbidden during surface() / runtime lookups.
   */
  install(request: InstallRequest): Promise<DbBindingRecord>;

  /**
   * Optional: removes a binding/artifact when explicitly requested by an operator.
   */
  remove?(dbAddress: string): Promise<void>;
}

export interface InstallRequest {
  item: Omit<CatalogItem, "db_binding">;
  source_snapshot_path_or_ref: string;
  requested_by: string;
  approved_via_whitelist_source_id: string;
}

export interface DbBindingRecord {
  db_id: string;
  item_id: string;
  db_address: string;
  content_uri?: string;
  bound_commit_sha: string;
  binding_state: "bound" | "pending_install" | "stale" | "missing" | "error";
  content_digest?: string;
  bound_at: string; // RFC 3339 date-time
  raw_record?: Record<string, unknown>;
}

export interface ProbeResult {
  probe_id: string;
  ok: boolean;
  readiness_status: "ready" | "missing" | "degraded" | "needs_auth" | "pending" | "error" | "unknown";
  message: string;
  observed_version?: string;
  sop_id?: string;
  duration_ms?: number;
  flag_code?:
    | "needs_install"
    | "needs_auth"
    | "probe_failed"
    | "drift_detected"
    | "dependency_missing"
    | "source_unpinned"
    | "db_unreachable";
  remediation_action?: string;
}
```

### Adapter invariants

1. **Read/write separation:** Only `install()` (and optional `remove()`) may mutate the active DB. `listBindings()`, `resolveContentUri()`, and `probe()` must be strictly read-only and side-effect free.
2. **Idempotency:** Calling `install()` repeatedly for the same `(item_id, commit_sha)` returns the same `db_address` and digest without duplicating records.
3. **No hidden credentials:** Neither `DbWiringConfig` nor `CatalogItem` nor `CatalogSurface` may store raw secrets, tokens, or private keys. `connection_ref` and `auth_requirement.credential_ref_name` are logical lookup names only.
4. **Fail-closed errors:** Unreachable DB → return `completeness: "degraded"` and a `user_action_flags[]` entry with `flag_code: "db_unreachable"`. Never substitute stale cached items as `ready`.

---

## Interface Contract: `SupplyCatalog`

```ts
export interface SupplyCatalog {
  /**
   * ONBOARDING (Option A):
   * 1. Validates GitSourceEntry against git-source-whitelist.schema.json.
   * 2. Resolves exact 40-char commit SHA.
   * 3. Inspects repo and derives specialized CatalogItem drafts.
   * 4. Calls adapter.install() and adapter.probe() for each derived item.
   * 5. Returns the resulting items and any user_action_flags.
   */
  onboardSource(entry: GitSourceEntry): Promise<OnboardingResult>;

  /**
   * RUNTIME / SURFACING (strictly read-only):
   * 1. Calls adapter.listBindings() and maps records via db-wiring-config.field_mapping.
   * 2. Checks drift against the active whitelist's pinned_commit (without overwriting).
   * 3. Calls adapter.probe() using DB verification SOPs.
   * 4. Emits a CatalogSurface conforming to catalog-surface.schema.json.
   *
   * Never calls adapter.install().
   * Never performs auto-routing, ranking, or manual picker UI formatting.
   */
  surface(options?: {
    kinds?: Array<"skill" | "mcp" | "runtime" | "proxy">;
    include_non_ready?: boolean;
    source_ids?: string[];
  }): Promise<CatalogSurface>;
}
```

### Standard error codes

| Code | Meaning | Behavior |
| --- | --- | --- |
| `WHITELIST_INVALID_URL` | Source is not an allowed `.git` URL (e.g. `npm:`, `uv:`, `file:`) | Reject onboarding before network fetch |
| `SOURCE_UNREACHABLE` | `.git` URL could not be resolved or fetched | Emit diagnostic; do not touch active DB |
| `INSPECTION_FAILED` | Repo fetched, but no valid typed item definitions could be parsed | Record error; do not install partial item |
| `DB_UNREACHABLE` | Active DB connector cannot be reached | `surface()` returns `completeness: "degraded"` + `db_unreachable` flag |
| `DRIFT_DETECTED` | Active DB `bound_commit_sha` differs from whitelist `pinned_commit` | Surface item with `drift_detected` flag; never auto-overwrite |
| `READINESS_FAILED` | Item is bound in DB, but `probe()` returned `ok: false` | Mark non-`ready` and attach `user_action_flags[]` entry |

---

## Downstream Handoff (to Runtime Hub — Out of Scope)

The Runtime Hub consumes `CatalogSurface`:

1. Read `items[]` and inspect `readiness_status`.
2. **Readiness gate (separate from routing):** Allow only `readiness_status === "ready"` items into routing surfaces; forward `user_action_flags[]` directly to the user when an item needs install/auth/repair.
3. **Manual / auto routers:** Consume `item.item_id`, `item.kind`, `item.spec`, `item.routing_hints`, and `item.db_binding.content_uri` to decide *whether/how* to invoke the item via the DB-backed content route.
