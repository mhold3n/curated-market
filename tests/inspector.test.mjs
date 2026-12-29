import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CatalogError, ERROR_CODES, inspectSourceTree, validateCatalogItem } from '../lib/supply-catalog/index.mjs';

const COMMIT = 'f268f7c953744036f0fa7e9d4b73535c04e57cb8';

function withTempTree(setup, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-inspect-test-'));
  try {
    setup(dir);
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('inspectSourceTree derives multi-kind records (skill, mcp, runtime, proxy) and keeps non-git coords in dependencies[]', () => {
  withTempTree(
    (dir) => {
      fs.writeFileSync(path.join(dir, 'LICENSE'), 'MIT License\nCopyright test');
      fs.mkdirSync(path.join(dir, 'skills/alpha/scripts'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'skills/alpha/SKILL.md'),
        '---\nname: alpha\ndescription: >\n  First sentence.\n  Second sentence.\n---\n# Alpha\n',
      );
      fs.writeFileSync(path.join(dir, 'skills/alpha/scripts/run.sh'), '#!/bin/sh\n');
      fs.writeFileSync(
        path.join(dir, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            'alpha-mcp': {
              command: 'alpha-bin',
              args: ['serve'],
              env: { ALPHA_API_KEY: '${ALPHA_API_KEY}' },
              tools: ['lookup'],
            },
          },
        }),
      );
      fs.writeFileSync(
        path.join(dir, 'curated-market.json'),
        JSON.stringify({
          items: [
            {
              kind: 'runtime',
              name: 'alpha-runtime',
              description: 'Alpha CLI runtime.',
              spec: {
                commands: ['alpha-bin'],
                discovery_method: 'path',
                version_requirement: '1.2.3',
                provisioning_hint: 'uv tool install alpha-cli==1.2.3',
              },
              dependencies: [
                { dep_kind: 'uv', coordinate: 'uv:alpha-cli==1.2.3', optional: false },
              ],
            },
            {
              kind: 'proxy',
              name: 'alpha-proxy',
              description: 'Alpha API proxy metadata.',
              spec: {
                upstream_protocol: 'https',
                upstream_endpoint_hint: 'https://api.example.com/mcp',
                exposed_capabilities: ['docs'],
                auth_requirement: {
                  scheme: 'api_key_env',
                  required: true,
                  credential_ref_name: 'ALPHA_API_KEY',
                },
              },
            },
          ],
        }),
      );
    },
    (treeDir) => {
      const entry = {
        source_id: 'alpha-repo',
        git_url: 'https://github.com/example/alpha-repo.git',
        enabled: true,
        labels: ['test'],
      };
      const items = inspectSourceTree({ sourceEntry: entry, commitSha: COMMIT, treeDir });
      const kinds = items.map((i) => i.kind).sort();
      assert.deepEqual(kinds, ['mcp', 'proxy', 'runtime', 'skill']);

      const skill = items.find((i) => i.kind === 'skill');
      assert.equal(skill.item_id, 'alpha-repo/skill/alpha');
      assert.equal(skill.description, 'First sentence. Second sentence.');
      assert.equal(skill.spec.self_contained, false);
      assert.deepEqual(skill.spec.required_files, ['scripts/run.sh']);
      assert.equal(skill.source_ref.license_spdx, 'MIT');

      const mcp = items.find((i) => i.kind === 'mcp');
      assert.equal(mcp.spec.auth_requirement.credential_ref_name, 'ALPHA_API_KEY');
      assert.equal(mcp.dependencies.some((d) => d.dep_kind === 'env_var' && d.coordinate === 'ALPHA_API_KEY'), true);

      const runtime = items.find((i) => i.kind === 'runtime');
      assert.equal(runtime.dependencies[0].coordinate, 'uv:alpha-cli==1.2.3');

      for (const item of items) {
        const validated = validateCatalogItem({
          ...item,
          db_binding: { db_id: 'test-db', db_address: `addr/${item.item_id}`, binding_state: 'bound' },
        });
        assert.deepEqual(validated.errors, []);
      }
    },
  );
});

test('inspectSourceTree honors subpath_filters and rejects inline secret values', () => {
  withTempTree(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'skills/keep'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'skills/skip'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'skills/keep/SKILL.md'), '---\nname: keep\ndescription: Keep.\n---\n');
      fs.writeFileSync(path.join(dir, 'skills/skip/SKILL.md'), '---\nname: skip\ndescription: Skip.\n---\n');
    },
    (treeDir) => {
      const items = inspectSourceTree({
        sourceEntry: {
          source_id: 'filtered',
          git_url: 'https://github.com/example/filtered.git',
          enabled: true,
          subpath_filters: ['skills/keep'],
        },
        commitSha: COMMIT,
        treeDir,
      });
      assert.equal(items.length, 1);
      assert.equal(items[0].name, 'keep');
    },
  );

  withTempTree(
    (dir) => {
      fs.writeFileSync(
        path.join(dir, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            leaky: {
              command: 'leaky',
              env: { SERVICE_API_KEY: 'sk-live-hardcoded-secret-value' },
            },
          },
        }),
      );
    },
    (treeDir) => {
      assert.throws(
        () =>
          inspectSourceTree({
            sourceEntry: {
              source_id: 'leaky',
              git_url: 'https://github.com/example/leaky.git',
              enabled: true,
            },
            commitSha: COMMIT,
            treeDir,
          }),
        (err) => err instanceof CatalogError && err.code === ERROR_CODES.SECRET_DETECTED,
      );
    },
  );
});

test('inspectSourceTree throws INSPECTION_FAILED when repo contains no recognized items', () => {
  withTempTree(
    (dir) => {
      fs.writeFileSync(path.join(dir, 'README.md'), '# empty\n');
    },
    (treeDir) => {
      assert.throws(
        () =>
          inspectSourceTree({
            sourceEntry: {
              source_id: 'empty',
              git_url: 'https://github.com/example/empty.git',
              enabled: true,
            },
            commitSha: COMMIT,
            treeDir,
          }),
        (err) => err instanceof CatalogError && err.code === ERROR_CODES.INSPECTION_FAILED,
      );
    },
  );
});
