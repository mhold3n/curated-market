import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createReferenceFsManifestAdapter } from '../examples/reference-fs-db/reference-fs-manifest-adapter.mjs';
import { CatalogError, ERROR_CODES } from '../lib/supply-catalog/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wiringConfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/reference-fs-db/db-wiring-config.json'), 'utf8'));
const COMMIT = 'f268f7c953744036f0fa7e9d4b73535c04e57cb8';

test('reference FS adapter supports idempotent install, read-only queries, probes, and remove', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-ref-db-'));
  const dbRoot = path.join(tmp, 'db');
  const snapshot = path.join(tmp, 'snapshot');
  fs.mkdirSync(path.join(snapshot, 'skills/demo'), { recursive: true });
  fs.writeFileSync(path.join(snapshot, 'skills/demo/SKILL.md'), '---\nname: demo\ndescription: Demo.\n---\n');

  try {
    const adapter = createReferenceFsManifestAdapter({
      dbRoot,
      wiringConfig,
      env: {},
      clock: () => '2026-12-28T22:00:00Z',
    });

    // Missing DB root throws DB_UNREACHABLE on read-only listBindings without creating dir.
    await assert.rejects(
      () => adapter.listBindings(),
      (err) => err instanceof CatalogError && err.code === ERROR_CODES.DB_UNREACHABLE,
    );
    assert.equal(fs.existsSync(dbRoot), false);

    const skillItem = {
      schema_version: '2.0.0',
      item_id: 'demo-src/skill/demo',
      kind: 'skill',
      name: 'demo',
      description: 'Demo.',
      availability_scope: 'any',
      source_ref: {
        source_id: 'demo-src',
        git_url: 'https://github.com/example/demo-src.git',
        commit_sha: COMMIT,
        subpath: 'skills/demo',
      },
      spec: { entry_file: 'SKILL.md', self_contained: true },
      dependencies: [],
      readiness_probe: {
        probe_id: 'probe-demo',
        method: 'file_exists',
        target: 'SKILL.md',
        side_effect_free: true,
      },
    };

    const b1 = await adapter.install({
      item: skillItem,
      source_snapshot_path_or_ref: snapshot,
      requested_by: 'test',
      approved_via_whitelist_source_id: 'demo-src',
    });
    const b2 = await adapter.install({
      item: skillItem,
      source_snapshot_path_or_ref: snapshot,
      requested_by: 'test',
      approved_via_whitelist_source_id: 'demo-src',
    });

    assert.equal(b1.db_address, b2.db_address);
    assert.equal(b1.content_digest, b2.content_digest);
    assert.equal((await adapter.listBindings()).length, 1);
    assert.equal(await adapter.resolveContentUri(b1.db_address), `db://reference-fs-manifest-db/${b1.db_address}`);

    const okProbe = await adapter.probe(skillItem, b1);
    assert.equal(okProbe.ok, true);
    assert.equal(okProbe.readiness_status, 'ready');

    // Auth check reports needs_auth without leaking values.
    const authItem = {
      ...skillItem,
      kind: 'proxy',
      spec: {
        upstream_protocol: 'https',
        auth_requirement: { scheme: 'api_key_env', required: true, credential_ref_name: 'MY_PROXY_KEY' },
      },
    };
    const authProbe = await adapter.probe(authItem, b1);
    assert.equal(authProbe.ok, false);
    assert.equal(authProbe.readiness_status, 'needs_auth');
    assert.equal(authProbe.flag_code, 'needs_auth');

    await adapter.remove(b1.db_address);
    assert.equal((await adapter.listBindings()).length, 0);
    assert.equal(await adapter.resolveContentUri(b1.db_address), null);

    const missingProbe = await adapter.probe(skillItem, b1);
    assert.equal(missingProbe.ok, false);
    assert.equal(missingProbe.readiness_status, 'missing');
    assert.equal(missingProbe.flag_code, 'needs_install');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
