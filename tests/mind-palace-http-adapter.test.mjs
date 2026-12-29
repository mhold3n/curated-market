import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  CatalogError,
  createGitRunner,
  createMindPalaceHttpAdapter,
  createMindPalaceWiringConfig,
  createSupplyCatalog,
  ERROR_CODES,
  kindToMindPalaceRole,
  mindPalaceRoleToKind,
  runCommandVersionProbe,
  runHttpHealthProbe,
  runMcpInitializeProbe,
  validateCatalogSurface,
  validateDbWiringConfig,
} from '../lib/supply-catalog/index.mjs';

const MIND_PALACE_REPO = process.env.MIND_PALACE_REPO ?? '/Users/maxholden/GitHub/the-mind-palace';
const MIND_PALACE_ENTRY = path.join(MIND_PALACE_REPO, 'src/index.mjs');
const HAS_MIND_PALACE = fs.existsSync(MIND_PALACE_ENTRY);

function makeSampleGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-mp-git-'));
  const bare = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
  execFileSync('git', ['clone', bare, work], { stdio: 'ignore' });
  execFileSync('git', ['-C', work, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', work, 'config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(work, 'skills/alpha'), { recursive: true });
  fs.writeFileSync(
    path.join(work, 'skills/alpha/SKILL.md'),
    '---\nname: alpha\ndescription: Alpha skill.\n---\n# Alpha\n',
  );
  execFileSync('git', ['-C', work, 'add', '.']);
  execFileSync('git', ['-C', work, 'commit', '-m', 'add alpha'], { stdio: 'ignore' });
  const branch = execFileSync('git', ['-C', work, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', work, 'push', '-u', 'origin', branch], { stdio: 'ignore' });
  const sha = execFileSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return { dir, bare, branch, sha };
}

test('createMindPalaceWiringConfig conforms to extended db-wiring-config schema and role<->kind maps cleanly', () => {
  const config = createMindPalaceWiringConfig();
  assert.deepEqual(validateDbWiringConfig(config).errors, []);
  assert.equal(config.connector.kind, 'http_api');
  assert.equal(config.field_mapping.source_id, '$.cm_source_ref.source_id');
  assert.equal(config.field_mapping.spec, '$.cm_spec');
  assert.equal(config.field_mapping.binding_state, '$.cm_binding_state');

  assert.deepEqual(kindToMindPalaceRole('skill'), { role: 'skill', path_class: 'skills' });
  assert.deepEqual(kindToMindPalaceRole('mcp'), { role: 'mcp', path_class: 'mcps' });
  assert.deepEqual(kindToMindPalaceRole('runtime'), { role: 'tool', path_class: 'tools' });
  assert.deepEqual(kindToMindPalaceRole('proxy'), { role: 'mcp', path_class: 'mcps' });

  assert.equal(mindPalaceRoleToKind('tool'), 'runtime');
  assert.equal(mindPalaceRoleToKind('mcp', { cm_kind: 'proxy' }), 'proxy');
  assert.equal(mindPalaceRoleToKind('rule'), null);
});

test('concrete command_version, http_health, and mcp_initialize probes work read-only', async () => {
  const cmdOk = await runCommandVersionProbe({
    probe_id: 'p-node',
    method: 'command_version',
    target: process.execPath,
    args: ['--version'],
    expected: '>=20.0.0',
    side_effect_free: true,
  });
  assert.equal(cmdOk.ok, true);
  assert.equal(cmdOk.readiness_status, 'ready');
  assert.match(cmdOk.observed_version, /^v\d+\./);

  const cmdMissing = await runCommandVersionProbe({
    probe_id: 'p-missing',
    method: 'command_version',
    target: 'definitely-nonexistent-binary-cm-v2-test',
    side_effect_free: true,
  });
  assert.equal(cmdMissing.ok, false);
  assert.equal(cmdMissing.readiness_status, 'missing');
  assert.equal(cmdMissing.flag_code, 'needs_install');

  const srv = http.createServer((req, res) => {
    if (req.url === '/health/ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (req.url === '/health/down') {
      res.writeHead(503);
      res.end();
      return;
    }
    if (req.url === '/mcp' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { protocolVersion: '2024-11-05', serverInfo: { name: 'stub-mcp', version: '1.2.0' } },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    const hOk = await runHttpHealthProbe({
      probe_id: 'h-ok',
      method: 'http_health',
      target: `http://127.0.0.1:${port}/health/ok`,
      expected: '200',
      side_effect_free: true,
    });
    assert.equal(hOk.ok, true);
    assert.equal(hOk.readiness_status, 'ready');

    const hDown = await runHttpHealthProbe({
      probe_id: 'h-down',
      method: 'http_health',
      target: `http://127.0.0.1:${port}/health/down`,
      side_effect_free: true,
    });
    assert.equal(hDown.ok, false);
    assert.equal(hDown.readiness_status, 'degraded');

    const mcpOk = await runMcpInitializeProbe({
      probe_id: 'm-ok',
      method: 'mcp_initialize',
      target: `http://127.0.0.1:${port}/mcp`,
      expected: '>=1.0.0',
      side_effect_free: true,
    });
    assert.equal(mcpOk.ok, true);
    assert.equal(mcpOk.readiness_status, 'ready');
    assert.equal(mcpOk.observed_version, '1.2.0');
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('surface() flags transitive missing dependencies cleanly and is cycle-safe', async () => {
  const sha = '5555555555555555555555555555555555555555';
  const wiring = createMindPalaceWiringConfig({ supportsInstall: false });
  const makeBinding = (itemId, deps = [], bindingState = 'bound') => {
    const sourceId = itemId.split('/')[0];
    const sourceRef = {
      source_id: sourceId,
      git_url: `https://github.com/example/${sourceId}.git`,
      commit_sha: sha,
      subpath: '.',
    };
    const spec = { entry_file: 'SKILL.md', self_contained: false };
    const probe = { probe_id: `p-${itemId}`, method: 'db_integrity', target: itemId, side_effect_free: true };
    const raw = {
      item_id: itemId,
      name: itemId,
      description: `desc ${itemId}`,
      declared_path: `packages/skills/${itemId.replace(/\//g, '_')}`,
      cm_kind: 'skill',
      cm_availability_scope: 'any',
      cm_source_ref: sourceRef,
      cm_spec: spec,
      cm_content_uri: `mind-palace://mind-palace/items/${encodeURIComponent(itemId)}`,
      cm_binding_state: bindingState,
      cm_bound_at: '2026-12-29T08:00:00Z',
      cm_dependencies: deps,
      cm_readiness_probe: probe,
    };
    return {
      db_id: 'mind-palace',
      item_id: itemId,
      db_address: raw.declared_path,
      binding_state: bindingState,
      bound_commit_sha: sha,
      bound_at: raw.cm_bound_at,
      raw_record: raw,
    };
  };

  const bindings = [
    makeBinding('org/skill/a', [{ dep_kind: 'catalog_item', coordinate: 'org/skill/b', optional: false }]),
    makeBinding('org/skill/b', [
      { dep_kind: 'catalog_item', coordinate: 'org/skill/a', optional: false },
      { dep_kind: 'catalog_item', coordinate: 'org/skill/missing-c', optional: false },
    ]),
  ];

  const adapter = {
    describe: () => wiring,
    listBindings: async () => bindings,
    resolveContentUri: async () => null,
    probe: async (item) => ({ probe_id: `p-${item.item_id}`, ok: true, readiness_status: 'ready', message: 'ok' }),
    install: async () => {
      throw new Error('must not install');
    },
  };

  const catalog = createSupplyCatalog({ adapter, clock: () => '2026-12-29T08:00:00Z' });
  const surface = await catalog.surface();
  assert.equal(surface.completeness, 'partial');
  assert.deepEqual(validateCatalogSurface(surface).errors, []);
  const depFlags = surface.user_action_flags.filter((f) => f.flag_code === 'dependency_missing');
  assert.equal(depFlags.some((f) => f.item_id === 'org/skill/a' && f.message.includes('org/skill/missing-c')), true);
  assert.equal(depFlags.some((f) => f.item_id === 'org/skill/b' && f.message.includes('org/skill/missing-c')), true);

  // include_non_ready: false hides items whose required transitive dependency is missing.
  const readyOnly = await catalog.surface({ include_non_ready: false });
  assert.equal(readyOnly.items.length, 0);
});

test(
  'Mind Palace http_api adapter integrates end-to-end with live createMindPalaceServer',
  { skip: !HAS_MIND_PALACE },
  async () => {
    const { createMindPalaceServer, MindPalaceStore } = await import(pathToFileURL(MIND_PALACE_ENTRY).href);
    const { dir, bare, branch, sha } = makeSampleGitRepo();
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-mp-store-'));
    const store = MindPalaceStore.open({ dataRoot, clock: () => '2026-12-29T08:00:00.000Z' });
    const { server } = createMindPalaceServer({
      store,
      tokens: [
        { token: 'tok-admin', principal_id: 'cm-sync', role: 'cm_admin' },
        { token: 'tok-reader', principal_id: 'cm-read', role: 'reader' },
      ],
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    try {
      const adapter = createMindPalaceHttpAdapter({
        baseUrl,
        dataRoot,
        readerToken: 'tok-reader',
        adminToken: 'tok-admin',
      });
      const catalog = createSupplyCatalog({
        catalogId: 'cm-mp-e2e',
        adapter,
        gitRunner: createGitRunner({ resolveTransportUrl: () => bare }),
        clock: () => '2026-12-29T08:00:00.000Z',
      });

      // Option A onboarding installs into Mind Palace via POST /v1/ingest with server-stamped producer.
      const onboarded = await catalog.onboardSource({
        source_id: 'alpha-repo',
        git_url: 'https://github.com/example/alpha-repo.git',
        enabled: true,
        requested_ref: branch,
      });
      assert.equal(onboarded.resolved_commit_sha, sha);
      assert.equal(onboarded.items.length, 1);
      assert.equal(onboarded.items[0].readiness_status, 'ready');
      const alphaId = onboarded.items[0].item.item_id;
      assert.equal(store.getItem(alphaId).producer, 'cm_admin:cm-sync');

      // Seed a RED (conditionally_installed) item and a non-Git rule item directly in Mind Palace.
      store.ingestPacket({
        item_id: 'alpha-repo/skill/broken-red',
        name: 'broken-red',
        description: 'Red post-transfer packet.',
        role: 'skill',
        declared_path: 'packages/skills/does-not-exist',
        provenance: {
          source_kind: 'git',
          source_id: 'alpha-repo',
          source_uri: 'https://github.com/example/alpha-repo.git',
          revision: sha,
          subpath: 'skills/broken',
        },
        manifest: {},
        metadata: { cm_kind: 'skill' },
        producer: 'cm_admin:cm-sync',
      });
      store.ingestPacket({
        item_id: 'local/rule/ignored',
        name: 'ignored-rule',
        role: 'rule',
        declared_path: 'packages/rules/does-not-exist',
        provenance: { source_kind: 'local' },
        manifest: {},
        metadata: {},
      });

      // Add a Mind Palace static dependency relation from alpha -> missing item.
      store.addRelation({
        from_kind: 'item',
        from_id: alphaId,
        to_kind: 'item',
        to_id: 'alpha-repo/skill/broken-red',
        relation_type: 'depends_on',
        evidence_level: 'declared',
        attribution: 'e2e-test',
        producer: 'cm_admin:cm-sync',
      });

      // Surface strictly via reader token: alpha is ready, broken-red stays error, rule is skipped,
      // and alpha receives dependency_missing because its declared relation target is in error state.
      const surface = await catalog.surface();
      assert.deepEqual(validateCatalogSurface(surface).errors, []);
      assert.equal(surface.completeness, 'partial');
      assert.equal(surface.items.length, 2);

      const surfacedAlpha = surface.items.find((e) => e.item.item_id === alphaId);
      const surfacedRed = surface.items.find((e) => e.item.item_id === 'alpha-repo/skill/broken-red');
      assert.equal(surfacedAlpha.readiness_status, 'ready');
      assert.equal(surfacedAlpha.item.dependencies.some((d) => d.coordinate === 'alpha-repo/skill/broken-red'), true);
      assert.equal(surfacedRed.readiness_status, 'error');
      assert.equal(surfacedRed.item.db_binding.binding_state, 'error');
      assert.equal(
        surface.user_action_flags.some(
          (f) => f.flag_code === 'dependency_missing' && f.item_id === alphaId,
        ),
        true,
      );

      // Simulate 503 WRITE_BUSY -> adapter throws DB_UNREACHABLE and surface() degrades cleanly.
      const busyAdapter = createMindPalaceHttpAdapter({
        baseUrl,
        readerToken: 'tok-reader',
        fetchImpl: async () => new Response(JSON.stringify({ error: { code: 'WRITE_BUSY', message: 'busy' } }), { status: 503 }),
      });
      await assert.rejects(
        () => busyAdapter.listBindings(),
        (err) => err instanceof CatalogError && err.code === ERROR_CODES.DB_UNREACHABLE,
      );
      const busyCatalog = createSupplyCatalog({ adapter: busyAdapter });
      const degraded = await busyCatalog.surface();
      assert.equal(degraded.completeness, 'degraded');
      assert.equal(degraded.user_action_flags[0].flag_code, 'db_unreachable');
    } finally {
      await new Promise((r) => server.close(r));
      store.close();
      fs.rmSync(dataRoot, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
);
