import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createReferenceFsManifestAdapter } from '../examples/reference-fs-db/reference-fs-manifest-adapter.mjs';
import {
  CatalogError,
  createGitRunner,
  createSupplyCatalog,
  ERROR_CODES,
  validateCatalogSurface,
} from '../lib/supply-catalog/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const refWiring = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/reference-fs-db/db-wiring-config.json'), 'utf8'));

function makeSampleGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-e2e-'));
  const bare = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
  execFileSync('git', ['clone', bare, work], { stdio: 'ignore' });
  execFileSync('git', ['-C', work, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', work, 'config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(work, 'skills/hello'), { recursive: true });
  fs.writeFileSync(
    path.join(work, 'skills/hello/SKILL.md'),
    '---\nname: hello\ndescription: Greeting workflow.\n---\n# Hello\n',
  );
  execFileSync('git', ['-C', work, 'add', '.']);
  execFileSync('git', ['-C', work, 'commit', '-m', 'add hello'], { stdio: 'ignore' });
  const branch = execFileSync('git', ['-C', work, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', work, 'push', '-u', 'origin', branch], { stdio: 'ignore' });
  const sha = execFileSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return { dir, bare, branch, sha };
}

test('Option A onboarding installs & probes; surface() is strictly read-only and never calls install()', async () => {
  const { dir, bare, branch, sha } = makeSampleGitRepo();
  const dbRoot = path.join(dir, 'active-db');
  fs.mkdirSync(dbRoot, { recursive: true });

  try {
    const baseAdapter = createReferenceFsManifestAdapter({
      dbRoot,
      wiringConfig: refWiring,
      clock: () => '2026-12-28T22:10:00Z',
    });

    let installCalls = 0;
    const spyingAdapter = {
      ...baseAdapter,
      async install(req) {
        installCalls += 1;
        return baseAdapter.install(req);
      },
    };

    const catalog = createSupplyCatalog({
      catalogId: 'test-catalog',
      adapter: spyingAdapter,
      gitRunner: createGitRunner({ resolveTransportUrl: () => bare }),
      clock: () => '2026-12-28T22:10:00Z',
    });

    // Reject non-git URL before touching git or DB.
    await assert.rejects(
      () =>
        catalog.onboardSource({
          source_id: 'bad',
          git_url: 'npm:@ast-grep/cli@0.43.0',
          enabled: true,
        }),
      (err) => err instanceof CatalogError && err.code === ERROR_CODES.WHITELIST_INVALID_URL,
    );
    assert.equal(installCalls, 0);

    // Explicit .git submission triggers Option A onboarding.
    const onboarded = await catalog.onboardSource({
      source_id: 'hello-repo',
      git_url: 'https://github.com/example/hello-repo.git',
      enabled: true,
      requested_ref: branch,
      submitted_by: 'mhold3n',
    });
    assert.equal(installCalls, 1);
    assert.equal(onboarded.resolved_commit_sha, sha);
    assert.equal(onboarded.items.length, 1);
    assert.equal(onboarded.items[0].readiness_status, 'ready');

    // Remove materialized files behind catalog's back to simulate missing DB artifact.
    const dbAddr = onboarded.items[0].item.db_binding.db_address;
    fs.rmSync(path.join(dbRoot, dbAddr), { recursive: true, force: true });

    // surface() MUST NOT call install(), MUST flag needs_install, and MUST return valid CatalogSurface.
    const installCountBeforeSurface = installCalls;
    const surface = await catalog.surface();
    assert.equal(installCalls, installCountBeforeSurface);
    assert.equal(surface.completeness, 'partial');
    assert.equal(surface.items[0].readiness_status, 'missing');
    assert.equal(surface.user_action_flags.some((f) => f.flag_code === 'needs_install'), true);
    assert.deepEqual(validateCatalogSurface(surface).errors, []);

    // ready-only filter hides non-ready items while preserving user_action_flags.
    const readyOnly = await catalog.surface({ include_non_ready: false });
    assert.equal(readyOnly.items.length, 0);
    assert.equal(readyOnly.user_action_flags.some((f) => f.flag_code === 'needs_install'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('surface() detects drift without overwriting and degrades cleanly when DB is unreachable', async () => {
  const pinnedOld = '1111111111111111111111111111111111111111';
  const boundNew = '2222222222222222222222222222222222222222';
  const customWiring = {
    schema_version: '2.0.0',
    db_id: 'custom-sql-shaped-db',
    connector: { kind: 'sqlite', adapter_module: './custom-adapter.mjs' },
    addressing: {
      db_address_template: 'rows/{item_id}',
      content_uri_template: 'sqlite://custom/{db_address}',
    },
    capabilities: {
      supports_install: false,
      supports_probe: true,
      supports_content_uri: true,
      supports_watch: false,
    },
    field_mapping: {
      item_id: 'uid',
      kind: 'category',
      name: 'title',
      description: 'summary',
      source_git_url: 'repo.url',
      source_commit_sha: 'repo.rev',
      source_subpath: 'repo.path',
      db_address: 'loc.key',
      content_uri: 'loc.uri',
    },
    verification_sops: [
      {
        sop_id: 'custom-row-check',
        applies_to_kinds: ['skill'],
        description: 'Verify SQL row exists.',
        tool_or_method: 'sql-select',
        read_only: true,
      },
    ],
  };

  // DB-swap test: completely different native schema keys mapped via field_mapping.
  const customAdapter = {
    describe: () => customWiring,
    async listBindings() {
      return [
        {
          db_id: 'custom-sql-shaped-db',
          item_id: 'demo/skill/swapped',
          db_address: 'rows/demo/skill/swapped',
          bound_commit_sha: boundNew,
          binding_state: 'bound',
          spec: { entry_file: 'SKILL.md', self_contained: true },
          readiness_probe: {
            probe_id: 'p1',
            method: 'db_integrity',
            target: 'rows/demo/skill/swapped',
            sop_ref: 'custom-row-check',
            side_effect_free: true,
          },
          raw_record: {
            uid: 'demo/skill/swapped',
            category: 'skill',
            title: 'swapped',
            summary: 'Mapped from custom DB schema.',
            repo: { url: 'https://github.com/example/demo.git', rev: boundNew, path: '.' },
            loc: { key: 'rows/demo/skill/swapped', uri: 'sqlite://custom/rows/demo/skill/swapped' },
          },
        },
      ];
    },
    async resolveContentUri(addr) {
      return `sqlite://custom/${addr}`;
    },
    async probe() {
      return { probe_id: 'p1', ok: true, readiness_status: 'ready', message: 'row ok', sop_id: 'custom-row-check' };
    },
    async install() {
      throw new Error('install must never be called during surface()');
    },
  };

  const catalog = createSupplyCatalog({
    adapter: customAdapter,
    whitelist: {
      schema_version: '2.0.0',
      sources: [
        {
          source_id: 'demo',
          git_url: 'https://github.com/example/demo.git',
          enabled: true,
          pinned_commit: pinnedOld,
        },
      ],
    },
    clock: () => '2026-12-28T22:15:00Z',
  });

  const surface = await catalog.surface();
  assert.equal(surface.items[0].item.item_id, 'demo/skill/swapped');
  assert.equal(surface.items[0].item.db_binding.content_uri, 'sqlite://custom/rows/demo/skill/swapped');
  assert.equal(surface.user_action_flags.some((f) => f.flag_code === 'drift_detected'), true);
  assert.equal(surface.completeness, 'partial');
  assert.deepEqual(validateCatalogSurface(surface).errors, []);

  // Unreachable DB yields completeness: 'degraded' + db_unreachable flag.
  const offlineCatalog = createSupplyCatalog({
    adapter: {
      ...customAdapter,
      async listBindings() {
        throw new Error('connection refused');
      },
    },
    clock: () => '2026-12-28T22:15:00Z',
  });
  const degraded = await offlineCatalog.surface();
  assert.equal(degraded.completeness, 'degraded');
  assert.equal(degraded.items.length, 0);
  assert.equal(degraded.user_action_flags[0].flag_code, 'db_unreachable');
  assert.deepEqual(validateCatalogSurface(degraded).errors, []);
});

test('onboardSource() never calls install() on INSPECTION_FAILED or SOURCE_UNREACHABLE', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-fail-onboard-'));
  const bare = path.join(dir, 'empty.git');
  const work = path.join(dir, 'work');
  try {
    execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
    execFileSync('git', ['clone', bare, work], { stdio: 'ignore' });
    execFileSync('git', ['-C', work, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', work, 'config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(work, 'README.md'), '# empty\n');
    execFileSync('git', ['-C', work, 'add', '.']);
    execFileSync('git', ['-C', work, 'commit', '-m', 'empty'], { stdio: 'ignore' });
    const branch = execFileSync('git', ['-C', work, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', work, 'push', '-u', 'origin', branch], { stdio: 'ignore' });

    let installCalls = 0;
    const catalog = createSupplyCatalog({
      adapter: {
        describe: () => refWiring,
        async listBindings() { return []; },
        async resolveContentUri() { return null; },
        async probe() { return { probe_id: 'p', ok: false, readiness_status: 'missing', message: 'missing' }; },
        async install() { installCalls += 1; throw new Error('must not be called'); },
      },
      gitRunner: createGitRunner({ resolveTransportUrl: () => bare }),
    });

    await assert.rejects(
      () => catalog.onboardSource({ source_id: 'empty', git_url: 'https://github.com/example/empty.git', enabled: true, requested_ref: branch }),
      (err) => err instanceof CatalogError && err.code === ERROR_CODES.INSPECTION_FAILED,
    );
    await assert.rejects(
      () => catalog.onboardSource({ source_id: 'empty', git_url: 'https://github.com/example/empty.git', enabled: true, requested_ref: 'no-such-branch' }),
      (err) => err instanceof CatalogError && err.code === ERROR_CODES.SOURCE_UNREACHABLE,
    );
    assert.equal(installCalls, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('supply-catalog core contains zero router/function-control imports', () => {
  const libDir = path.join(ROOT, 'lib/supply-catalog');
  for (const file of fs.readdirSync(libDir)) {
    const src = fs.readFileSync(path.join(libDir, file), 'utf8');
    assert.doesNotMatch(src, /cursor-plugin-routing|function-control|route-gate|rank-plugin-candidates/);
  }
});

test('surface() maps extended declarative field_mapping keys from raw_record', async () => {
  const commitSha = '3333333333333333333333333333333333333333';
  const treeSha = '4444444444444444444444444444444444444444';
  const wiring = {
    schema_version: '2.0.0',
    db_id: 'custom-http-db',
    connector: { kind: 'http_api', adapter_module: './test-adapter.mjs' },
    addressing: {
      db_address_template: 'packages/{kind}s/{item_id}',
      content_uri_template: 'db://custom-http-db/{db_address}',
    },
    capabilities: {
      supports_install: false,
      supports_probe: true,
      supports_content_uri: true,
      supports_watch: false,
    },
    field_mapping: {
      item_id: '$.id',
      kind: '$.meta.kind',
      name: '$.title',
      description: '$.summary',
      source_id: '$.origin.source',
      availability_scope: '$.meta.scope',
      source_git_url: '$.origin.git',
      source_commit_sha: '$.origin.sha',
      source_subpath: '$.origin.subpath',
      source_git_tree_sha: '$.origin.tree',
      source_license_spdx: '$.origin.license',
      spec: '$.payload.spec',
      db_address: '$.loc.path',
      content_uri: '$.loc.uri',
      binding_state: '$.status.binding',
      bound_at: '$.status.at',
      dependencies: '$.deps',
      readiness_probe: '$.probe',
    },
    verification_sops: [
      {
        sop_id: 'http-check',
        applies_to_kinds: ['skill'],
        description: 'Read-only health check.',
        tool_or_method: 'GET /v1/items',
        read_only: true,
      },
    ],
  };

  const adapter = {
    describe: () => wiring,
    listBindings: async () => [
      {
        db_id: 'custom-http-db',
        raw_record: {
          id: 'acme/skill/demo',
          title: 'Demo Skill',
          summary: 'Mapped declaratively via extended field_mapping.',
          meta: { kind: 'skill', scope: 'cursor' },
          origin: {
            source: 'acme-src',
            git: 'https://github.com/acme/demo.git',
            sha: commitSha,
            subpath: 'skills/demo',
            tree: treeSha,
            license: 'MIT',
          },
          payload: { spec: { entry_file: 'SKILL.md', self_contained: true } },
          loc: { path: 'packages/skills/demo', uri: 'db://custom-http-db/packages/skills/demo' },
          status: { binding: 'bound', at: '2026-12-29T08:00:00Z' },
          deps: [],
          probe: { probe_id: 'p1', method: 'db_integrity', target: 'acme/skill/demo', side_effect_free: true },
        },
      },
    ],
    resolveContentUri: async (addr) => `db://custom-http-db/${addr}`,
    probe: async () => ({ probe_id: 'p1', ok: true, readiness_status: 'ready', message: 'ok', sop_id: 'http-check' }),
    install: async () => {
      throw new Error('Must not install during surface()');
    },
  };

  const catalog = createSupplyCatalog({ adapter, clock: () => '2026-12-29T08:00:00Z' });
  const surface = await catalog.surface();
  assert.equal(surface.completeness, 'complete');
  assert.deepEqual(validateCatalogSurface(surface).errors, []);
  const item = surface.items[0].item;
  assert.equal(item.source_ref.source_id, 'acme-src');
  assert.equal(item.source_ref.git_tree_sha, treeSha);
  assert.equal(item.source_ref.license_spdx, 'MIT');
  assert.equal(item.availability_scope, 'cursor');
  assert.deepEqual(item.spec, { entry_file: 'SKILL.md', self_contained: true });
  assert.equal(item.db_binding.binding_state, 'bound');
  assert.equal(item.db_binding.bound_at, '2026-12-29T08:00:00Z');
});
