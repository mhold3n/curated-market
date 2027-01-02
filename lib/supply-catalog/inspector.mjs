/**
 * Inspects a fetched `.git` source tree and derives specialized typed `catalog-item`
 * drafts (without `db_binding`) for skills, MCP servers, runtimes, and proxies.
 *
 * Security invariant: inline secret values in MCP/proxy manifests are NEVER copied
 * into derived catalog items; only auth scheme + logical reference names are emitted.
 */
import fs from 'node:fs';
import path from 'node:path';

import { CatalogError, ERROR_CODES } from './errors.mjs';

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist', 'build']);
const SECRET_VALUE_KEY_RE = /(api[_-]?key|token|secret|password|authorization|credential)/i;

function toSlug(raw) {
  const slug = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 128);
  return slug || 'item';
}

function toPosixRelative(rootDir, absPath) {
  const rel = path.relative(rootDir, absPath).split(path.sep).join('/');
  return rel === '' ? '.' : rel;
}

function matchesSubpathFilter(subpath, filters) {
  if (!Array.isArray(filters) || filters.length === 0) return true;
  const normalized = subpath === '.' ? '' : subpath.replace(/\/+$/, '');
  return filters.some((raw) => {
    const filter = raw.replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (filter === '' || filter === '.') return true;
    return normalized === filter || normalized.startsWith(`${filter}/`);
  });
}

function parseScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseSkillFrontmatter(contents) {
  const match = FRONTMATTER_RE.exec(contents);
  if (!match) return {};
  const lines = match[1].split(/\r?\n/);
  const result = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const kv = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1];
    const rest = parseScalar(kv[2]);
    if (rest === '>' || rest === '|' || rest === '>-' || rest === '|-') {
      const folded = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        i += 1;
        folded.push(lines[i].trim());
      }
      result[key] = folded.join(' ');
    } else if (key === 'name' || key === 'description' || key === 'license') {
      result[key] = rest;
    }
  }
  return result;
}

function walkFiles(dir, rootDir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, rootDir, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function firstBytes(file, count) {
  const opened = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(count);
    return bytes.subarray(0, fs.readSync(opened, bytes, 0, count, 0)).toString('utf8');
  } finally {
    fs.closeSync(opened);
  }
}

function detectLicenseSpdx(treeDir) {
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt']) {
    const full = path.join(treeDir, name);
    // A link may lead to a file without an end, and the repository is a stranger's.
    if (!fs.lstatSync(full, { throwIfNoEntry: false })?.isFile()) continue;
    const text = firstBytes(full, 2000);
    if (/MIT License/i.test(text)) return 'MIT';
    if (/Apache License/i.test(text) && /Version 2\.0/i.test(text)) return 'Apache-2.0';
    if (/BSD 3-Clause/i.test(text)) return 'BSD-3-Clause';
    if (/ISC License/i.test(text)) return 'ISC';
  }
  return undefined;
}

function buildSourceRef(sourceEntry, commitSha, subpath, gitTreeSha, licenseSpdx) {
  return {
    source_id: sourceEntry.source_id,
    git_url: sourceEntry.git_url,
    commit_sha: commitSha,
    subpath,
    ...(gitTreeSha ? { git_tree_sha: gitTreeSha } : {}),
    ...(licenseSpdx ? { license_spdx: licenseSpdx } : {}),
  };
}

function sanitizeMcpAuthFromEnv(envObj) {
  if (!envObj || typeof envObj !== 'object') {
    return {
      auth_requirement: { scheme: 'none', required: false },
      envDeps: [],
    };
  }
  const envKeys = Object.keys(envObj);
  const envDeps = [];
  let authRefName;
  for (const key of envKeys) {
    const value = envObj[key];
    // Reject obvious inline hardcoded secret values; only placeholder/ref syntax or empty strings allowed.
    const isPlaceholder =
      value === '' ||
      typeof value !== 'string' ||
      /^\$\{[A-Z0-9_]+\}$/.test(value) ||
      /^\$[A-Z0-9_]+$/.test(value);
    if (!isPlaceholder && SECRET_VALUE_KEY_RE.test(key)) {
      throw new CatalogError(
        ERROR_CODES.SECRET_DETECTED,
        `Refusing to index inline secret value for env key "${key}". Use a placeholder reference (e.g. "\${${key}}") instead.`,
        { subject: key },
      );
    }
    envDeps.push({
      dep_kind: 'env_var',
      coordinate: key,
      optional: false,
      purpose: 'Logical environment variable reference (value never stored in catalog).',
    });
    if (!authRefName && SECRET_VALUE_KEY_RE.test(key)) {
      authRefName = key;
    }
  }
  return {
    auth_requirement: authRefName
      ? { scheme: 'api_key_env', required: true, credential_ref_name: authRefName }
      : { scheme: 'none', required: false },
    envDeps,
  };
}

