/** The adapter: joins the market to T2. The catalog in ../lib knows nothing of it. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CatalogError, createSupplyCatalog } from '../lib/supply-catalog/index.mjs';
import { createStore, itemOf } from './store.mjs';
import { createGit } from './git.mjs';
import { allowed, sourceOf, whole } from './hosts.mjs';
import { createModels, isModel, repositoryOf } from './models.mjs';
import { File, Node, NotDone, Refusal } from './t2.mjs';

const readers = ['shell', 'scheduler', 'orchestration', 'library', 'research', 'automation', 'max'];
const HOSTS = (process.env.MARKET_HOSTS || 'github.com gitlab.com codeberg.org huggingface.co').split(/\s+/).filter(Boolean);
// A folder of its own for what is fetched, empty at each start: a crash leaves some.
process.env.TMPDIR = '/tmp/market';
fs.rmSync(os.tmpdir(), { recursive: true, force: true });
fs.mkdirSync(os.tmpdir());
const kit = process.env.T2_CONFORM ? await import('./kit.mjs') : null;

const ask = (...question) => (kit ? kit.ask(...question) : node.ask(...question));
const store = createStore({ work: os.tmpdir(), give: async (file) => new File(file, 'application/x-tar'), ask });
/** One for each question: the time that Git may take starts when it is made. */
const catalogNow = () => createSupplyCatalog({
  gitRunner: createGit({ home: os.tmpdir(), ...(kit && { protocol: 'file', resolveTransportUrl: () => kit.repository() }) }),
  installsAtOnce: 6, // each waits for T2's clock
  adapter: store,
});
// What is half downloaded outlives this program.
const MODELS = '/journal/models';
fs.mkdirSync(MODELS, { recursive: true });
const models = createModels({
  folder: MODELS, ask, store, held: () => node.held || !node.active, most: Math.min(Number(process.env.MARKET_MODEL_GB || 40), 45) * 1e9,
  give: async (file) => new File(file, 'application/octet-stream'),
  handed: ({ file: { sha256, type } }) => new File(path.join('/in/mind-palace', sha256), type),
  free: () => { const { bavail, bsize } = fs.statfsSync(MODELS); return bavail * bsize; },
});

/** What an agent chooses by. The whole catalog is long. */
const brief = (surface, git_url) => surface.items.map(({ item, readiness_status }) => ({
  item: itemOf(item.item_id), kind: item.kind, name: item.name, description: item.description, git_url: item.source_ref.git_url,
  commit: item.source_ref.commit_sha, status: readiness_status,
})).filter((one) => !git_url || one.git_url === git_url);

class Market extends Node {
  async serve(ask) {
    const { args, action, operation } = ask;
    if (action === 'list') {
      const surface = await catalogNow().surface({ kinds: args.kinds, include_non_ready: !args.ready_only });
      if (surface.completeness === 'degraded' && !surface.items.length && surface.diagnostics.some((d) => d.code === 'DB_UNREACHABLE')) throw new Refusal(surface.diagnostics[0].message);
      const [fetching, not_loaded] = [models.fetching(), models.notLoaded()];
      return {
        ...(args.brief ? { items: brief(surface, isModel(args.git_url) ? repositoryOf(args.git_url) : whole(args.git_url)) } : surface),
        ...(fetching.length && { fetching }), ...(not_loaded.length && { not_loaded }),
      };
    }
    if (isModel(args.git_url)) {
      const why = allowed(repositoryOf(args.git_url), HOSTS);
      if (why) throw new Refusal(why);
      if (args.ref !== undefined || args.subpath !== undefined) throw new Refusal('the address of a model names its version and its file');
      const said = await models.add(args, operation);
      models.work();
      return said;
    }
    const git_url = whole(args.git_url);
    const why = allowed(git_url, HOSTS);
    if (why) throw new Refusal(why);
    const given = ['ref', 'subpath'].find((name) => args[name] !== undefined && (typeof args[name] !== 'string' || args[name].startsWith('-')));
    if (given) throw new Refusal(`${given} is not usable`);
    // The kit compares two operations by their IDs, and a hash of one hides it.
    const source_id = kit ? sourceOf(git_url).slice(0, -9) : sourceOf(git_url);
    const entry = {
      source_id, git_url, enabled: true, submitted_by: operation, submitted_at: new Date().toISOString(),
      ...(args.ref ? { requested_ref: args.ref } : {}), ...(args.subpath ? { subpath_filters: [args.subpath] } : {}),
    };
    try {
      return await catalogNow().onboardSource(entry);
    } catch (problem) {
      // What was refused before anything was saved. Anything else may be half done, and is done again.
      if (problem instanceof CatalogError) throw new Refusal(problem.message);
      throw problem;
    }
  }

  /** Each package is saved under an operation of its own, and a model is only noted, so all of it can be done again. */
  async recover() { throw new NotDone(); }
}

const node = new Market({
  name: 'market', bus: 'find', report: () => ({ models: models.trouble() || 'well' }),
  answers: { list: { who: readers }, add: { who: ['shell', 'max'], effect: 'once', recover: 'lookup' } },
});
if (!kit) setInterval(() => models.work(), 60_000);
await node.run();
