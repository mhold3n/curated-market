/**
 * Curated Market v2 SupplyCatalog core:
 * - `onboardSource(entry)` — Option A explicit `.git` submission: validate → resolve → inspect → install → probe.
 * - `surface(options)` — strictly read-only interpretation of active DB via wiring config + readiness checks.
 *
 * Out of scope by design (ADR-028): no DB deliverable, no auto-router, no manual router, no runtime execution.
 */
import { CatalogError, ERROR_CODES } from './errors.mjs';
import { assertAllowedGitUrl, createGitRunner } from './git-source.mjs';
import { inspectSourceTree } from './inspector.mjs';
import {
  validateCatalogItem,
  validateCatalogSurface,
  validateDbWiringConfig,
  validateGitSourceEntry,
  validateWhitelist,
} from './validate.mjs';

/**
 * Evaluates a simple dot / JSONPath expression (e.g. `$.provenance.git_url` or `id`)
 * against a DB record object.
 */
export function getByMappingPath(record, expr) {
  if (!record || typeof record !== 'object' || typeof expr !== 'string' || !expr) {
    return undefined;
  }
  const normalized = expr.replace(/^\$\.?/, '');
  if (!normalized) return record;
  let current = record;
  for (const segment of normalized.split('.')) {
    if (current == null || typeof current !== 'object' || !(segment in current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function bindingToCatalogItem(binding, wiringConfig) {
  const fm = wiringConfig.field_mapping;
  const raw = binding.raw_record ?? null;

  // Prefer mapping raw DB records through declarative field_mapping when provided;
  // fall back to direct structured fields emitted by typed adapters.
  const mappedItemId = (raw && getByMappingPath(raw, fm.item_id)) ?? binding.item_id;
  const mappedKind = (raw && getByMappingPath(raw, fm.kind)) ?? binding.kind;
  const mappedName = (raw && getByMappingPath(raw, fm.name)) ?? binding.name;
  const mappedDescription = (raw && getByMappingPath(raw, fm.description)) ?? binding.description;
  const mappedAvailabilityScope =
    (raw && fm.availability_scope ? getByMappingPath(raw, fm.availability_scope) : undefined) ??
    binding.availability_scope ??
    raw?.availability_scope ??
    'any';
  const mappedSourceId =
    (raw && fm.source_id ? getByMappingPath(raw, fm.source_id) : undefined) ??
    binding.source_ref?.source_id ??
    String(mappedItemId).split('/')[0];
  const mappedGitUrl = (raw && getByMappingPath(raw, fm.source_git_url)) ?? binding.source_ref?.git_url;
  const mappedCommitSha =
    (raw && getByMappingPath(raw, fm.source_commit_sha)) ??
    binding.bound_commit_sha ??
    binding.source_ref?.commit_sha;
  const mappedSubpath =
    (raw && getByMappingPath(raw, fm.source_subpath)) ?? binding.source_ref?.subpath ?? '.';
  const mappedGitTreeSha =
    (raw && fm.source_git_tree_sha ? getByMappingPath(raw, fm.source_git_tree_sha) : undefined) ??
    binding.source_ref?.git_tree_sha;
  const mappedLicenseSpdx =
    (raw && fm.source_license_spdx ? getByMappingPath(raw, fm.source_license_spdx) : undefined) ??
    binding.source_ref?.license_spdx;
  const mappedSpec =
    (raw && fm.spec ? getByMappingPath(raw, fm.spec) : undefined) ?? binding.spec ?? raw?.spec;
  const mappedDbAddress = (raw && getByMappingPath(raw, fm.db_address)) ?? binding.db_address;
  const mappedContentUri =
    (raw && fm.content_uri ? getByMappingPath(raw, fm.content_uri) : undefined) ?? binding.content_uri;
  const mappedBindingState =
    (raw && fm.binding_state ? getByMappingPath(raw, fm.binding_state) : undefined) ?? binding.binding_state;
  const mappedDigest =
    (raw && fm.content_digest ? getByMappingPath(raw, fm.content_digest) : undefined) ?? binding.content_digest;
  const mappedBoundAt =
    (raw && fm.bound_at ? getByMappingPath(raw, fm.bound_at) : undefined) ?? binding.bound_at;
  const mappedDeps =
    (raw && fm.dependencies ? getByMappingPath(raw, fm.dependencies) : undefined) ?? binding.dependencies ?? [];
  const mappedProbe =
    (raw && fm.readiness_probe ? getByMappingPath(raw, fm.readiness_probe) : undefined) ?? binding.readiness_probe;
  const mappedHints =
    (raw && fm.routing_hints ? getByMappingPath(raw, fm.routing_hints) : undefined) ?? binding.routing_hints;

  const item = {
    schema_version: '2.0.0',
    item_id: mappedItemId,
    kind: mappedKind,
    name: mappedName,
    description: mappedDescription,
    availability_scope: mappedAvailabilityScope,
    source_ref: {
      source_id: mappedSourceId,
      git_url: mappedGitUrl,
      commit_sha: mappedCommitSha,
      subpath: mappedSubpath,
      ...(mappedGitTreeSha ? { git_tree_sha: mappedGitTreeSha } : {}),
      ...(mappedLicenseSpdx ? { license_spdx: mappedLicenseSpdx } : {}),
    },
    spec: mappedSpec,
    dependencies: mappedDeps,
    readiness_probe: mappedProbe,
    ...(mappedHints ? { routing_hints: mappedHints } : {}),
    db_binding: {
      db_id: binding.db_id ?? wiringConfig.db_id,
      db_address: mappedDbAddress,
      ...(mappedContentUri ? { content_uri: mappedContentUri } : {}),
      ...(binding.bound_commit_sha ? { bound_commit_sha: binding.bound_commit_sha } : {}),
      binding_state: mappedBindingState,
      ...(mappedDigest ? { content_digest: mappedDigest } : {}),
      ...(mappedBoundAt ? { bound_at: mappedBoundAt } : {}),
    },
  };
  return item;
}

function defaultFlagForProbe(item, probeResult) {
  const status = probeResult.readiness_status;
  let flagCode = probeResult.flag_code;
  if (!flagCode) {
    if (status === 'missing') flagCode = 'needs_install';
    else if (status === 'needs_auth') flagCode = 'needs_auth';
    else flagCode = 'probe_failed';
  }
  const severity = status === 'missing' || status === 'error' || status === 'needs_auth' ? 'blocking' : 'warning';
  return {
    flag_code: flagCode,
    severity,
    item_id: item.item_id,
    source_git_url: item.source_ref.git_url,
    db_address: item.db_binding.db_address,
    message: probeResult.message || `${item.item_id} is ${status} in ${item.db_binding.db_id}.`,
    remediation_action:
      probeResult.remediation_action ||
      (flagCode === 'needs_install'
        ? `Run onboarding for ${item.source_ref.git_url} (runtime will not auto-install).`
        : flagCode === 'needs_auth'
          ? `Configure required credential reference for ${item.item_id} and re-check readiness.`
          : `Inspect ${item.item_id} at ${item.db_binding.db_address} and re-run onboarding if needed.`),
    ...(item.readiness_probe?.sop_ref ? { sop_ref: item.readiness_probe.sop_ref } : {}),
  };
}

/**
 * Creates a SupplyCatalog bound to a swappable `DbWiringAdapter`.
 */
export function createSupplyCatalog({
  catalogId = 'curated-market',
  adapter,
  whitelist = { schema_version: '2.0.0', sources: [] },
  gitRunner = createGitRunner(),
  clock = () => new Date().toISOString(),
  installsAtOnce = 1,
} = {}) {
  if (!adapter || typeof adapter.describe !== 'function') {
    throw new Error('createSupplyCatalog requires a DbWiringAdapter implementing describe().');
  }
  const wiringConfig = adapter.describe();
  const wiringValidation = validateDbWiringConfig(wiringConfig);
  if (!wiringValidation.valid) {
    throw new CatalogError(
      ERROR_CODES.SCHEMA_INVALID,
      `Invalid DbWiringConfig for "${wiringConfig?.db_id}": ${wiringValidation.errors.join('; ')}`,
      { details: { errors: wiringValidation.errors } },
    );
  }
  const wlValidation = validateWhitelist(whitelist);
  if (!wlValidation.valid) {
    throw new CatalogError(
      ERROR_CODES.SCHEMA_INVALID,
      `Invalid git-source whitelist: ${wlValidation.errors.join('; ')}`,
      { details: { errors: wlValidation.errors } },
    );
  }

  const defaultPolicy = whitelist.default_onboarding_policy ?? {
    mode: 'auto_install_on_submit',
    runtime_install_allowed: false,
    pin_resolved_commit: true,
    run_initial_probe: true,
  };

  function describeDb() {
    return wiringConfig;
  }

  function getWhitelist() {
    return whitelist;
  }

  /**
   * ONBOARDING (Option A): explicit user `.git` submission approves automated
   * inspect → derive typed records → install into active DB → initial probe.
   */
  async function onboardSource(entry) {
    // Reject non-git URLs immediately with standard WHITELIST_INVALID_URL before generic schema check.
    assertAllowedGitUrl(entry?.git_url);
    const entryValidation = validateGitSourceEntry(entry);
    if (!entryValidation.valid) {
      throw new CatalogError(
        ERROR_CODES.SCHEMA_INVALID,
        `Invalid GitSourceEntry: ${entryValidation.errors.join('; ')}`,
        { subject: entry?.source_id, details: { errors: entryValidation.errors } },
      );
    }

    const policy = entry.onboarding_policy ?? defaultPolicy;
    if (policy.runtime_install_allowed !== false) {
      throw new CatalogError(
        ERROR_CODES.READ_ONLY_VIOLATION,
        'runtime_install_allowed must remain false (Option A trust boundary).',
        { subject: entry.source_id },
      );
    }

    if (!wiringConfig.capabilities.supports_install) {
      throw new CatalogError(
        ERROR_CODES.READ_ONLY_VIOLATION,
        `Active DB "${wiringConfig.db_id}" does not support onboarding installs (supports_install=false).`,
        { subject: entry.source_id },
      );
    }

    const commitSha = await gitRunner.resolveCommit(entry);
    const fetched = await gitRunner.fetchTree(entry, commitSha);
    const installedItems = [];
    const userActionFlags = [];
    const diagnostics = [];

    try {
      const drafts = inspectSourceTree({
        sourceEntry: entry,
        commitSha,
        treeDir: fetched.treeDir,
        gitTreeSha: fetched.gitTreeSha,
      });

      // Nothing is installed until all of it can be.
      for (const draft of drafts) {
        const checked = validateCatalogItem({ ...draft, db_binding: { db_id: wiringConfig.db_id, db_address: draft.item_id, binding_state: 'bound' } });
        if (!checked.valid) {
          throw new CatalogError(
            ERROR_CODES.SCHEMA_INVALID,
            `Derived item "${draft.item_id}" failed schema validation: ${checked.errors.join('; ')}`,
            { subject: draft.item_id, details: { errors: checked.errors } },
          );
        }
      }
      await adapter.prepare?.(drafts, fetched.treeDir);

      const bindings = new Map();
      for (let from = 0; from < drafts.length; from += installsAtOnce) {
        await Promise.all(drafts.slice(from, from + installsAtOnce).map(async (draft) => bindings.set(draft, await adapter.install({
          item: draft,
          source_snapshot_path_or_ref: fetched.treeDir,
          requested_by: entry.submitted_by ?? 'operator',
          approved_via_whitelist_source_id: entry.source_id,
        }))));
      }

      for (const draft of drafts) {
        const binding = bindings.get(draft);
        const boundItem = {
          ...draft,
          db_binding: {
            db_id: binding.db_id,
            db_address: binding.db_address,
            ...(binding.content_uri ? { content_uri: binding.content_uri } : {}),
            ...(binding.bound_commit_sha ? { bound_commit_sha: binding.bound_commit_sha } : {}),
            binding_state: binding.binding_state,
            ...(binding.content_digest ? { content_digest: binding.content_digest } : {}),
            ...(binding.bound_at ? { bound_at: binding.bound_at } : {}),
          },
        };

        const itemValidation = validateCatalogItem(boundItem);
        if (!itemValidation.valid) {
          throw new CatalogError(
            ERROR_CODES.SCHEMA_INVALID,
            `Derived item "${boundItem.item_id}" failed schema validation: ${itemValidation.errors.join('; ')}`,
            { subject: boundItem.item_id, details: { errors: itemValidation.errors } },
          );
        }

        let probeResult = {
          probe_id: boundItem.readiness_probe.probe_id,
          ok: true,
          readiness_status: 'pending',
          message: 'Installed; initial probe skipped by policy.',
        };
        if (policy.run_initial_probe !== false && wiringConfig.capabilities.supports_probe) {
          probeResult = await adapter.probe(boundItem, binding);
          if (!probeResult.ok) {
            userActionFlags.push(defaultFlagForProbe(boundItem, probeResult));
            diagnostics.push({
              level: 'warn',
              code: ERROR_CODES.READINESS_FAILED,
              message: `${boundItem.item_id} installed but failed initial readiness probe: ${probeResult.message}`,
              subject: boundItem.item_id,
            });
          }
        }

        installedItems.push({
          item: boundItem,
          readiness_status: probeResult.readiness_status,
          probe_summary: {
            probe_id: probeResult.probe_id,
            ok: probeResult.ok,
            message: probeResult.message,
            ...(probeResult.observed_version ? { observed_version: probeResult.observed_version } : {}),
            ...(probeResult.sop_id ? { sop_id: probeResult.sop_id } : {}),
            ...(probeResult.duration_ms !== undefined ? { duration_ms: probeResult.duration_ms } : {}),
          },
        });
      }
    } finally {
      fetched.cleanup();
    }

    return {
      source_id: entry.source_id,
      git_url: entry.git_url,
      resolved_commit_sha: commitSha,
      items: installedItems,
      user_action_flags: userActionFlags,
      diagnostics,
    };
  }

  /**
   * RUNTIME / SURFACING (strictly read-only):
   * Interprets active DB bindings, checks drift and readiness via DB connector SOPs,
   * and emits a validated CatalogSurface. NEVER calls `adapter.install()`.
   */
  async function surface(options = {}) {
    const includeNonReady = options.include_non_ready !== false;
    const kindFilter = Array.isArray(options.kinds) && options.kinds.length > 0 ? new Set(options.kinds) : null;
    const sourceFilter =
      Array.isArray(options.source_ids) && options.source_ids.length > 0 ? new Set(options.source_ids) : null;

    const whitelistById = new Map((whitelist.sources ?? []).map((s) => [s.source_id, s]));
    const now = clock();
    const surfacedItems = [];
    const userActionFlags = [];
    const diagnostics = [];

    let bindings;
    try {
      bindings = await adapter.listBindings(
        kindFilter && kindFilter.size === 1 ? { kind: [...kindFilter][0] } : undefined,
      );
    } catch (cause) {
      const degraded = {
        schema_version: '2.0.0',
        catalog_id: catalogId,
        db_id: wiringConfig.db_id,
        generated_at: now,
        completeness: 'degraded',
        items: [],
        user_action_flags: [
          {
            flag_code: 'db_unreachable',
            severity: 'blocking',
            item_id: '*',
            ...(whitelist.sources?.[0]?.git_url ? { source_git_url: whitelist.sources[0].git_url } : {}),
            message: `Active DB "${wiringConfig.db_id}" is unreachable: ${cause.message}`,
            remediation_action: `Verify DB connector "${wiringConfig.connector.connection_ref ?? wiringConfig.db_id}" and retry surface().`,
          },
        ],
        diagnostics: [
          {
            level: 'error',
            code: ERROR_CODES.DB_UNREACHABLE,
            message: `Failed to list bindings from "${wiringConfig.db_id}": ${cause.message}`,
            subject: wiringConfig.db_id,
          },
        ],
      };
      return degraded;
    }

    let hadNonReady = false;
    let hadDegradedBinding = false;

    for (const binding of bindings) {
      let item;
      try {
        item = bindingToCatalogItem(binding, wiringConfig);
        const validation = validateCatalogItem(item);
        if (!validation.valid) {
          hadDegradedBinding = true;
          diagnostics.push({
            level: 'error',
            code: ERROR_CODES.SCHEMA_INVALID,
            message: `DB binding "${binding.item_id ?? binding.db_address}" failed catalog-item validation: ${validation.errors.join('; ')}`,
            subject: String(binding.item_id ?? binding.db_address),
          });
          continue;
        }
      } catch (err) {
        hadDegradedBinding = true;
        diagnostics.push({
          level: 'error',
          code: ERROR_CODES.SCHEMA_INVALID,
          message: `Failed to map DB binding "${binding.item_id ?? binding.db_address}": ${err.message}`,
          subject: String(binding.item_id ?? binding.db_address),
        });
        continue;
      }

      if (kindFilter && !kindFilter.has(item.kind)) continue;
      if (sourceFilter && !sourceFilter.has(item.source_ref.source_id)) continue;

      const wlEntry = whitelistById.get(item.source_ref.source_id);
      if (wlEntry) {
        if (!wlEntry.pinned_commit) {
          userActionFlags.push({
            flag_code: 'source_unpinned',
            severity: 'info',
            item_id: item.item_id,
            source_git_url: wlEntry.git_url,
            db_address: item.db_binding.db_address,
            message: `Source "${wlEntry.source_id}" has no pinned_commit in whitelist.`,
            remediation_action: `Pin resolved commit SHA ${item.source_ref.commit_sha} in whitelist for reproducible drift checks.`,
          });
        } else if (
          item.db_binding.bound_commit_sha &&
          item.db_binding.bound_commit_sha !== wlEntry.pinned_commit
        ) {
          hadNonReady = true;
          userActionFlags.push({
            flag_code: 'drift_detected',
            severity: 'warning',
            item_id: item.item_id,
            source_git_url: wlEntry.git_url,
            db_address: item.db_binding.db_address,
            message: `DB bound commit ${item.db_binding.bound_commit_sha} differs from whitelist pinned commit ${wlEntry.pinned_commit}.`,
            remediation_action: `Re-run onboarding for ${wlEntry.git_url} at ${wlEntry.pinned_commit} or update whitelist pin.`,
          });
          diagnostics.push({
            level: 'warn',
            code: ERROR_CODES.DRIFT_DETECTED,
            message: `Commit drift detected for ${item.item_id}.`,
            subject: item.item_id,
          });
        }
      }

      let probeResult;
      if (wiringConfig.capabilities.supports_probe) {
        probeResult = await adapter.probe(item, binding);
      } else {
        probeResult = {
          probe_id: item.readiness_probe.probe_id,
          ok: binding.binding_state === 'bound',
          readiness_status: binding.binding_state === 'bound' ? 'ready' : 'unknown',
          message: 'Active DB does not advertise probe support.',
        };
      }

      if (!probeResult.ok || probeResult.readiness_status !== 'ready') {
        hadNonReady = true;
        userActionFlags.push(defaultFlagForProbe(item, probeResult));
        diagnostics.push({
          level: 'warn',
          code: ERROR_CODES.READINESS_FAILED,
          message: `${item.item_id} failed readiness check (${probeResult.readiness_status}): ${probeResult.message}`,
          subject: item.item_id,
        });
      }

      surfacedItems.push({
        item,
        readiness_status: probeResult.readiness_status,
        last_checked_at: now,
        probe_summary: {
          probe_id: probeResult.probe_id,
          ok: probeResult.ok,
          message: probeResult.message,
          ...(probeResult.observed_version ? { observed_version: probeResult.observed_version } : {}),
          ...(probeResult.sop_id ? { sop_id: probeResult.sop_id } : {}),
          ...(probeResult.duration_ms !== undefined ? { duration_ms: probeResult.duration_ms } : {}),
        },
      });
    }

    // Transitive required catalog_item dependency checks (cycle-safe; read-only).
    const allItemsById = new Map(surfacedItems.map((entry) => [entry.item.item_id, entry]));
    const readinessById = new Map(surfacedItems.map((entry) => [entry.item.item_id, entry.readiness_status]));
    const dependencyIssuesByItem = new Map();

    for (const entry of surfacedItems) {
      const rootId = entry.item.item_id;
      const visited = new Set([rootId]);
      const queue = [];
      for (const dep of entry.item.dependencies ?? []) {
        if (dep.dep_kind === 'catalog_item' && !dep.optional) {
          queue.push({ depId: dep.coordinate, chain: [rootId, dep.coordinate] });
        }
      }
      const issues = [];
      while (queue.length > 0) {
        const { depId, chain } = queue.shift();
        if (visited.has(depId)) continue;
        visited.add(depId);
        const depEntry = allItemsById.get(depId);
        if (!depEntry) {
          issues.push({ depId, status: 'missing', chain });
          continue;
        }
        const depStatus = readinessById.get(depId);
        if (depStatus !== 'ready') {
          issues.push({ depId, status: depStatus, chain });
        }
        for (const nextDep of depEntry.item.dependencies ?? []) {
          if (nextDep.dep_kind === 'catalog_item' && !nextDep.optional && !visited.has(nextDep.coordinate)) {
            queue.push({ depId: nextDep.coordinate, chain: [...chain, nextDep.coordinate] });
          }
        }
      }
      if (issues.length > 0) {
        dependencyIssuesByItem.set(rootId, issues);
        hadNonReady = true;
        for (const issue of issues) {
          userActionFlags.push({
            flag_code: 'dependency_missing',
            severity: 'blocking',
            item_id: rootId,
            source_git_url: entry.item.source_ref.git_url,
            db_address: entry.item.db_binding.db_address,
            message: `Required dependency "${issue.depId}" is ${issue.status} (chain: ${issue.chain.join(' -> ')}).`,
            remediation_action: `Onboard or repair required dependency "${issue.depId}" before using "${rootId}".`,
          });
          diagnostics.push({
            level: 'warn',
            code: ERROR_CODES.READINESS_FAILED,
            message: `${rootId} has unsatisfied required dependency "${issue.depId}" (${issue.status}).`,
            subject: rootId,
          });
        }
      }
    }

    const finalItems = includeNonReady
      ? surfacedItems
      : surfacedItems.filter(
          (entry) => entry.readiness_status === 'ready' && !dependencyIssuesByItem.has(entry.item.item_id),
        );

    const completeness = hadDegradedBinding ? 'degraded' : hadNonReady ? 'partial' : 'complete';
    const result = {
      schema_version: '2.0.0',
      catalog_id: catalogId,
      db_id: wiringConfig.db_id,
      generated_at: now,
      completeness,
      items: finalItems,
      user_action_flags: userActionFlags,
      diagnostics,
    };

    const surfaceValidation = validateCatalogSurface(result);
    if (!surfaceValidation.valid) {
      throw new CatalogError(
        ERROR_CODES.SCHEMA_INVALID,
        `Internal error: generated CatalogSurface failed schema validation: ${surfaceValidation.errors.join('; ')}`,
        { details: { errors: surfaceValidation.errors } },
      );
    }
    return result;
  }

  return {
    describeDb,
    getWhitelist,
    onboardSource,
    surface,
  };
}
