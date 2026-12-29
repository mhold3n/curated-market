import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  loadSchemas,
  SCHEMA_FILES,
  validateCatalogItem,
  validateCatalogSurface,
  validateDbWiringConfig,
  validateGitSourceEntry,
  validateWhitelist,
} from '../lib/supply-catalog/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLES = path.join(ROOT, 'schemas/examples');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('all v2 JSON schemas load with valid $ref targets and regexes', () => {
  const schemas = loadSchemas();
  assert.equal(Object.keys(schemas).length, Object.keys(SCHEMA_FILES).length);
});

test('all reference schema examples conform to their Draft 2020-12 schemas', () => {
  assert.deepEqual(validateWhitelist(readJson(path.join(EXAMPLES, 'git-source-whitelist.example.json'))).errors, []);
  assert.deepEqual(validateDbWiringConfig(readJson(path.join(EXAMPLES, 'db-wiring-config.example.json'))).errors, []);
  assert.deepEqual(validateDbWiringConfig(readJson(path.join(ROOT, 'examples/reference-fs-db/db-wiring-config.json'))).errors, []);
  const items = readJson(path.join(EXAMPLES, 'catalog-items.example.json'));
  assert.equal(items.length, 4);
  for (const item of items) {
    assert.deepEqual(validateCatalogItem(item).errors, []);
  }
  assert.deepEqual(validateCatalogSurface(readJson(path.join(EXAMPLES, 'catalog-surface.example.json'))).errors, []);
});

test('git_url whitelist rejects non-git package/local schemes', () => {
  const rejected = [
    'npm:@ast-grep/cli@0.43.0',
    'uv:serena-agent==1.5.3',
    'oci://ghcr.io/example/mcp:latest',
    'file:///tmp/repo.git',
    'local:hhpe-hrg',
    'https://example.com/not-a-git-repo',
  ];
  for (const git_url of rejected) {
    const res = validateGitSourceEntry({ source_id: 'bad-src', git_url, enabled: true });
    assert.equal(res.valid, false, `expected rejection for ${git_url}`);
  }
});

test('onboarding_policy forbids runtime_install_allowed: true', () => {
  const res = validateGitSourceEntry({
    source_id: 'bad-policy',
    git_url: 'https://github.com/obra/superpowers.git',
    enabled: true,
    onboarding_policy: {
      mode: 'auto_install_on_submit',
      runtime_install_allowed: true,
    },
  });
  assert.equal(res.valid, false);
});

test('catalog-item rejects mismatched kind/spec, side-effecting probes, and path traversal', () => {
  const base = readJson(path.join(EXAMPLES, 'catalog-items.example.json'))[0];

  const wrongSpec = { ...base, kind: 'mcp' };
  assert.equal(validateCatalogItem(wrongSpec).valid, false);

  const mutatingProbe = { ...base, readiness_probe: { ...base.readiness_probe, side_effect_free: false } };
  assert.equal(validateCatalogItem(mutatingProbe).valid, false);

  const traversal = { ...base, source_ref: { ...base.source_ref, subpath: '../escape' } };
  assert.equal(validateCatalogItem(traversal).valid, false);

  const badTimestamp = { ...base, db_binding: { ...base.db_binding, bound_at: 'not-a-date' } };
  assert.equal(validateCatalogItem(badTimestamp).valid, false);

  const extraField = { ...base, auto_router_score: 0.99 };
  assert.equal(validateCatalogItem(extraField).valid, false);
});

test('catalog-surface allows db_unreachable without source_git_url, but requires it for needs_install', () => {
  const surface = readJson(path.join(EXAMPLES, 'catalog-surface.example.json'));
  const dbDown = {
    ...surface,
    completeness: 'degraded',
    items: [],
    user_action_flags: [
      {
        flag_code: 'db_unreachable',
        severity: 'blocking',
        item_id: '*',
        message: 'DB offline',
        remediation_action: 'Start DB',
      },
    ],
  };
  assert.deepEqual(validateCatalogSurface(dbDown).errors, []);

  const missingUrl = {
    ...surface,
    user_action_flags: [
      {
        flag_code: 'needs_install',
        severity: 'blocking',
        item_id: 'serena/mcp/serena-mcp',
        message: 'Missing',
        remediation_action: 'Onboard',
      },
    ],
  };
  assert.equal(validateCatalogSurface(missingUrl).valid, false);
});
