# Living product specs (curated-market)

> **v2 Direction (`feat/supply-catalog-v2`, 2026-12-28):** `curated-market` is scoped strictly to a **DB-agnostic supply catalog** (sourcing via `.git` whitelist, typed indexing, surfacing) — with auto-routing, manual routing, DB storage, and runtime execution out of scope. See [`2026-12-28-supply-catalog-v2-design.md`](./2026-12-28-supply-catalog-v2-design.md) and [`ADR-028`](../../decisions/ADR-028-supply-catalog-boundary.md). The prior multi-plane state is preserved on the `legacy` branch.

| Spec | Branch | One-line |
| --- | --- | --- |
| [`2026-12-28-supply-catalog-v2-design.md`](./2026-12-28-supply-catalog-v2-design.md) | `feat/supply-catalog-v2` | DB-agnostic sourcing/indexing/surfacing catalog (`.git` whitelist → typed records → external DB → read-only surface; no router, no DB deliverable) |
| [`2026-08-31-agent-agnostic-main-design.md`](./2026-08-31-agent-agnostic-main-design.md) | `main` / `legacy` | Legacy agent-agnostic multi-plane contract (preserved for migration reference) |
| [`2026-08-20-opencode-only-design.md`](./2026-08-20-opencode-only-design.md) | `feat/opencode_only` | Legacy OpenCode-only specialization (out of scope for v2 catalog) |

## Do not conflate

| Topic | Belongs to |
| --- | --- |
| Cursor as **host** (skills, plugins, `cursor-plugin-routing`) | Agent-agnostic `main` |
| Cursor as **OpenCode model provider** (`cursor-opencode-provider`) | OpenCode-only line |
| Default `npm run validate` | `main` |
| `npm run validate:opencode` | `feat/opencode_only` |

## Historical / supporting designs

- Peel migration: [`2026-08-31-agent-agnostic-main-opencode-only-peel-design.md`](./2026-08-31-agent-agnostic-main-opencode-only-peel-design.md)
- HHPE OpenCode fork curated default: [`2026-09-06-hhpe-opencode-curated-default-design.md`](./2026-09-06-hhpe-opencode-curated-default-design.md) (fork always curated-market; authority on `feat/opencode_only`)
- Cursor host realization boundary, ToolSpec, Codex adapter portability, native plugin validation — supporting designs; they do not replace the two living product contracts above.
