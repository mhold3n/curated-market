/**
 * Reference DbWiringAdapter Example (NOT part of the curated-market DB deliverable).
 *
 * Demonstrates how any external database wires into `createSupplyCatalog()` using:
 *   - Declarative `db-wiring-config.json` (field_mapping + verification_sops)
 *   - Strictly read-only `listBindings()`, `resolveContentUri()`, and `probe()`
 *   - Idempotent onboarding-only `install()`
 *   - Optional operator `remove()`
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { CatalogError, ERROR_CODES } from '../../lib/supply-catalog/errors.mjs';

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

export function createReferenceFsManifestAdapter({
  dbRoot,
  wiringConfig,
  clock = () => new Date().toISOString(),
  env = process.env,
  probeExecutor = null,
} = {}) {
  if (!dbRoot) {
    throw new Error('createReferenceFsManifestAdapter requires dbRoot.');
  }
  if (!wiringConfig) {
    throw new Error('createReferenceFsManifestAdapter requires wiringConfig.');
  }

  const manifestFile = wiringConfig.connector?.options?.manifest_file ?? 'items-index.json';
  const packagesDirName = wiringConfig.connector?.options?.packages_dir ?? 'packages';
  const manifestPath = path.join(dbRoot, manifestFile);
  const packagesRoot = path.join(dbRoot, packagesDirName);

  function readIndex() {
    if (!fs.existsSync(dbRoot)) {
      throw new CatalogError(
        ERROR_CODES.DB_UNREACHABLE,
        `Reference DB root "${dbRoot}" does not exist.`,
        { subject: wiringConfig.db_id },
      );
    }
    if (!fs.existsSync(manifestPath)) {
      return { schema_version: '2.0.0', db_id: wiringConfig.db_id, records: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (!Array.isArray(parsed.records)) parsed.records = [];
      return parsed;
    } catch (cause) {
      throw new CatalogError(
        ERROR_CODES.DB_UNREACHABLE,
        `Failed to parse reference DB index "${manifestPath}": ${cause.message}`,
        { cause, subject: wiringConfig.db_id },
      );
    }
  }

  function writeIndex(index) {
    fs.mkdirSync(dbRoot, { recursive: true });
    const tmp = `${manifestPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, manifestPath);
  }

  function addressToDiskPath(dbAddress) {
    const resolved = path.resolve(dbRoot, dbAddress);
    const rootResolved = path.resolve(dbRoot);
    if (resolved !== rootResolved && !resolved.startsWith(`${rootResolved}${path.sep}`)) {
      throw new Error(`Refusing path traversal db_address "${dbAddress}".`);
    }
    return resolved;
  }

  function computeDbAddress(item) {
    const subpath = item.source_ref.subpath === '.' ? 'root' : item.source_ref.subpath.replace(/\/+$/, '');
    return `${packagesDirName}/${item.source_ref.source_id}/${item.source_ref.commit_sha}/${item.kind}/${subpath}`;
  }

  function describe() {
    return wiringConfig;
  }

  function recordToBinding(rec) {
    return {
      db_id: wiringConfig.db_id,
      item_id: rec.id,
      db_address: rec.storage.address,
      content_uri: rec.storage.uri,
      bound_commit_sha: rec.provenance.commit_sha,
      binding_state: rec.storage.state ?? 'bound',
      content_digest: rec.storage.sha256,
      bound_at: rec.storage.bound_at,
      availability_scope: rec.availability_scope ?? 'any',
      source_ref: {
        source_id: rec.provenance.source_id,
        git_url: rec.provenance.git_url,
        commit_sha: rec.provenance.commit_sha,
        subpath: rec.provenance.subpath,
        ...(rec.provenance.git_tree_sha ? { git_tree_sha: rec.provenance.git_tree_sha } : {}),
        ...(rec.provenance.license_spdx ? { license_spdx: rec.provenance.license_spdx } : {}),
      },
      spec: rec.spec,
      raw_record: rec,
    };
  }

  async function listBindings(filter = {}) {
    const index = readIndex();
    let records = index.records;
    if (filter.item_id) records = records.filter((r) => r.id === filter.item_id);
    if (filter.kind) records = records.filter((r) => r.kind === filter.kind);
    if (filter.source_id) records = records.filter((r) => r.provenance?.source_id === filter.source_id);
    return records.map(recordToBinding);
  }

  async function resolveContentUri(dbAddress) {
    const diskPath = addressToDiskPath(dbAddress);
    if (!fs.existsSync(diskPath)) return null;
    return `db://${wiringConfig.db_id}/${dbAddress}`;
  }

  async function probe(item, binding) {
    const start = Date.now();
    const probeId = item.readiness_probe?.probe_id ?? `probe-${item.item_id}`;

    if (typeof probeExecutor === 'function') {
      return probeExecutor(item, binding);
    }

    const diskPath = addressToDiskPath(binding.db_address);
    if (!fs.existsSync(diskPath) || binding.binding_state === 'missing') {
      return {
        probe_id: probeId,
        ok: false,
        readiness_status: 'missing',
        flag_code: 'needs_install',
        message: `DB artifact not found at "${binding.db_address}".`,
        sop_id: item.readiness_probe?.sop_ref ?? 'verify-fs-skill-integrity',
        duration_ms: Date.now() - start,
      };
    }

    // Check required auth env reference names (existence only; never read/emit secret values).
    const authReq = item.spec?.auth_requirement;
    if (authReq?.required && authReq.scheme === 'api_key_env' && authReq.credential_ref_name) {
      if (!env[authReq.credential_ref_name]) {
        return {
          probe_id: probeId,
          ok: false,
          readiness_status: 'needs_auth',
          flag_code: 'needs_auth',
          message: `Required credential env reference "${authReq.credential_ref_name}" is not set.`,
          sop_id: item.readiness_probe?.sop_ref ?? 'verify-mcp-handshake',
          remediation_action: `Set logical credential reference "${authReq.credential_ref_name}" in runtime environment and re-check.`,
          duration_ms: Date.now() - start,
        };
      }
    }

    if (item.kind === 'skill') {
      const entryPath = path.join(diskPath, item.spec?.entry_file ?? 'SKILL.md');
      if (!fs.existsSync(entryPath)) {
        return {
          probe_id: probeId,
          ok: false,
          readiness_status: 'degraded',
          flag_code: 'probe_failed',
          message: `Skill entry file "${item.spec?.entry_file ?? 'SKILL.md'}" missing at "${binding.db_address}".`,
          sop_id: 'verify-fs-skill-integrity',
          duration_ms: Date.now() - start,
        };
      }
      return {
        probe_id: probeId,
        ok: true,
        readiness_status: 'ready',
        message: `DB binding verified and ${item.spec?.entry_file ?? 'SKILL.md'} readable.`,
        sop_id: 'verify-fs-skill-integrity',
        duration_ms: Date.now() - start,
      };
    }

    return {
      probe_id: probeId,
      ok: true,
      readiness_status: 'ready',
      message: `DB binding verified at "${binding.db_address}".`,
      sop_id: item.readiness_probe?.sop_ref ?? (item.kind === 'runtime' ? 'verify-runtime-semver' : 'verify-mcp-handshake'),
      duration_ms: Date.now() - start,
    };
  }

  async function install(request) {
    const { item, source_snapshot_path_or_ref: snapshotRoot } = request;
    const dbAddress = computeDbAddress(item);
    const dstDir = addressToDiskPath(dbAddress);
    const srcSub =
      item.source_ref.subpath === '.' ? snapshotRoot : path.join(snapshotRoot, item.source_ref.subpath);

    if (!fs.existsSync(srcSub)) {
      throw new CatalogError(
        ERROR_CODES.SOURCE_UNREACHABLE,
        `Snapshot subpath "${item.source_ref.subpath}" does not exist in fetched tree.`,
        { subject: item.item_id },
      );
    }

    fs.mkdirSync(packagesRoot, { recursive: true });
    // Idempotent for identical (item_id, commit_sha): skip copy if already materialized.
    if (!fs.existsSync(dstDir)) {
      const stat = fs.statSync(srcSub);
      if (stat.isDirectory()) {
        copyTree(srcSub, dstDir);
      } else {
        fs.mkdirSync(dstDir, { recursive: true });
        fs.copyFileSync(srcSub, path.join(dstDir, path.basename(srcSub)));
      }
    }

    const digest = hashDirectory(dstDir);
    const contentUri = `db://${wiringConfig.db_id}/${dbAddress}`;
    const boundAt = clock();

    const record = {
      id: item.item_id,
      kind: item.kind,
      name: item.name,
      description: item.description,
      availability_scope: item.availability_scope ?? 'any',
      provenance: {
        source_id: item.source_ref.source_id,
        git_url: item.source_ref.git_url,
        commit_sha: item.source_ref.commit_sha,
        subpath: item.source_ref.subpath,
        ...(item.source_ref.git_tree_sha ? { git_tree_sha: item.source_ref.git_tree_sha } : {}),
        ...(item.source_ref.license_spdx ? { license_spdx: item.source_ref.license_spdx } : {}),
      },
      spec: item.spec,
      dependencies: item.dependencies,
      probe: item.readiness_probe,
      ...(item.routing_hints ? { hints: item.routing_hints } : {}),
      storage: {
        address: dbAddress,
        uri: contentUri,
        sha256: digest,
        state: 'bound',
        bound_at: boundAt,
      },
    };

    const index = fs.existsSync(manifestPath)
      ? readIndex()
      : { schema_version: '2.0.0', db_id: wiringConfig.db_id, records: [] };
    const existingIdx = index.records.findIndex(
      (r) => r.id === item.item_id && r.provenance?.commit_sha === item.source_ref.commit_sha,
    );
    if (existingIdx >= 0) {
      return recordToBinding(index.records[existingIdx]);
    }
    const replaceIdx = index.records.findIndex((r) => r.id === item.item_id);
    if (replaceIdx >= 0) {
      index.records[replaceIdx] = record;
    } else {
      index.records.push(record);
    }
    writeIndex(index);
    return recordToBinding(record);
  }

  async function remove(dbAddress) {
    const diskPath = addressToDiskPath(dbAddress);
    if (fs.existsSync(diskPath)) {
      fs.rmSync(diskPath, { recursive: true, force: true });
    }
    if (fs.existsSync(manifestPath)) {
      const index = readIndex();
      index.records = index.records.filter((r) => r.storage?.address !== dbAddress);
      writeIndex(index);
    }
  }

  return {
    describe,
    listBindings,
    resolveContentUri,
    probe,
    install,
    remove,
  };
}
