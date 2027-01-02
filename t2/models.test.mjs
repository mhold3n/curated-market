import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createSupplyCatalog } from '../lib/supply-catalog/index.mjs';
import { createModels, isModel } from './models.mjs';
import { createStore } from './store.mjs';
import { Refusal } from './t2.mjs';

const COMMIT = 'a'.repeat(40);
const WEIGHTS = crypto.randomBytes(300_000);
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const HOUR = 3_600_000;
const PAGE = 'https://huggingface.co/Qwen/Tiny-GGUF/blob/main/Tiny-Q4_K_M.gguf';

/** Hugging Face, the store and the reasoner, as far as they are asked here. */
function bed(change = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'));
  const world = { down: false, cut: 0, ranges: [], fetched: [], held: new Map(), loaded: new Map(), loads: 0, formats: ['gguf'], sent: WEIGHTS, to: 'https://us.cdn.hf.co/x?key=1', free: 1e15, now: 1e12, storeSays: '', broken: new Set() };
  const file = { rfilename: 'Tiny-Q4_K_M.gguf', size: WEIGHTS.length, lfs: { sha256: sha(WEIGHTS), size: WEIGHTS.length } };
  const about = { sha: COMMIT, gated: false, private: false, cardData: { license: 'apache-2.0' }, gguf: { architecture: 'qwen3', context_length: 40960 }, siblings: [{ rfilename: 'README.md', size: 1 }, file], ...change };
  const web = async (address, { headers = {} } = {}) => {
    const url = new URL(address);
    world.fetched.push(url.href);
    if (url.pathname.startsWith('/api/')) return about.missing ? new Response('{}', { status: 401 }) : Response.json(about);
    if (url.hostname === 'huggingface.co') return new Response(null, { status: 302, headers: { location: world.to } });
    world.ranges.push(headers.range ?? '');
    if (world.status) return new Response('', { status: world.status });
    await world.wait;
    const from = Number(/^bytes=(\d+)-$/.exec(headers.range ?? '')?.[1] ?? 0);
    const rest = world.sent.subarray(from);
    const cut = world.cut;
    world.cut = 0;
    const body = new ReadableStream({
      sent: 0,
      pull(to) {
        if (cut && this.sent >= cut) return to.error(new Error('the line was cut'));
        if (this.sent >= rest.length) return to.close();
        to.enqueue(new Uint8Array(rest.subarray(this.sent, this.sent += 50_000)));
      },
    });
    return new Response(body, { status: headers.range ? 206 : 200 });
  };
  const ask = async (to, action, args) => {
    if (world.down) throw new Error(`no answer from ${to}`);
    if (to === 'models.reasoner') {
      if (action === 'models') return { formats: world.formats, held: [...world.loaded].map(([name, sha256]) => ({ name, sha256 })) };
      if (action === 'unload') return void world.loaded.delete(args.name) ?? {};
      world.loads += 1;
      if (world.refuses) throw new Refusal(world.refuses);
      if (world.cannot) return { name: args.name, cannot: world.cannot };
      return void world.loaded.set(args.name, args.sha256) ?? {};
    }
    if (world.storeSays) throw new Refusal(world.storeSays);
    if (action === 'find') return { found: [...world.held.values()].slice(args.skip, args.skip + args.limit) };
    if (action === 'read' && !args.file) {
      if (!world.about) throw new Refusal('the store has no such item');
      return world.about;
    }
    if (world.broken.has(args.item)) throw new Refusal('it has no file model.gguf');
    if (action === 'read') return { contents: { file: { sha256: world.held.get(args.item).metadata.content_digest.slice(7), bytes: WEIGHTS.length, type: 'x' } } };
    const [key] = Object.keys(args).filter((one) => one.startsWith('file:'));
    world.saved = { key, bytes: fs.readFileSync(args[key]) };
    if (world.saving) await world.saving();
    world.held.set(args.item, { item: args.item, metadata: args.metadata, created_at: '2027-01-01T00:00:00.000Z' });
    return { item: args.item };
  };
  const store = createStore({ ask, give: async (one) => one, work: folder });
  const make = (more) => createModels({ folder, ask, store, web, give: async (one) => one, handed: (reference) => reference, free: () => world.free, now: () => world.now, most: 1e6, ...more });
  return { world, about, folder, store, make, models: make(), left: () => fs.readdirSync(folder) };
}

const add = (models, git_url = PAGE) => models.add({ git_url }, 'op-1');

test('a model is known by its address, whatever the page shows it with', () => {
  for (const one of [PAGE, PAGE.replace('/blob/', '/resolve/'), 'https://huggingface.co/a/b']) assert.equal(isModel(one), true, one);
  for (const one of [undefined, 'https://github.com/a/b', 'https://huggingface.co.evil.example/a/b/blob/main/x.gguf', 'http://huggingface.co/a/b']) assert.equal(isModel(one), false, String(one));
});

