/** Models from Hugging Face: looked up, downloaded, kept in the store, and handed from there to the server that loads them. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { validateCatalogItem } from '../lib/supply-catalog/index.mjs';
import { sourceOf } from './hosts.mjs';
import { itemOf } from './store.mjs';
import { Refusal } from './t2.mjs';

const SITE = 'https://huggingface.co';
const STORE = 'store.mind-palace';
const SERVER = 'models.reasoner';
const LONG = 30 * 60_000; // a large file is copied and hashed before the answer
const TRIES = 3;
const COPIES = 6; // of one file, until what was handed over is removed an hour later
const MINUTE = 60_000;
/** What failed is tried again after twice as long each time: each try may copy the whole file. */
const later = (times, first, most) => Math.min(first * 2 ** (times - 1), most) * MINUTE;
const GB = 1e9;

export function isModel(address) {
  try {
    return new URL(address).origin === SITE;
  } catch {
    return false;
  }
}

/** { repo, ref, file } of a page of Hugging Face. Without a file it is a whole repository. */
function placeOf(address) {
  const wrong = new Refusal(`give the address of a model's file, such as ${SITE}/OWNER/NAME/blob/main/FILE.gguf`);
  const url = new URL(address);
  let parts;
  try {
    parts = url.pathname.replace(/\/+$/, '').slice(1).split('/').map(decodeURIComponent);
  } catch {
    throw wrong;
  }
  const [owner, name, view, ref, ...file] = parts;
  if (url.username || url.password || ![owner, name].every((one) => /^\w[\w.-]*$/.test(one ?? ''))) throw wrong;
  const repo = `${owner}/${name.replace(/\.git$/, '')}`;
  if (parts.length === 2) return { repo, ref: 'main' };
  if (!['blob', 'resolve'].includes(view) || !ref || !file.length || !file.every((one) => /^[^/\\\p{Cc}]+$/u.test(one) && !/^\.+$/.test(one))) throw wrong;
  return { repo, ref, file: file.join('/') };
}

export const repositoryOf = (address) => `${SITE}/${placeOf(address).repo}.git`;
const encoded = (file) => file.split('/').map(encodeURIComponent).join('/');
/** Is as the server knows it: `local:NAME`. */
const nameOf = (file) => file.split('/').pop().replace(/\.gguf$/i, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '');

class Halted extends Error {}
/** The file is not what was promised: it is thrown away, and fetched a few times only. */
class Wrong extends Error {}

/**
 * `folder` outlives the program: what is wanted, and the part that is here. `handed(reference)` is a file that the store
 * handed over, ready to be handed on. `web` is fetch.
 */