function deriveSkillItems(allFiles, treeDir, sourceEntry, commitSha, gitTreeSha, licenseSpdx) {
  const items = [];
  for (const file of allFiles) {
    if (path.basename(file) !== 'SKILL.md') continue;
    const skillDir = path.dirname(file);
    const subpath = toPosixRelative(treeDir, skillDir);
    if (!matchesSubpathFilter(subpath, sourceEntry.subpath_filters)) continue;

    const contents = fs.readFileSync(file, 'utf8');
    const fm = parseSkillFrontmatter(contents);
    const name = fm.name || path.basename(skillDir) || sourceEntry.source_id;
    const slug = toSlug(name);
    const description = fm.description || `Skill "${name}" sourced from ${sourceEntry.source_id}.`;

    const siblingFiles = allFiles
      .filter((f) => f !== file && f.startsWith(`${skillDir}${path.sep}`))
      .map((f) => path.relative(skillDir, f).split(path.sep).join('/'))
      .sort();

    items.push({
      schema_version: '2.0.0',
      item_id: `${sourceEntry.source_id}/skill/${slug}`,
      kind: 'skill',
      name,
      description,
      availability_scope: 'any',
      source_ref: buildSourceRef(sourceEntry, commitSha, subpath, gitTreeSha, fm.license || licenseSpdx),
      spec: {
        entry_file: 'SKILL.md',
        self_contained: siblingFiles.length === 0,
        ...(siblingFiles.length > 0 ? { required_files: siblingFiles } : {}),
        sop_summary: description.split(/(?<=\.)\s/)[0].slice(0, 240),
        host_compatibility: ['any'],
      },
      dependencies: [],
      readiness_probe: {
        probe_id: `probe-${sourceEntry.source_id}-skill-${slug}`,
        method: 'file_exists',
        target: 'SKILL.md',
        expected: 'readable-frontmatter',
        timeout_ms: 2000,
        side_effect_free: true,
      },
      routing_hints: {
        summary: description.split(/(?<=\.)\s/)[0].slice(0, 240),
        tags: [...new Set(['skill', ...(sourceEntry.labels ?? [])])],
      },
    });
  }
  return items;
}

function deriveMcpJsonItems(allFiles, treeDir, sourceEntry, commitSha, gitTreeSha, licenseSpdx) {
  const items = [];
  for (const file of allFiles) {
    const base = path.basename(file);
    if (base !== '.mcp.json' && base !== 'curated-market.mcp.json') continue;
    const subpath = toPosixRelative(treeDir, path.dirname(file));
    if (!matchesSubpathFilter(subpath, sourceEntry.subpath_filters)) continue;

    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const servers = doc.mcpServers && typeof doc.mcpServers === 'object' ? doc.mcpServers : {};
    for (const [serverName, cfg] of Object.entries(servers)) {
      if (!cfg || typeof cfg !== 'object') continue;
      const slug = toSlug(serverName);
      const { auth_requirement, envDeps } = sanitizeMcpAuthFromEnv(cfg.env);
      const isHttp = typeof cfg.url === 'string' && cfg.url.length > 0;
      const transport = isHttp
        ? cfg.transport === 'sse'
          ? 'sse'
          : 'streamable_http'
        : 'stdio';

      const spec = {
        transport,
        ...(transport === 'stdio' && typeof cfg.command === 'string' ? { launch_command: cfg.command } : {}),
        ...(transport === 'stdio' && Array.isArray(cfg.args) ? { launch_args: cfg.args.map(String) } : {}),
        ...(isHttp ? { endpoint_template: cfg.url } : {}),
        ...(Array.isArray(cfg.tools) ? { tool_names_hint: [...new Set(cfg.tools.map(String))] } : {}),
        auth_requirement,
      };

      const dependencies = [...envDeps];
      if (transport === 'stdio' && typeof cfg.command === 'string') {
        dependencies.push({
          dep_kind: 'executable',
          coordinate: cfg.command,
          optional: false,
          purpose: 'Required command token for stdio MCP server.',
        });
      }
      if (Array.isArray(cfg.dependencies)) {
        for (const dep of cfg.dependencies) {
          if (dep && typeof dep === 'object' && dep.dep_kind && dep.coordinate) {
            dependencies.push({
              dep_kind: dep.dep_kind,
              coordinate: dep.coordinate,
              ...(dep.version_constraint ? { version_constraint: dep.version_constraint } : {}),
              optional: Boolean(dep.optional),
              ...(dep.purpose ? { purpose: dep.purpose } : {}),
            });
          }
        }
      }

      items.push({
        schema_version: '2.0.0',
        item_id: `${sourceEntry.source_id}/mcp/${slug}`,
        kind: 'mcp',
        name: serverName,
        description:
          typeof cfg.description === 'string' && cfg.description
            ? cfg.description
            : `MCP server "${serverName}" sourced from ${sourceEntry.source_id}.`,
        availability_scope: 'any',
        source_ref: buildSourceRef(sourceEntry, commitSha, subpath, gitTreeSha, licenseSpdx),
        spec,
        dependencies,
        readiness_probe: {
          probe_id: `probe-${sourceEntry.source_id}-mcp-${slug}`,
          method: 'mcp_initialize',
          target: serverName,
          timeout_ms: 8000,
          side_effect_free: true,
        },
        routing_hints: {
          tags: [...new Set(['mcp', ...(sourceEntry.labels ?? [])])],
        },
      });
    }
  }
  return items;
}