test('a model is fetched, kept in the store with where it is from, and loaded', async () => {
  const { models, world, store, left } = bed();
  const said = await add(models);
  assert.deepEqual([said.name, said.bytes, said.licence, said.status], ['tiny-q4_k_m', WEIGHTS.length, 'apache-2.0', 'fetching']);
  assert.equal(world.held.size, 0);
  assert.deepEqual(models.fetching().map(({ name }) => name), ['tiny-q4_k_m']);
  await models.work();
  assert.deepEqual(world.saved, { key: 'file:model.gguf', bytes: WEIGHTS });
  const [{ metadata: { draft } }] = world.held.values();
  assert.equal(draft.source_ref.git_url, 'https://huggingface.co/Qwen/Tiny-GGUF.git');
  assert.deepEqual([draft.kind, draft.source_ref.commit_sha, draft.source_ref.subpath, draft.source_ref.license_spdx], ['model', COMMIT, 'Tiny-Q4_K_M.gguf', 'apache-2.0']);
  assert.deepEqual(draft.spec, { format: 'gguf', sha256: sha(WEIGHTS), bytes: WEIGHTS.length, architecture: 'qwen3', context_length: 40960 });
  assert.deepEqual([...world.loaded], [['tiny-q4_k_m', sha(WEIGHTS)]]);
  assert.deepEqual([models.fetching(), left()], [[], []]);
  const surface = await createSupplyCatalog({ adapter: store }).surface({ kinds: ['model'] });
  assert.deepEqual(surface.items.map(({ item }) => item.item_id), [said.item.replace('package/', '')]);
  await models.work();
  assert.equal(world.loads, 1);
});

test('the fetched version is the one that was looked up, not what the branch became', async () => {
  const { models, world } = bed();
  await add(models);
  await models.work();
  assert.ok(world.fetched.includes(`https://huggingface.co/Qwen/Tiny-GGUF/resolve/${COMMIT}/Tiny-Q4_K_M.gguf`));
});

test('what can not be taken is refused before a byte is fetched', async () => {
  const part = { rfilename: 'x-00001-of-00002.gguf', size: 9, lfs: { sha256: 'b'.repeat(64), size: 9 } };
  for (const [change, address, why] of [
    [{}, 'https://huggingface.co/Qwen/Tiny-GGUF', /one file.*Tiny-Q4_K_M\.gguf/s],
    [{}, PAGE.replace('Tiny-Q4', 'Other'), /has no Other.*Tiny-Q4_K_M\.gguf/s],
    [{}, PAGE.replace('.gguf', '.safetensors'), /GGUF/],
    [{}, 'https://huggingface.co/datasets/a/b/blob/main/x.gguf', /address/],
    [{}, 'https://huggingface.co/Qwen/Tiny-GGUF/blob/main/%2e%2e/x.gguf', /address/],
    [{}, 'https://huggingface.co/Qwen/Tiny-GGUF/blob/main/%E0%A4%A.gguf', /address/],
    [{ gated: 'manual' }, PAGE, /terms/],
    [{ private: true }, PAGE, /public/],
    [{ missing: true }, PAGE, /public/],
    [{ siblings: [part] }, 'https://huggingface.co/Qwen/Tiny-GGUF/blob/main/x-00001-of-00002.gguf', /several/],
    [{ siblings: [{ rfilename: 'Tiny-Q4_K_M.gguf', size: 9 }] }, PAGE, /SHA-256/],
    [{ siblings: [{ rfilename: 'Tiny-Q4_K_M.gguf', size: 2e6, lfs: { sha256: 'b'.repeat(64), size: 2e6 } }] }, PAGE, /MARKET_MODEL_GB/],
  ]) {
    const { models, world } = bed(change);
    await assert.rejects(add(models, address), (problem) => problem instanceof Refusal && why.test(problem.message), address);
    assert.deepEqual([models.fetching(), world.ranges], [[], []]);
  }
  const { models, world } = bed();
  world.free = WEIGHTS.length * 5;
  await assert.rejects(add(models), /room/);
});

test('the name of a model of another repository is not taken over', async () => {
  const { models } = bed();
  await add(models);
  const other = PAGE.replace('Qwen', 'Somebody');
  await assert.rejects(add(models, other), /already/); // on its way
  await models.work();
  await assert.rejects(add(models, other), /already/); // in the store
  assert.equal((await add(models)).status, 'kept');
});

