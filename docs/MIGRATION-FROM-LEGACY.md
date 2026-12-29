# Migration & Extraction from Legacy (`494fc37`)

All legacy multi-plane files removed on `feat/supply-catalog-v2` remain preserved verbatim on the [`legacy`](https://github.com/mhold3n/curated-market/tree/legacy) branch at commit `494fc37`.

## Standalone Extracted Branches

| Subsystem | Extracted Branch | Commit | Contents |
| --- | --- | --- | --- |
| `cursor-plugin-routing` (auto-router) | `extract/cursor-plugin-routing` | `51342e4` | Verbatim plugin root (`.cursor-plugin/`, `hooks/`, `rules/`, `scripts/`, `skills/`), `EXTRACTED_FROM.md`, and `legacy-reference/plugin-routing-cursor.md` |

To push the extracted auto-router into a dedicated repository later:

```sh
git push <target-repo-url> extract/cursor-plugin-routing:main
```

## Removed Legacy Paths (Recoverable from `legacy`)

| Legacy Path | Reason Removed (per `ADR-028`) | Recovery Command |
| --- | --- | --- |
| `cursor-plugin-routing/` | Auto-router (ranking, route-gate, hooks) is out of scope | `git checkout legacy -- cursor-plugin-routing` (or use `extract/cursor-plugin-routing`) |
| `docs/project_status/plugin-routing-cursor.md` | Status doc for extracted `cursor-plugin-routing` | `git checkout legacy -- docs/project_status/plugin-routing-cursor.md` |
| `lib/function-control/`, `registry/providers/`, `bin/hhpe-function-*`, `scripts/m2d-live-function-control.mjs`, `tests/function-control-*`, `tests/fixtures/function-control/` | Function Control (`ADR-027`) is a separate credential/routing authority | `git checkout legacy -- lib/function-control registry/providers bin/hhpe-function-import-auth bin/hhpe-function-resolve bin/hhpe-function-status` |
| `registry/adapters/`, `lib/behavior-projection.mjs`, `lib/cursor-provenance.mjs`, `lib/execution-resolve.mjs`, `scripts/sync-adapters.mjs` | Host realization / projections belong to Runtime Hub or host adapter layer | `git checkout legacy -- registry/adapters lib/behavior-projection.mjs lib/cursor-provenance.mjs lib/execution-resolve.mjs scripts/sync-adapters.mjs` |
| `registry/manifests/`, `registry/overlays/`, `registry/schemas/`, `lib/registry.mjs`, `lib/skills-ci.mjs`, `lib/capability-checks.mjs`, `lib/tool-contracts.mjs`, `bin/hhpe-registry-*`, `bin/hhpe-skills-ci`, `scripts/generate-*.mjs`, `reports/` | Legacy default DB & hard-coded filesystem registry (replaced by `lib/supply-catalog/` + `schemas/` + `examples/reference-fs-db/`) | `git checkout legacy -- registry lib/registry.mjs lib/tool-contracts.mjs` |
| Legacy `tests/` & legacy operational docs (`docs/adding-*.md`, `docs/operations.md`, `docs/host-*.md`, etc.) | Tied exclusively to removed legacy subsystems | `git checkout legacy -- <path>` |

## Preserved Historical Records

`docs/decisions/ADR-001` through `ADR-027`, `docs/superpowers/specs/`, and `docs/superpowers/plans/` remain in-repo for architectural provenance and cross-references.

## Open Upstream PRs Left Untouched

- `main` (`494fc37`) remains untouched on GitHub.
- `feat/market-input-output-control-plane` (PR #14, T3 `$` picker manual-router integration) remains open for reference; its manual-router scope belongs downstream in the Runtime Hub / T3 host.