function deriveManifestItems(allFiles, treeDir, sourceEntry, commitSha, gitTreeSha, licenseSpdx) {
  const items = [];
  for (const file of allFiles) {
    if (path.basename(file) !== 'curated-market.json') continue;
    const baseSubpath = toPosixRelative(treeDir, path.dirname(file));
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    const entries = Array.isArray(doc.items) ? doc.items : [];
    for (const raw of entries) {
      if (!raw || typeof raw !== 'object') continue;
      if (!['skill', 'mcp', 'runtime', 'proxy'].includes(raw.kind)) continue;
      const subpath = typeof raw.subpath === 'string' ? raw.subpath : baseSubpath;
      if (!matchesSubpathFilter(subpath, sourceEntry.subpath_filters)) continue;
      const name = String(raw.name || raw.slug || '').trim();
      if (!name) continue;
      const slug = toSlug(raw.slug || name);
      if (raw.spec?.auth_requirement && SECRET_VALUE_KEY_RE.test(JSON.stringify(raw.spec.auth_requirement))) {
        // Ensure no unexpected literal secret keys sneak into auth_requirement.
        const allowedKeys = new Set(['scheme', 'required', 'credential_ref_name', 'scopes']);
        for (const k of Object.keys(raw.spec.auth_requirement)) {
          if (!allowedKeys.has(k)) {
            throw new CatalogError(
              ERROR_CODES.SECRET_DETECTED,
              `Disallowed field "${k}" in auth_requirement for ${sourceEntry.source_id}/${raw.kind}/${slug}.`,
              { subject: `${sourceEntry.source_id}/${raw.kind}/${slug}` },
            );
          }
        }
      }
      items.push({
        schema_version: '2.0.0',
        item_id: `${sourceEntry.source_id}/${raw.kind}/${slug}`,
        kind: raw.kind,
        name,
        description: String(raw.description || `${raw.kind} "${name}" sourced from ${sourceEntry.source_id}.`),
        availability_scope: raw.availability_scope ?? 'any',
        source_ref: buildSourceRef(sourceEntry, commitSha, subpath, gitTreeSha, raw.license_spdx || licenseSpdx),
        spec: raw.spec,
        dependencies: Array.isArray(raw.dependencies) ? raw.dependencies : [],
        readiness_probe: raw.readiness_probe ?? {
          probe_id: `probe-${sourceEntry.source_id}-${raw.kind}-${slug}`,
          method: raw.kind === 'runtime' ? 'command_version' : raw.kind === 'proxy' ? 'http_health' : raw.kind === 'mcp' ? 'mcp_initialize' : 'file_exists',
          target: raw.kind === 'runtime' ? (raw.spec?.commands?.[0] ?? name) : raw.kind === 'skill' ? (raw.spec?.entry_file ?? 'SKILL.md') : name,
          side_effect_free: true,
        },
        ...(raw.routing_hints ? { routing_hints: raw.routing_hints } : {}),
      });
    }
  }
  return items;
}

/**
 * Inspects a checked-out repository tree and returns deduplicated CatalogItem drafts
 * (without `db_binding`). Throws `INSPECTION_FAILED` if no valid items are found.
 */
export function inspectSourceTree({ sourceEntry, commitSha, treeDir, gitTreeSha, licenseSpdx }) {
  const detectedLicense = licenseSpdx ?? detectLicenseSpdx(treeDir);
  const allFiles = walkFiles(treeDir, treeDir).sort();
  const discovered = [
    ...deriveManifestItems(allFiles, treeDir, sourceEntry, commitSha, gitTreeSha, detectedLicense),
    ...deriveSkillItems(allFiles, treeDir, sourceEntry, commitSha, gitTreeSha, detectedLicense),
    ...deriveMcpJsonItems(allFiles, treeDir, sourceEntry, commitSha, gitTreeSha, detectedLicense),
  ];

  // Deduplicate by item_id — explicit curated-market.json declarations win over generic discovery.
  const byId = new Map();
  for (const item of discovered) {
    if (!byId.has(item.item_id)) {
      byId.set(item.item_id, item);
    }
  }

  const items = [...byId.values()].sort((a, b) => a.item_id.localeCompare(b.item_id));
  if (items.length === 0) {
    throw new CatalogError(
      ERROR_CODES.INSPECTION_FAILED,
      `No valid skill, mcp, runtime, or proxy items found in ${sourceEntry.git_url} at ${commitSha}.`,
      { subject: sourceEntry.source_id },
    );
  }
  return items;
}
