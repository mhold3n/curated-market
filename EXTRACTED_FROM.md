# Extracted: `cursor-plugin-routing`

Extracted verbatim from `mhold3n/curated-market` branch `legacy` (`494fc37`) on 2026-12-28 per `ADR-028`.

- **Reason:** Auto-routing (candidate ranking, session-start indexing, and shell route-gate hooks) is out of scope for `curated-market` v2 (which is strictly a DB-agnostic sourcing, indexing, and surfacing catalog).
- **Target home:** Downstream Runtime Hub or standalone Cursor host plugin repository.
- **Original unit tests:** Preserved on `mhold3n/curated-market` branch `legacy` at `tests/plugin-routing-index.test.mjs` and `tests/cursor-routing-gate.test.mjs`.
- **Original status doc:** Included at `legacy-reference/plugin-routing-cursor.md`.