export function createModels({ folder, ask, store, give, handed, web = fetch, held = () => false, now = Date.now, free, most }) {
  const at = (name, kind) => path.join(folder, `${name}.${kind}`);
  const refused = new Map(); // by item: { name, sha256, why, times, next }
  let mismatched = [];
  let trouble = '';
  let downloading = false;
  let levelling = null;

  const wanted = () => fs.readdirSync(folder).filter((file) => file.endsWith('.json')).sort().map((file) => JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8')));
  function note(one) {
    fs.writeFileSync(at(one.name, 'new'), JSON.stringify(one));
    fs.renameSync(at(one.name, 'new'), at(one.name, 'json'));
  }

  async function lookUp({ repo, ref, file }) {
    let answer;
    let about;
    try {
      answer = await web(`${SITE}/api/models/${repo}/revision/${encodeURIComponent(ref)}?blobs=true`, { redirect: 'error', signal: AbortSignal.timeout(12_000) });
      about = answer.ok ? await answer.json() : {};
    } catch (problem) {
      throw new Refusal(`Hugging Face does not answer: ${problem.message}`);
    }
    if ([401, 403, 404].includes(answer.status) || about.private) throw new Refusal(`Hugging Face has no public model ${repo} at ${ref}`);
    if (!answer.ok) throw new Refusal(`Hugging Face does not answer: status ${answer.status}`);
    if (about.gated) throw new Refusal(`${repo} is only for those who accept its terms there, and the market has no account`);
    const files = (about.siblings ?? []).filter((one) => /\.gguf$/i.test(one.rfilename));
    const names = files.map((one) => one.rfilename).slice(0, 30).join(', ') || 'none';
    if (!file) throw new Refusal(`give the address of one file. Its GGUF files are: ${names}`);
    const found = files.find((one) => one.rfilename === file);
    if (!found) throw new Refusal(`${repo} has no ${file}. Its GGUF files are: ${names}`);
    const sha256 = found.lfs?.sha256;
    const bytes = found.lfs?.size;
    if (!/^[0-9a-f]{64}$/.test(sha256 ?? '') || !(Number.isSafeInteger(bytes) && bytes > 0) || !/^[0-9a-f]{40}$/.test(about.sha ?? '')) throw new Refusal('Hugging Face gives no SHA-256 or version for it, so it could not be checked');
    const licence = [about.cardData?.license].flat()[0];
    return { commit: about.sha, sha256, bytes, licence: typeof licence === 'string' && licence ? licence.slice(0, 100) : 'not stated', gguf: about.gguf ?? {} };
  }

  async function add({ git_url }, operation) {
    const place = placeOf(git_url);
    const { repo, file } = place;
    if (file && !/\.gguf$/i.test(file)) throw new Refusal('only models in the format GGUF are taken for now');
    if (/-\d+-of-\d+\.gguf$/i.test(file ?? '')) throw new Refusal('a model in several files is not taken');
    const { commit, sha256, bytes, licence, gguf } = await lookUp(place);
    const name = nameOf(file);
    if (!name || name.length > 80) throw new Refusal('its file name is not usable as the name of a model');
    if (!(bytes <= most)) throw new Refusal(`it has ${(bytes / GB).toFixed(1)} GB, and MARKET_MODEL_GB allows ${most / GB}`);
    const source = `${SITE}/${repo}.git`;
    const source_id = sourceOf(source);
    const draft = {
      schema_version: '2.0.0', item_id: `${source_id}/model/${name}`, kind: 'model', name, availability_scope: 'any',
      description: `A model of ${repo} on Hugging Face, ${(bytes / GB).toFixed(1)} GB, licence: ${licence}`,
      source_ref: { source_id, git_url: source, commit_sha: commit, subpath: file, license_spdx: licence },
      spec: {
        format: 'gguf', sha256, bytes, ...(typeof gguf.architecture === 'string' && gguf.architecture && { architecture: gguf.architecture.slice(0, 100) }),
        ...(Number.isSafeInteger(gguf.context_length) && gguf.context_length > 0 && { context_length: gguf.context_length }),
      },
      dependencies: [], readiness_probe: { probe_id: `store-${name}`, method: 'db_integrity', target: name, side_effect_free: true },
    };
    const checked = validateCatalogItem({ ...draft, db_binding: { db_id: store.describe().db_id, db_address: draft.item_id, binding_state: 'bound' } });
    if (!checked.valid) throw new Refusal(`it does not fit the catalog: ${checked.errors.join('; ')}`);

    const said = { item: itemOf(draft.item_id), name, bytes, licence };
    let kept;
    try {
      kept = await models();
    } catch (problem) {
      throw new Refusal(`Mind Palace does not answer, and nothing was added: ${problem.message}`);
    }
    const waiting = wanted();
    const others = [...kept, ...waiting.map((one) => one.draft)].filter((one) => one.name === name);
    const other = others.find((one) => one.source_ref.git_url !== source || one.source_ref.subpath !== file);
    if (other) throw new Refusal(`there is already a model ${name}, from ${other.source_ref.git_url}, ${other.source_ref.subpath}`);
    if (kept.some((one) => one.name === name && one.spec.sha256 === sha256)) {
      refused.delete(said.item); // so the server is given it once more
      return { ...said, status: 'kept' };
    }
    // The store would take it, and leave it out of every list.
    const there = await ask(STORE, 'read', { item: said.item, fields: ['retired_at', 'forgotten_at'] }, { timeout: 10_000 }).catch((problem) => {
      if (problem instanceof Refusal) return {}; // there is none
      throw new Refusal(`Mind Palace does not answer, and nothing was added: ${problem.message}`);
    });
    if (there.forgotten_at) throw new Refusal('Max had this model forgotten, and the store never takes it again under this name');
    if (there.retired_at) throw new Refusal(`Max retired this model. Bring it back first: ./aul.sh ask mind-palace retire '{"item":"${said.item}","retired":false}'`);
    const before = waiting.find((one) => one.name === name);
    if (before?.draft.spec.sha256 !== sha256) fs.rmSync(at(name, 'part'), { force: true });
    const needed = COPIES * waiting.filter((one) => one.name !== name).reduce((sum, one) => sum + one.draft.spec.bytes, bytes);
    if (free() < needed) throw new Refusal(`there is no room: with what is still on its way, it needs ${(needed / GB).toFixed(1)} GB free for an hour`);
    note({ name, draft, operation, tries: 0 });
    return { ...said, status: 'fetching' };
  }

  const models = () => store.listBindings({ kind: 'model' });
  const here = (name) => (fs.existsSync(at(name, 'part')) ? fs.statSync(at(name, 'part')).size : 0);

  async function download({ name, draft: { source_ref, spec } }) {
    const part = at(name, 'part');
    if (here(name) < spec.bytes) {
      let address = `${source_ref.git_url.slice(0, -4)}/resolve/${source_ref.commit_sha}/${encoded(source_ref.subpath)}`;
      const headers = here(name) ? { range: `bytes=${here(name)}-` } : {};
      const stop = new AbortController();
      try {
        let answer;
        for (let hop = 0; ; hop += 1) {
          answer = await web(address, { headers, redirect: 'manual', signal: stop.signal });
          const to = answer.headers.get('location');
          if (answer.status < 300 || answer.status > 399 || !to) break;
          const next = new URL(to, address);
          if (hop === 5 || next.protocol !== 'https:' || next.port || !(next.hostname === 'huggingface.co' || next.hostname.endsWith('.hf.co'))) throw new Error(`Hugging Face sent it on to ${next.host}, where it may not go`);
          address = next.href;
        }
        if (answer.status >= 400 && answer.status < 500 && answer.status !== 429) throw new Error(`the download was refused: status ${answer.status}`);
        if (![200, 206].includes(answer.status)) throw new Error(`the download failed: status ${answer.status}`);
        const to = await fs.promises.open(part, answer.status === 206 ? 'a' : 'w');
        try {
          for await (const piece of answer.body) {
            if (held()) throw new Halted();
            await to.writeFile(piece);
            if ((await to.stat()).size > spec.bytes) throw new Wrong('the file is longer than it was said to be');
          }
        } finally {
          await to.close();
        }
      } finally {
        stop.abort();
      }
      if (here(name) < spec.bytes) throw new Error('the line was cut');
    }
    const hash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(part, { highWaterMark: 1024 ** 2 }), hash);
    if (hash.digest('hex') !== spec.sha256) throw new Wrong('the file has another hash than it was said to have');
  }

  async function keep({ name, draft, operation }) {
    await ask(STORE, 'save', {
      item: itemOf(draft.item_id), name, description: draft.description, role: 'record', type: 'package', text: draft.description,
      metadata: { draft, content_digest: `sha256:${draft.spec.sha256}` }, 'file:model.gguf': await give(at(name, 'part')),
    }, { timeout: LONG, operation: crypto.createHash('sha256').update(JSON.stringify([operation, draft.item_id, draft.spec.sha256])).digest('hex').slice(0, 32) });
  }

  async function bring(one) {
    const before = here(one.name);
    /** Its note, unless Max has added another version meanwhile. */
    const current = () => wanted().find(({ name, draft }) => name === one.name && draft.spec.sha256 === one.draft.spec.sha256);
    const drop = (kind) => fs.rmSync(at(one.name, kind), { force: true });
    try {
      await download(one);
      await models(); // the file is not copied for a store that doesn't answer
      await keep(one);
      if (current()) drop('json');
      drop('part');
    } catch (problem) {
      const noted = current();
      if (!noted) return drop('part'); // it is of the older version
      if (problem instanceof Halted) return;
      if (problem instanceof Wrong) drop('part');
      const tries = noted.tries + (problem instanceof Wrong ? 1 : 0);
      const times = here(one.name) > before || problem instanceof Wrong ? 0 : (noted.times ?? 0) + 1;
      note({ ...noted, tries, times, next: times && now() + later(times, 1, 60), problem: [problem.message, problem.cause?.message].filter(Boolean).join(': ').slice(0, 300) });
    }
  }

  async function hand({ name, spec: { format, sha256 }, db_address: item }) {
    const { contents } = await ask(STORE, 'read', { item, file: `model.${format}` }, { timeout: LONG });
    if (contents?.file?.sha256 !== sha256) throw new Refusal('the store gave another file for it');
    // A new ID each time: it may have been loaded, and taken away, before.
    return ask(SERVER, 'load', { name, sha256, format, file: handed(contents) }, { operation: crypto.randomUUID(), timeout: LONG });
  }

  /** The server has what the store has. Nothing is taken away unless the store answers. */
  async function level() {
    const kept = (await models()).sort((a, b) => (a.db_address < b.db_address ? -1 : 1));
    const { held: loaded, formats } = await ask(SERVER, 'models');
    for (const { name } of loaded.filter((one) => !kept.some(({ name: other }) => other === one.name))) {
      await ask(SERVER, 'unload', { name }, { operation: crypto.randomUUID(), timeout: 60_000 });
    }
    for (const [item, { sha256 }] of refused) if (!kept.some((one) => one.db_address === item && one.spec.sha256 === sha256)) refused.delete(item);
    const first = (one) => kept.find(({ name }) => name === one.name) === one;
    mismatched = kept.flatMap((one) => {
      if (!first(one)) return [{ name: one.name, why: `${kept.find(({ name }) => name === one.name).db_address} has the same name` }];
      return formats.includes(one.spec.format) ? [] : [{ name: one.name, why: `the server loads ${formats.join(' and ')}, and not ${one.spec.format}` }];
    });
    for (const one of kept) {
      const { name, spec: { format, sha256 }, db_address: item } = one;
      const before = refused.get(item);
      if (held()) return;
      if (!first(one) || !formats.includes(format) || before?.next > now() || loaded.some((other) => other.name === name && other.sha256 === sha256)) continue;
      const failed = (why, times) => refused.set(item, { name, sha256, why, times, next: times ? now() + later(times, 5, 1440) : Infinity });
      try {
        const { cannot } = await hand(one) ?? {};
        if (cannot) failed(cannot, 0); // it would say the same again
        else refused.delete(item);
      } catch (problem) {
        failed(problem.message, (before?.times ?? 0) + 1);
        if (!(problem instanceof Refusal)) throw problem; // no answer: the next one would wait as long
      }
    }
  }

  async function levelNow() {
    try {
      if (!held()) await level();
      trouble = '';
    } catch (problem) {
      trouble = problem.message;
    }
  }
  const levelled = () => (levelling ??= levelNow().finally(() => { levelling = null; }));

  return {
    add,
    fetching: () => wanted().map(({ name, draft, tries, problem }) => ({ name, item: itemOf(draft.item_id), status: tries >= TRIES ? 'failed' : 'fetching', bytes: draft.spec.bytes, done: here(name), ...(problem && { problem }) })),
    notLoaded: () => [...mismatched, ...[...refused.values()].map(({ name, why }) => ({ name, why }))],
    trouble: () => trouble,
    /** One round: what the server lacks, then what is still to be fetched. During a long download, other rounds level only. */
    async work() {
      await levelled();
      if (downloading) return;
      downloading = true;
      try {
        for (const { name } of wanted()) {
          const one = wanted().find((other) => other.name === name); // as it is now: a download before it may have taken hours
          if (!one || held() || one.tries >= TRIES || one.next > now()) continue;
          await bring(one);
          await levelled();
        }
      } finally {
        downloading = false;
      }
    },
  };
}
