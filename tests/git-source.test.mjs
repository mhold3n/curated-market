import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  assertAllowedGitUrl,
  CatalogError,
  createGitRunner,
  deriveSourceIdFromGitUrl,
  ERROR_CODES,
  isAllowedGitUrl,
} from '../lib/supply-catalog/index.mjs';

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-git-test-'));
  const bare = path.join(dir, 'origin.git');
  const work = path.join(dir, 'work');
  execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' });
  execFileSync('git', ['clone', bare, work], { stdio: 'ignore' });
  execFileSync('git', ['-C', work, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', work, 'config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(work, 'skills/demo'), { recursive: true });
  fs.writeFileSync(
    path.join(work, 'skills/demo/SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill.\n---\n# Demo\n',
  );
  execFileSync('git', ['-C', work, 'add', '.']);
  execFileSync('git', ['-C', work, 'commit', '-m', 'init'], { stdio: 'ignore' });
  const branch = execFileSync('git', ['-C', work, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', work, 'push', '-u', 'origin', branch], { stdio: 'ignore' });
  const sha = execFileSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  return { dir, bare, branch, sha };
}

test('isAllowedGitUrl and deriveSourceIdFromGitUrl handle valid and invalid URLs', () => {
  assert.equal(isAllowedGitUrl('https://github.com/obra/superpowers.git'), true);
  assert.equal(isAllowedGitUrl('https://github.com/obra/superpowers'), true);
  assert.equal(isAllowedGitUrl('git@github.com:mhold3n/curated-market.git'), true);
  assert.equal(isAllowedGitUrl('ssh://git@github.com/mhold3n/curated-market.git'), true);
  assert.equal(isAllowedGitUrl('npm:ctx7@0.5.4'), false);
  assert.equal(isAllowedGitUrl('file:///tmp/repo.git'), false);
  assert.equal(deriveSourceIdFromGitUrl('https://github.com/Obra/SuperPowers.git'), 'superpowers');

  assert.throws(
    () => assertAllowedGitUrl('uv:serena-agent==1.5.3'),
    (err) => err instanceof CatalogError && err.code === ERROR_CODES.WHITELIST_INVALID_URL,
  );
});

test('createGitRunner resolves immutable commit SHA and fetches tree from real git repo', async () => {
  const { dir, bare, branch, sha } = makeTempGitRepo();
  try {
    const runner = createGitRunner({ resolveTransportUrl: () => bare });
    const entry = {
      source_id: 'demo-repo',
      git_url: 'https://github.com/example/demo-repo.git',
      enabled: true,
      requested_ref: branch,
    };
    const resolved = await runner.resolveCommit(entry);
    assert.equal(resolved, sha);

    const fetched = await runner.fetchTree(entry, resolved);
    try {
      assert.equal(fs.existsSync(path.join(fetched.treeDir, 'skills/demo/SKILL.md')), true);
      assert.match(fetched.gitTreeSha, /^[0-9a-f]{40}$/);
    } finally {
      fetched.cleanup();
    }
    assert.equal(fs.existsSync(fetched.treeDir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createGitRunner returns SOURCE_UNREACHABLE on missing ref', async () => {
  const { dir, bare } = makeTempGitRepo();
  try {
    const runner = createGitRunner({ resolveTransportUrl: () => bare });
    await assert.rejects(
      () =>
        runner.resolveCommit({
          source_id: 'demo-repo',
          git_url: 'https://github.com/example/demo-repo.git',
          enabled: true,
          requested_ref: 'does-not-exist',
        }),
      (err) => err instanceof CatalogError && err.code === ERROR_CODES.SOURCE_UNREACHABLE,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