test('a download that was cut off goes on where it was, after a restart too', async () => {
  const { models, make, world } = bed();
  world.cut = 100_000;
  await add(models);
  await models.work();
  assert.equal(world.held.size, 0);
  assert.match(models.fetching()[0].problem, /cut/);
  await make().work();
  assert.deepEqual(world.saved.bytes, WEIGHTS);
  assert.deepEqual(world.ranges, ['', 'bytes=100000-']);
});

test('a download stops when the node is halted, and is no failure', async () => {
  const { make, world } = bed();
  let stop = true;
  const models = make({ held: () => stop && world.ranges.length > 0 }); // once it has begun
  await add(models);
  await models.work();
  assert.deepEqual([world.held.size, models.fetching()[0].problem], [0, undefined]);
  stop = false;
  await models.work();
  assert.equal(world.held.size, 1);
});

test('a file with another hash is never kept, and is given up after three times', async () => {
  const { models, world, left } = bed();
  world.sent = crypto.randomBytes(WEIGHTS.length);
  await add(models);
  for (let i = 0; i < 5; i += 1) await models.work();
  assert.deepEqual([world.held.size, world.ranges.length], [0, 3]);
  assert.match(models.fetching()[0].problem, /hash/);
  assert.equal(models.fetching()[0].status, 'failed');
  assert.equal(left().some((name) => name.endsWith('.part')), false);
  world.sent = WEIGHTS; // adding it again starts again
  await add(models);
  await models.work();
  assert.equal(world.held.size, 1);
});

test('a file that is longer than it was said to be is stopped', async () => {
  const { models, world, folder } = bed();
  world.sent = Buffer.concat([WEIGHTS, WEIGHTS]);
  await add(models);
  await models.work();
  assert.equal(world.held.size, 0);
  assert.match(models.fetching()[0].problem, /longer/);
  assert.equal(fs.readdirSync(folder).some((name) => name.endsWith('.part')), false);
});

test('it follows Hugging Face only to its own download hosts', async () => {
  for (const to of ['https://evil.example/x', 'http://us.cdn.hf.co/x', 'https://nats:4222/x', 'https://hf.co.evil.example/x']) {
    const { models, world } = bed();
    world.to = to;
    await add(models);
    await models.work();
    assert.deepEqual([world.ranges, world.held.size], [[], 0], to);
    assert.match(models.fetching()[0].problem, /may not/);
  }
});

test('the server has what the store has: a retired model is taken away, and a lost one is loaded again', async () => {
  const { models, world } = bed();
  await add(models);
  await models.work();
  world.loaded.clear();
  await models.work();
  assert.equal(world.loaded.size, 1);
  world.loaded.set('stray', '');
  await models.work();
  assert.deepEqual([...world.loaded.keys()], ['tiny-q4_k_m']);
  world.held.clear();
  await models.work();
  assert.equal(world.loaded.size, 0);
});

test('if the store does not answer, nothing is taken away', async () => {
  const { world, folder, store, make } = bed();
  world.loaded.set('tiny', 'b'.repeat(64));
  const models = make({ store: { ...store, listBindings: async () => { throw new Error('no answer'); } } });
  await models.work();
  assert.equal(world.loaded.size, 1);
  fs.rmSync(folder, { recursive: true });
});

test('what the server can not load stays in the store, with the reason, and is not handed over again each minute', async () => {
  const { models, world } = bed();
  world.cannot = 'unknown architecture';
  await add(models);
  await models.work();
  world.now += 30 * 86_400_000;
  await models.work();
  assert.deepEqual([world.loads, world.held.size], [1, 1]);
  assert.deepEqual(models.notLoaded(), [{ name: 'tiny-q4_k_m', why: 'unknown architecture' }]);
  world.cannot = '';
  assert.equal((await add(models)).status, 'kept'); // adding it again is how Max has it tried once more
  await models.work();
  assert.equal(world.loaded.size, 1);
  const other = bed();
  other.world.formats = ['safetensors'];
  await add(other.models);
  await other.models.work();
  assert.equal(other.world.loads, 0);
  assert.match(other.models.notLoaded()[0].why, /gguf/);
});

test('a store that is away does not cost a download', async () => {
  const { models, world } = bed();
  await add(models);
  world.down = true;
  for (let i = 0; i < 5; i += 1) await models.work();
  assert.equal(models.fetching()[0].status, 'fetching');
  world.down = false;
  for (const said of ['halted', 'the store does not answer', 'busy']) {
    world.storeSays = said;
    for (let i = 0; i < 5; i += 1) { world.now += HOUR; await models.work(); }
    assert.deepEqual([models.fetching()[0].status, models.fetching()[0].done], ['fetching', WEIGHTS.length], said);
  }
  world.storeSays = '';
  world.now += HOUR;
  await models.work();
  assert.deepEqual([world.held.size, world.ranges.length], [1, 1]);
});

