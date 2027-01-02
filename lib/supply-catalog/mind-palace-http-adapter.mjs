/**
 * Curated Market v2 — `http_api` DbWiringAdapter for The Mind Palace.
 *
 * Implements the frozen contract in `the-mind-palace/docs/SERVER-API-CONTRACT.md` §6–§7:
 *   - Role ↔ Kind mapping:
 *       skill   ↔ skill   (packages/skills/)
 *       mcp     ↔ mcp     (packages/mcps/)
 *       runtime ↔ tool    (packages/tools/)
 *       proxy   ↔ mcp     (packages/mcps/, metadata.cm_kind="proxy" preserves round-trip)
 *       rule    → skipped (no CM v2 catalog-item kind)
 *   - Strictly read-only `listBindings()`, `resolveContentUri()`, and `probe()` using reader token
 *   - Onboarding-only `install()` places package under <dataRoot>/packages/{mcps,skills,rules,tools}/
 *     and posts ingestion packet to `POST /v1/ingest` using cm_admin token (server stamps producer & timestamps)
 *   - Red Mind Palace index state (`conditionally_installed`) maps to `binding_state: "error"` and
 *     `readiness_status: "error"` (never flipped to ready/bound)
 *   - Merges `metadata.cm_external_dependencies` with outgoing dependency relations from Mind Palace
 *
 * Never stores raw bearer tokens or secrets inside wiringConfig or derived items.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { CatalogError, ERROR_CODES } from './errors.mjs';
import { isAllowedGitUrl } from './git-source.mjs';
import { runReadinessProbe } from './probes.mjs';

const DEPENDENCY_RELATION_TYPES = new Set(['depends_on', 'requires_item', 'catalog_dep']);

export function kindToMindPalaceRole(kind) {
  switch (kind) {
    case 'skill':
      return { role: 'skill', path_class: 'skills' };
    case 'mcp':
      return { role: 'mcp', path_class: 'mcps' };
    case 'runtime':
      return { role: 'tool', path_class: 'tools' };
    case 'proxy':
      return { role: 'mcp', path_class: 'mcps' };
    default:
      throw new Error(`Unsupported Curated Market item kind "${kind}".`);
  }
}

export function mindPalaceRoleToKind(role, metadata = {}) {
  if (metadata && typeof metadata.cm_kind === 'string') {
    if (['skill', 'mcp', 'runtime', 'proxy'].includes(metadata.cm_kind)) {
      return metadata.cm_kind;
    }
  }
  switch (role) {
    case 'skill':
      return 'skill';
    case 'mcp':
      return 'mcp';
    case 'tool':
      return 'runtime';
    case 'rule':
      return null;
    default:
      return null;
  }
}

function defaultSpecForKind(kind, item, metadata) {
  if (metadata?.cm_spec && typeof metadata.cm_spec === 'object') return metadata.cm_spec;
  if (item?.manifest?.cm_spec && typeof item.manifest.cm_spec === 'object') return item.manifest.cm_spec;
  switch (kind) {
    case 'skill':
      return { entry_file: item?.manifest?.entry_file ?? 'SKILL.md', self_contained: true };
    case 'mcp':
      return { transport: 'stdio', auth_requirement: { scheme: 'none', required: false } };
    case 'runtime':
      return {
        commands: [item?.name ?? item?.item_id],
        discovery_method: 'path',
        version_requirement: '*',
      };
    case 'proxy':
      return { upstream_protocol: 'https', auth_requirement: { scheme: 'none', required: false } };
    default:
      return undefined;
  }
}

function hashDirectory(dirPath) {
  const hash = crypto.createHash('sha256');
  const walk = (current) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === '.git') continue;
      const full = path.join(current, entry.name);
      const rel = path.relative(dirPath, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        hash.update(`dir:${rel}\n`);
        walk(full);
      } else if (entry.isFile()) {
        hash.update(`file:${rel}\n`);
        hash.update(fs.readFileSync(full));
      }
    }
  };
  walk(dirPath);
  return `sha256:${hash.digest('hex')}`;
}

function copyTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

function sanitizePackageDirName(itemId) {
  return String(itemId).replace(/[^a-zA-Z0-9._-]+/g, '__');
}

function mergeDependencies(externalDeps, outgoingRelations) {
  const result = [];
  const seen = new Set();
  const push = (dep) => {
    if (!dep || typeof dep.dep_kind !== 'string' || typeof dep.coordinate !== 'string') return;
    const key = `${dep.dep_kind}\0${dep.coordinate}`;
    if (seen.has(key)) return;
    seen.add(key);
    result.push({
      dep_kind: dep.dep_kind,
      coordinate: dep.coordinate,
      optional: Boolean(dep.optional),
      ...(dep.version_constraint ? { version_constraint: dep.version_constraint } : {}),
      ...(dep.purpose ? { purpose: dep.purpose } : {}),
    });
  };
  for (const dep of Array.isArray(externalDeps) ? externalDeps : []) {
    push(dep);
  }
  for (const rel of Array.isArray(outgoingRelations) ? outgoingRelations : []) {
    if (DEPENDENCY_RELATION_TYPES.has(rel.relation_type) && rel.to_kind === 'item') {
      push({
        dep_kind: 'catalog_item',
        coordinate: rel.to_id,
        optional: rel.evidence_level === 'illustrative',
        purpose: rel.condition_text ?? `Relation ${rel.relation_type} (${rel.attribution})`,
      });
    }
  }
  return result;
}

/**
 * Generates a valid `db-wiring-config.json` document for The Mind Palace HTTP API
 * using the extended declarative `field_mapping` schema.
 */
