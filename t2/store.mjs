/** The catalog's adapter for Mind Palace on T2. A package is one item: its entry in the catalog, its text and its files. */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';

import { CatalogError, ERROR_CODES, createMindPalaceWiringConfig } from '../lib/supply-catalog/index.mjs';

const run = promisify(execFile);
const STORE = 'store.mind-palace';
const PAGE = 500;
const MOST = 200; // packages of one repository
const TEXTS = ['SKILL.md', 'README.md', 'readme.md'];

export const itemOf = (id) => `package/${id}`;

export function wiring() {
  const config = createMindPalaceWiringConfig({ displayName: 'Mind Palace, asked through T2' });
  config.connector = { kind: 'http_api', adapter_module: './t2/store.mjs', connection_ref: STORE };
  config.addressing = { db_address_template: 'package/{item_id}', content_uri_template: 'mind-palace://mind-palace/items/{encoded_item_id}' };
  return config;
}

/** `ask(target, action, args, { operation })` as in T2's client. `give(path)` hands a file to the store. */
export function createStore({ ask, give, work }) {
  const config = wiring();

  function binding(held) {
    const { draft, content_digest } = held.metadata;
    const bound_at = held.created_at;
    const uri = `mind-palace://mind-palace/items/${encodeURIComponent(held.item)}`;
    const about = {
      db_id: config.db_id, item_id: draft.item_id, kind: draft.kind, name: draft.name, description: draft.description,
      availability_scope: draft.availability_scope, source_ref: draft.source_ref, spec: draft.spec, dependencies: draft.dependencies ?? [],
      readiness_probe: draft.readiness_probe, ...(draft.routing_hints ? { routing_hints: draft.routing_hints } : {}),
      db_address: held.item, content_uri: uri, bound_commit_sha: draft.source_ref.commit_sha, binding_state: 'bound', content_digest, bound_at,
    };
    const mapped = Object.fromEntries(Object.entries({
      kind: about.kind, source_ref: about.source_ref, availability_scope: about.availability_scope, spec: about.spec, content_uri: uri,
      binding_state: 'bound', content_digest, bound_at, dependencies: about.dependencies, readiness_probe: about.readiness_probe, routing_hints: about.routing_hints,
    }).filter(([, value]) => value !== undefined).map(([key, value]) => [`cm_${key}`, value]));
    return { ...about, raw_record: { item_id: draft.item_id, name: draft.name, description: draft.description, declared_path: held.item, ...mapped } };
  }

  let known = null; // while one repository is added, by item

  async function listBindings(filter = {}) {
    const all = [];
    for (let skip = 0; ; skip += PAGE) {
      const { found } = await ask(STORE, 'find', { type: 'package', full: true, limit: PAGE, skip, fields: ['item', 'metadata', 'created_at'] }, { timeout: 10_000 }); // whoever asks here waits 30 s, and is told why
      all.push(...found.filter((held) => held.metadata?.draft).map(binding));
      if (found.length < PAGE) break;
    }
    return all.filter((one) => (!filter.kind || one.kind === filter.kind) && (!filter.source_id || one.source_ref.source_id === filter.source_id)
      && (!filter.item_id || one.item_id === filter.item_id));
  }

  /** One file, the same for the same contents. */
  async function pack(folder, to) {
    const one = fs.statSync(folder).isFile();
    await run('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner', '--exclude=.git', '-cf', to,
      '-C', one ? path.dirname(folder) : folder, one ? path.basename(folder) : '.']);
    const hash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(to), hash);
    return `sha256:${hash.digest('hex')}`;
  }

  /** The folder or file of an item in its repository. */
  function placeOf(item, tree) {
    const root = fs.realpathSync(tree);
    const wanted = path.join(root, item.source_ref.subpath);
    const folder = fs.existsSync(wanted) ? fs.realpathSync(wanted) : ''; // a link may lead out of the repository
    if (folder !== root && !folder.startsWith(root + path.sep)) {
      throw new CatalogError(ERROR_CODES.SOURCE_UNREACHABLE, `The repository has no ${item.source_ref.subpath}.`, { subject: item.item_id });
    }
    return folder;
  }

  /** What could still be refused, before the first package is saved. */
  async function prepare(items, tree) {
    if (items.length > MOST) throw new CatalogError(ERROR_CODES.INSPECTION_FAILED, `It has ${items.length} packages, and at most ${MOST} are taken.`);
    for (const item of items) placeOf(item, tree);
    try {
      known = new Map((await listBindings()).map((one) => [one.item_id, one]));
    } catch (cause) {
      throw new CatalogError(ERROR_CODES.DB_UNREACHABLE, `Mind Palace does not answer, and nothing was added: ${cause.message}`, { cause });
    }
  }

  async function install({ item, source_snapshot_path_or_ref: tree, requested_by: operation }) {
    const folder = placeOf(item, tree);
    const made = path.join(work, `${crypto.randomUUID()}.tar`);
    try {
      const content_digest = await pack(folder, made);
      const entry = TEXTS.map((name) => path.join(folder, name)).find((file) => fs.existsSync(file) && fs.lstatSync(file).isFile());
      const held = known.get(item.item_id);
      const same = held?.content_digest === content_digest && held.bound_commit_sha === item.source_ref.commit_sha;
      const metadata = { draft: item, content_digest };
      if (same) return held;
      await ask(STORE, 'save', {
        item: itemOf(item.item_id), name: item.name, description: item.description, role: 'record', type: 'package', metadata,
        text: entry ? fs.readFileSync(entry, 'utf8') : item.description, 'file:package.tar': await give(made),
      }, { operation: crypto.createHash('sha256').update(JSON.stringify([operation, item.item_id, content_digest, item.source_ref.commit_sha])).digest('hex').slice(0, 32) });
      const saved = binding({ item: itemOf(item.item_id), metadata, created_at: new Date().toISOString() });
      known.set(item.item_id, saved);
      return saved;
    } finally {
      fs.rmSync(made, { force: true });
    }
  }

  /** What can be known here: that it is in the store, and which key it needs. Nothing of a package is ever run. */
  async function probe(item) {
    const needs = item.spec?.auth_requirement;
    const key = needs?.required ? (needs.credential_ref_name ?? needs.scheme) : null;
    const about = { probe_id: item.readiness_probe?.probe_id ?? `store-${item.item_id}`, sop_id: 'mind-palace-index-check', duration_ms: 0 };
    return key
      ? { ...about, ok: false, readiness_status: 'needs_auth', flag_code: 'needs_auth', message: `It needs ${key}.`, remediation_action: `Give ${key} to the program that uses it.` }
      : { ...about, ok: true, readiness_status: 'ready', message: 'It is in the store.' };
  }

  return {
    describe: () => config, listBindings, prepare, install, probe,
    resolveContentUri: async (address) => (await listBindings()).find((one) => one.db_address === address)?.content_uri ?? null,
  };
}