test('what fails again and again is tried less and less often', async () => {
  const { models, world } = bed();
  world.status = 403;
  await add(models);
  for (let i = 0; i < 24 * 60; i += 1) { world.now += 60_000; await models.work(); }
  assert.ok(world.ranges.length > 20 && world.ranges.length < 35, `${world.ranges.length} times in a day`);
  world.status = 0;
  world.now += HOUR;
  await models.work();
  world.refuses = 'no room to hand over a file';
  world.loaded.clear();
  world.loads = 0;
  for (let i = 0; i < 24 * 60; i += 1) { world.now += 60_000; await models.work(); }
  assert.ok(world.loads > 3 && world.loads < 12, `${world.loads} loads in a day`);
  world.refuses = '';
  world.now += 24 * HOUR;
  await models.work();
  assert.equal(world.loaded.size, 1);
});

test('a refused request does not cost the part that is here', async () => {
  const { models, world } = bed();
  world.cut = 100_000;
  await add(models);
  await models.work();
  world.status = 403;
  for (let i = 0; i < 5; i += 1) { world.now += HOUR; await models.work(); }
  assert.deepEqual([models.fetching()[0].done, models.fetching()[0].status], [100_000, 'fetching']);
});

test('a retired or forgotten model is not downloaded in vain', async () => {
  const { models, world } = bed();
  world.about = { retired_at: 'x', forgotten_at: null };
  await assert.rejects(add(models), /retire.*"retired":false/);
  world.about = { retired_at: 'x', forgotten_at: 'x' };
  await assert.rejects(add(models), /forgotten/);
  world.about = { retired_at: null, forgotten_at: null };
  assert.equal((await add(models)).status, 'fetching');
});

test('a newer version that is added while the older one is saved comes too', async () => {
  const { models, world, about } = bed();
  const newer = Buffer.from(WEIGHTS).reverse();
  await add(models);
  world.saving = async () => {
    world.saving = null;
    Object.assign(about.siblings[1].lfs, { sha256: sha(newer) });
    await models.add({ git_url: PAGE }, 'op-2');
    world.sent = newer;
  };
  await models.work();
  assert.equal(models.fetching().length, 1);
  await models.work();
  assert.deepEqual([models.fetching(), [...world.loaded.values()]], [[], [sha(newer)]]);
});

test('one broken model does not keep the others from the server, and is named', async () => {
  const { models, world } = bed();
  await add(models);
  await models.work();
  const [first] = world.held.values();
  const other = structuredClone(first);
  other.item = other.item.replace('tiny', 'broken');
  Object.assign(other.metadata.draft, { name: 'broken', item_id: other.metadata.draft.item_id.replace('tiny', 'broken') });
  world.held = new Map([[other.item, other], [first.item, first]]);
  world.broken.add(other.item);
  world.loaded.clear();
  await models.work();
  assert.deepEqual([[...world.loaded.keys()], models.notLoaded()], [['tiny-q4_k_m'], [{ name: 'broken', why: 'it has no file model.gguf' }]]);
});

test('two models of one name do not push each other out', async () => {
  const { models, world } = bed();
  await add(models);
  await models.work();
  const [first] = world.held.values();
  const other = structuredClone(first);
  other.item = other.item.replace('qwen', 'zebra');
  Object.assign(other.metadata, { content_digest: `sha256:${'b'.repeat(64)}` });
  Object.assign(other.metadata.draft.spec, { sha256: 'b'.repeat(64) });
  world.held.set(other.item, other);
  const before = world.loads;
  for (let i = 0; i < 4; i += 1) await models.work();
  assert.equal(world.loads, before);
  assert.match(models.notLoaded()[0].why, /same name/);
});

test('while one model is downloaded, a retired one is taken away', async () => {
  const { models, world } = bed();
  world.loaded.set('old', 'b'.repeat(64));
  let go;
  world.wait = new Promise((done) => { go = done; });
  await add(models);
  const long = models.work();
  while (!world.ranges.length) await new Promise(setImmediate);
  world.loaded.set('older', 'b'.repeat(64));
  await models.work();
  assert.equal(world.loaded.size, 0);
  go();
  await long;
  assert.equal(world.held.size, 1);
});

test('models that wait for their download count against the room that is left', async () => {
  const { models, world } = bed({ siblings: ['One.gguf', 'Two.gguf'].map((rfilename) => ({ rfilename, size: 1000, lfs: { sha256: 'b'.repeat(64), size: 1000 } })) });
  world.free = 11_000;
  await add(models, PAGE.replace('Tiny-Q4_K_M', 'One'));
  await assert.rejects(add(models, PAGE.replace('Tiny-Q4_K_M', 'Two')), /room/);
});