export function createMindPalaceWiringConfig({
  dbId = 'mind-palace',
  supportsInstall = true,
  connectionRef = 'MIND_PALACE_BASE_URL',
  displayName = 'The Mind Palace (HTTP/JSON Passive WAL Store)',
} = {}) {
  return {
    schema_version: '2.0.0',
    db_id: dbId,
    display_name: displayName,
    is_reference_example: false,
    connector: {
      kind: 'http_api',
      adapter_module: './lib/supply-catalog/mind-palace-http-adapter.mjs',
      connection_ref: connectionRef,
      options: {
        reader_token_env: 'MIND_PALACE_READER_TOKEN',
        admin_token_env: 'MIND_PALACE_ADMIN_TOKEN',
      },
    },
    addressing: {
      db_address_template: 'packages/{path_class}/{safe_item_id}',
      content_uri_template: `mind-palace://${dbId}/items/{encoded_item_id}`,
    },
    capabilities: {
      supports_install: Boolean(supportsInstall),
      supports_probe: true,
      supports_content_uri: true,
      supports_watch: false,
    },
    field_mapping: {
      item_id: '$.item_id',
      kind: '$.cm_kind',
      name: '$.name',
      description: '$.description',
      source_id: '$.cm_source_ref.source_id',
      availability_scope: '$.cm_availability_scope',
      source_git_url: '$.cm_source_ref.git_url',
      source_commit_sha: '$.cm_source_ref.commit_sha',
      source_subpath: '$.cm_source_ref.subpath',
      source_git_tree_sha: '$.cm_source_ref.git_tree_sha',
      source_license_spdx: '$.cm_source_ref.license_spdx',
      spec: '$.cm_spec',
      db_address: '$.declared_path',
      content_uri: '$.cm_content_uri',
      binding_state: '$.cm_binding_state',
      content_digest: '$.cm_content_digest',
      bound_at: '$.cm_bound_at',
      dependencies: '$.cm_dependencies',
      readiness_probe: '$.cm_readiness_probe',
      routing_hints: '$.cm_routing_hints',
    },
    verification_sops: [
      {
        sop_id: 'mind-palace-index-check',
        applies_to_kinds: ['skill', 'mcp', 'runtime', 'proxy', 'model'],
        description: 'Verify Mind Palace index_status is green and run read-only item readiness probe.',
        tool_or_method: 'GET /v1/items + side-effect-free probe',
        read_only: true,
        remediation_hint: 'Inspect last_index_reason on red items or re-run explicit .git onboarding.',
      },
    ],
  };
}

/**
 * Creates an `http_api` DbWiringAdapter wired to a live Mind Palace HTTP/JSON server.
 */
