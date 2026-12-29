# Curated Market v2 — Operator & Agent Policy

- This branch follows **Curated Market v2** ([`docs/superpowers/specs/2026-12-28-supply-catalog-v2-design.md`](docs/superpowers/specs/2026-12-28-supply-catalog-v2-design.md) and [`ADR-028`](docs/decisions/ADR-028-supply-catalog-boundary.md)).
- `curated-market` owns **sourcing, indexing, and surfacing** only.
- Do **not** add auto-routing, ranking, route-gating hooks, manual picker UIs, host adapters, OAuth vaults, or proxy/runtime execution back into this repository.
- Do **not** bundle a default database as a Market deliverable; `examples/reference-fs-db/` exists strictly to demonstrate the wiring schema.
- Keep `surface()`, `listBindings()`, `resolveContentUri()`, and `probe()` strictly **read-only** and fail-closed. Onboarding installs happen **only** on explicit `.git` submission (`onboardSource`).
- Never store raw secrets, bearer tokens, or API keys in schemas, manifests, or derived catalog items; auth fields hold logical reference names only.
- Prior multi-plane state is preserved on the `legacy` branch (`494fc37`); `cursor-plugin-routing` is extracted on `extract/cursor-plugin-routing`.
