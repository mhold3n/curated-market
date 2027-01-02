import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createSupplyCatalog } from '../lib/supply-catalog/index.mjs';
import { createGit } from './git.mjs';
import { createStore } from './store.mjs';

const URL = 'https://example.com/someone/tools.git';
const git = (at, ...args) => execFileSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

function bed() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'market-'));
  const repository = path.join(top, 'tools');
  const skill = path.join(repository, 'skills', 'gears');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: gears\ndescription: Sizes gears.\n---\nCount the teeth.\n');
  git(top, 'init', '-q', repository);
  git(repository, 'add', '-A');
  git(repository, 'commit', '-qm', 'one');
  const held = new Map();
  const saves = [];
  const asked = [];
  const ask = async (_to, action, args, { operation } = {}) => {
    if (bed.down) throw new Error('the store does not answer');
    asked.push(action);
    if (action === 'find') return { found: [...held.values()].slice(args.skip, args.skip + args.limit) };
    saves.push({ operation, args });
    held.set(args.item, { item: args.item, metadata: args.metadata, created_at: '2027-01-01T00:00:00.000Z' });
    return { item: args.item };
  };
  const store = createStore({ ask, give: async (file) => ({ bytes: fs.statSync(file).size }), work: top });
  const catalog = createSupplyCatalog({ adapter: store, gitRunner: createGit({ home: top, protocol: 'file', seconds: 60, resolveTransportUrl: () => repository }) });
  const add = (operation = 'op-1') => catalog.onboardSource({ source_id: 'tools', git_url: URL, enabled: true, submitted_by: operation, submitted_at: new Date().toISOString() });
  return { asked, repository, skill, held, saves, catalog, store, add };
}

test('a package of a repository is in the store, with its text and files, and on the list', async () => {
  const { add, saves, catalog } = bed();
  const { items } = await add();
  assert.deepEqual(items.map(({ item }) => item.item_id), ['tools/skill/gears']);
  const [{ args }] = saves;
  assert.equal(args.item, 'package/tools/skill/gears');
  assert.match(args.text, /Count the teeth/);
  assert.ok(args['file:package.tar'].bytes > 0);
  const surface = await catalog.surface();
  assert.equal(surface.completeness === 'degraded', false, JSON.stringify(surface.diagnostics));
  assert.equal(surface.items.length, 1);
});

test('the same again makes nothing new, and a new commit makes a new version', async () => {
  const { add, saves, repository, skill } = bed();
  await add();
  await add();
  await add('op-2');
  assert.equal(saves.length, 1);
  fs.appendFileSync(path.join(skill, 'SKILL.md'), 'Twice.\n');
  git(repository, 'commit', '-qam', 'two');
  await add('op-2');
  assert.equal(saves.length, 2);
  assert.notEqual(saves[0].operation, saves[1].operation);
});

test('a store that is down is said, and a package is not taken from outside its repository', async () => {
  const { add, store } = bed();
  bed.down = true;
  await assert.rejects(add(), /does not answer/);
  bed.down = false;
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'market-out-'));
  await assert.rejects(store.install({ item: { item_id: 'a/skill/b', source_ref: { subpath: '../..' } }, source_snapshot_path_or_ref: top, requested_by: 'x' }), /has no/);
});

test('one package that is wrong keeps all of them out', async () => {
  const { add, saves, repository } = bed();
  for (const wrong of [{ kind: 'runtime', slug: 'zz', name: 'zz', description: 'x', subpath: '.', spec: { nothing: 1 } },
    { kind: 'skill', slug: 'gone', name: 'gone', description: 'x', subpath: 'not/there', spec: { entrypoint: 'SKILL.md' } }]) {
    fs.writeFileSync(path.join(repository, 'curated-market.json'), JSON.stringify({ items: [wrong] }));
    git(repository, 'add', '-A');
    git(repository, 'commit', '-qm', 'wrong');
    await assert.rejects(add(), (problem) => problem.name === 'CatalogError', JSON.stringify(wrong));
    assert.equal(saves.length, 0);
  }
});

test('many packages are saved after one look at the list, and asking again asks for the same', async () => {
  const { add, saves, asked, held, repository } = bed();
  for (let i = 0; i < 17; i += 1) {
    fs.mkdirSync(path.join(repository, 'skills', `s${i}`));
    fs.writeFileSync(path.join(repository, 'skills', `s${i}`, 'SKILL.md'), `---\nname: s${i}\ndescription: One of many.\n---\n`);
  }
  git(repository, 'add', '-A');
  git(repository, 'commit', '-qm', 'many');
  await add();
  assert.equal(saves.length, 18);
  assert.equal(asked.filter((action) => action === 'find').length, 1);
  const first = JSON.stringify(saves[0]);
  held.clear(); // its answer was lost
  saves.length = 0;
  await add();
  assert.equal(JSON.stringify(saves[0]), first);
});