export function createMindPalaceHttpAdapter({
  baseUrl,
  dataRoot = null,
  readerToken = null,
  adminToken = null,
  wiringConfig = createMindPalaceWiringConfig({ supportsInstall: Boolean(adminToken && dataRoot) }),
  fetchImpl = globalThis.fetch,
  env = process.env,
  probeExecutor = null,
  mcpInitHandler = null,
  execFile = undefined,
  clock = () => new Date().toISOString(),
} = {}) {
  if (!baseUrl || typeof baseUrl !== 'string') {
    throw new Error('createMindPalaceHttpAdapter requires baseUrl.');
  }
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const effectiveReaderToken =
    readerToken ?? env[wiringConfig.connector?.options?.reader_token_env ?? 'MIND_PALACE_READER_TOKEN'] ?? null;
  const effectiveAdminToken =
    adminToken ?? env[wiringConfig.connector?.options?.admin_token_env ?? 'MIND_PALACE_ADMIN_TOKEN'] ?? null;

  async function apiFetch(method, urlPath, { token, body } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await fetchImpl(`${normalizedBase}${urlPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (cause) {
      throw new CatalogError(
        ERROR_CODES.DB_UNREACHABLE,
        `Mind Palace server unreachable at "${normalizedBase}${urlPath}": ${cause.message}`,
        { cause, subject: wiringConfig.db_id },
      );
    }
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (res.status === 503) {
      throw new CatalogError(
        ERROR_CODES.DB_UNREACHABLE,
        `Mind Palace writer busy (HTTP 503): ${json?.error?.message ?? 'WRITE_BUSY'}`,
        { subject: wiringConfig.db_id, details: json?.error },
      );
    }
    return { status: res.status, ok: res.ok, json };
  }

  function contentUriFor(itemId) {
    return `mind-palace://${wiringConfig.db_id}/items/${encodeURIComponent(itemId)}`;
  }

  async function toBinding(item, allRelations) {
    const kind = mindPalaceRoleToKind(item.role, item.metadata);
    if (!kind) return null;

    let version = null;
    if (item.current_version_id) {
      const vRes = await apiFetch('GET', `/v1/versions/${encodeURIComponent(item.current_version_id)}`, {
        token: effectiveReaderToken ?? effectiveAdminToken,
      });
      if (vRes.ok) version = vRes.json?.version ?? null;
    }

    const gitUrl = version?.source_uri ?? item.provenance?.source_uri ?? null;
    if (!gitUrl || !isAllowedGitUrl(gitUrl)) {
      // Mind Palace allows non-Git provenance; skip non-Git entries when projecting into CM v2 .git catalog.
      return null;
    }

    const commitSha = version?.revision ?? item.provenance?.revision ?? null;
    const bindingState =
      item.index_status === 'green' && item.install_state === 'indexed'
        ? 'bound'
        : 'error';
    const contentUri = contentUriFor(item.item_id);
    const contentDigest = version?.content_digest ?? item.provenance?.content_digest;
    const boundAt = version?.created_at ?? item.updated_at;
    const sourceId = item.provenance?.source_id ?? String(item.item_id).split('/')[0];
    const outgoing = allRelations.filter((r) => r.from_kind === 'item' && r.from_id === item.item_id);
    const dependencies = mergeDependencies(item.metadata?.cm_external_dependencies, outgoing);
    const spec = defaultSpecForKind(kind, item, item.metadata);
    const readinessProbe = item.metadata?.cm_readiness_probe ?? {
      probe_id: `mp-integrity-${sanitizePackageDirName(item.item_id)}`,
      method: 'db_integrity',
      target: item.item_id,
      sop_ref: 'mind-palace-index-check',
      side_effect_free: true,
    };

    const sourceRef = {
      source_id: sourceId,
      git_url: gitUrl,
      commit_sha: commitSha,
      subpath: item.provenance?.subpath ?? '.',
      ...(item.provenance?.git_tree_sha ? { git_tree_sha: item.provenance.git_tree_sha } : {}),
      ...(item.provenance?.license_spdx ? { license_spdx: item.provenance.license_spdx } : {}),
    };

    const rawRecord = {
      ...item,
      cm_kind: kind,
      cm_availability_scope: item.metadata?.cm_availability_scope ?? 'any',
      cm_source_ref: sourceRef,
      cm_spec: spec,
      cm_content_uri: contentUri,
      cm_binding_state: bindingState,
      ...(contentDigest ? { cm_content_digest: contentDigest } : {}),
      cm_bound_at: boundAt,
      cm_dependencies: dependencies,
      cm_readiness_probe: readinessProbe,
      ...(item.metadata?.cm_routing_hints ? { cm_routing_hints: item.metadata.cm_routing_hints } : {}),
    };

    return {
      db_id: wiringConfig.db_id,
      item_id: item.item_id,
      kind,
      name: item.name,
      description: item.description ?? item.name,
      availability_scope: rawRecord.cm_availability_scope,
      source_ref: sourceRef,
      spec,
      dependencies,
      readiness_probe: readinessProbe,
      ...(rawRecord.cm_routing_hints ? { routing_hints: rawRecord.cm_routing_hints } : {}),
      db_address: item.declared_path,
      content_uri: contentUri,
      ...(commitSha ? { bound_commit_sha: commitSha } : {}),
      binding_state: bindingState,
      ...(contentDigest ? { content_digest: contentDigest } : {}),
      bound_at: boundAt,
      raw_record: rawRecord,
    };
  }

  function describe() {
    return wiringConfig;
  }

  async function listBindings(filter = {}) {
    const token = effectiveReaderToken ?? effectiveAdminToken;
    const qs = new URLSearchParams();
    if (filter.item_id) qs.set('item_id', filter.item_id);
    const itemsRes = await apiFetch('GET', `/v1/items${qs.size ? `?${qs}` : ''}`, { token });
    if (!itemsRes.ok) {
      throw new CatalogError(
        ERROR_CODES.DB_UNREACHABLE,
        `Failed to list items from Mind Palace (HTTP ${itemsRes.status}): ${itemsRes.json?.error?.message ?? 'unknown error'}`,
        { subject: wiringConfig.db_id },
      );
    }

    const relRes = await apiFetch('GET', '/v1/relations', { token });
    const allRelations = relRes.ok ? (relRes.json?.relations ?? []) : [];

    const bindings = [];
    for (const item of itemsRes.json?.items ?? []) {
      const binding = await toBinding(item, allRelations);
      if (!binding) continue;
      if (filter.kind && binding.kind !== filter.kind) continue;
      if (filter.source_id && binding.source_ref?.source_id !== filter.source_id) continue;
      bindings.push(binding);
    }
    return bindings;
  }

  async function resolveContentUri(dbAddress) {
    const token = effectiveReaderToken ?? effectiveAdminToken;
    const res = await apiFetch('GET', '/v1/items', { token });
    if (!res.ok) return null;
    const match = (res.json?.items ?? []).find((item) => item.declared_path === dbAddress);
    return match ? contentUriFor(match.item_id) : null;
  }

  async function probe(item, binding) {
    const probeId = item.readiness_probe?.probe_id ?? `mp-probe-${item.item_id}`;

    // Preserve Mind Palace RED / conditionally_installed invariant — never flip red -> green.
    if (binding.raw_record?.index_status === 'red' || binding.binding_state === 'error') {
      return {
        probe_id: probeId,
        ok: false,
        readiness_status: 'error',
        flag_code: 'probe_failed',
        message:
          binding.raw_record?.last_index_reason ??
          `Mind Palace index_status is red (${binding.raw_record?.install_state ?? 'conditionally_installed'}).`,
        sop_id: item.readiness_probe?.sop_ref ?? 'mind-palace-index-check',
        duration_ms: 0,
      };
    }

    if (typeof probeExecutor === 'function') {
      return probeExecutor(item, binding);
    }

    // Check required logical auth env ref existence only (never read or emit secret value).
    const authReq = item.spec?.auth_requirement;
    if (authReq?.required && authReq.scheme === 'api_key_env' && authReq.credential_ref_name) {
      if (!env[authReq.credential_ref_name]) {
        return {
          probe_id: probeId,
          ok: false,
          readiness_status: 'needs_auth',
          flag_code: 'needs_auth',
          message: `Required credential env reference "${authReq.credential_ref_name}" is not set.`,
          sop_id: item.readiness_probe?.sop_ref ?? 'mind-palace-index-check',
          remediation_action: `Set logical credential reference "${authReq.credential_ref_name}" and re-check readiness.`,
          duration_ms: 0,
        };
      }
    }

    return runReadinessProbe(item, binding, {
      dataRoot,
      fetchImpl,
      mcpInitHandler,
      ...(execFile ? { execFile } : {}),
    });
  }

  async function install(request) {
    if (!effectiveAdminToken) {
      throw new CatalogError(
        ERROR_CODES.READ_ONLY_VIOLATION,
        'Mind Palace install() requires a cm_admin bearer token.',
        { subject: request.item?.item_id },
      );
    }
    if (!dataRoot) {
      throw new CatalogError(
        ERROR_CODES.READ_ONLY_VIOLATION,
        'Mind Palace install() requires dataRoot so the owning node can place packages under packages/{mcps,skills,rules,tools}/.',
        { subject: request.item?.item_id },
      );
    }

    const { item, source_snapshot_path_or_ref: snapshotRoot } = request;
    const { role, path_class: pathClass } = kindToMindPalaceRole(item.kind);
    const declaredPath = `packages/${pathClass}/${sanitizePackageDirName(item.item_id)}`;
    const rootResolved = path.resolve(dataRoot);
    const dstDir = path.resolve(rootResolved, declaredPath);
    if (!dstDir.startsWith(`${rootResolved}${path.sep}`)) {
      throw new Error(`Refusing unsafe install path "${declaredPath}".`);
    }

    const srcSub =
      item.source_ref.subpath === '.' ? snapshotRoot : path.join(snapshotRoot, item.source_ref.subpath);
    if (!fs.existsSync(srcSub)) {
      throw new CatalogError(
        ERROR_CODES.SOURCE_UNREACHABLE,
        `Snapshot subpath "${item.source_ref.subpath}" does not exist in fetched tree.`,
        { subject: item.item_id },
      );
    }

    // Owning node places package into Mind Palace's prescribed directory before POST /v1/ingest.
    if (!fs.existsSync(dstDir)) {
      const stat = fs.statSync(srcSub);
      if (stat.isDirectory()) {
        copyTree(srcSub, dstDir);
      } else {
        fs.mkdirSync(dstDir, { recursive: true });
        fs.copyFileSync(srcSub, path.join(dstDir, path.basename(srcSub)));
      }
    }

    const contentDigest = hashDirectory(dstDir);
    const packet = {
      item_id: item.item_id,
      name: item.name,
      description: item.description,
      role,
      path_class: pathClass,
      declared_path: declaredPath,
      provenance: {
        source_kind: 'git',
        source_id: item.source_ref.source_id,
        source_uri: item.source_ref.git_url,
        revision: item.source_ref.commit_sha,
        subpath: item.source_ref.subpath,
        content_digest: contentDigest,
        ...(item.source_ref.git_tree_sha ? { git_tree_sha: item.source_ref.git_tree_sha } : {}),
        ...(item.source_ref.license_spdx ? { license_spdx: item.source_ref.license_spdx } : {}),
      },
      manifest: { cm_spec: item.spec },
      metadata: {
        cm_kind: item.kind,
        cm_availability_scope: item.availability_scope ?? 'any',
        cm_spec: item.spec,
        cm_readiness_probe: item.readiness_probe,
        cm_external_dependencies: item.dependencies,
        ...(item.routing_hints ? { cm_routing_hints: item.routing_hints } : {}),
      },
    };

    const ingestRes = await apiFetch('POST', '/v1/ingest', {
      token: effectiveAdminToken,
      body: packet,
    });
    if (!ingestRes.ok) {
      throw new CatalogError(
        ERROR_CODES.READINESS_FAILED,
        `Mind Palace rejected ingestion packet (HTTP ${ingestRes.status}): ${ingestRes.json?.error?.message ?? ingestRes.json?.index_result?.reason ?? 'unknown'}`,
        { subject: item.item_id, details: ingestRes.json },
      );
    }

    const persistedItem = ingestRes.json.item;
    const bindingState =
      ingestRes.json.outcome === 'green' && persistedItem.install_state === 'indexed'
        ? 'bound'
        : 'error';
    return {
      db_id: wiringConfig.db_id,
      item_id: persistedItem.item_id,
      db_address: persistedItem.declared_path,
      content_uri: contentUriFor(persistedItem.item_id),
      bound_commit_sha: item.source_ref.commit_sha,
      binding_state: bindingState,
      content_digest: contentDigest,
      bound_at: ingestRes.json.version?.created_at ?? persistedItem.updated_at ?? clock(),
      raw_record: {
        ...persistedItem,
        cm_kind: item.kind,
      },
    };
  }

  return {
    describe,
    listBindings,
    resolveContentUri,
    probe,
    install,
  };
}
