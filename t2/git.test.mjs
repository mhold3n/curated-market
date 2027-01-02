import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { inspectSourceTree } from '../lib/supply-catalog/index.mjs';
import { createGit } from './git.mjs';

const entry = { source_id: 'tools', git_url: 'https://example.com/someone/tools.git' };

function bed(fill) {
  const at = fs.mkdtempSync(path.join(os.tmpdir(), 'git-'));
  const git = (...args) => execFileSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(at, 'SKILL.md'), '---\nname: gears\ndescription: Sizes gears.\n---\n');
  fill(at);
  git('add', '-A');
  git('commit', '-qm', 'one');
  return async (more) => {
    const runner = createGit({ home: os.tmpdir(), protocol: 'file', resolveTransportUrl: () => at, ...more });
    return runner.fetchTree(entry, await runner.resolveCommit(entry));
  };
}

test('a repository that is too large is refused before it is on disk', async () => {
  const zeros = bed((at) => fs.writeFileSync(path.join(at, 'zeros'), Buffer.alloc(3 * 1024 ** 2))); // a few kilobytes on their way
  await assert.rejects(zeros({ most: 1024 ** 2 }), /at most .* 1 MB/);
  const noise = bed((at) => fs.writeFileSync(path.join(at, 'noise'), crypto.randomBytes(3 * 1024 ** 2)));
  await assert.rejects(noise({ most: 1024 ** 2 }), /Failed to fetch/);
  const many = bed((at) => { for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(at, `f${i}`), ''); });
  await assert.rejects(many({ files: 3 }), /6 files/);
  (await many({})).cleanup();
});

test('all that Git does for one repository has one end', async () => {
  await assert.rejects(bed(() => {})({ seconds: 0 }), /longer than 0 seconds/);
});

test('a licence that is a link to an endless file is not read', { timeout: 10_000 }, async () => {
  const { treeDir, cleanup } = await bed((at) => fs.symlinkSync('/dev/zero', path.join(at, 'LICENSE')))({});
  const [item] = inspectSourceTree({ sourceEntry: entry, commitSha: 'a'.repeat(40), treeDir });
  assert.equal(item.source_ref.license_spdx, undefined);
  cleanup();
});
