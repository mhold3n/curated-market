/** The adapter: joins the market to T2. The catalog in ../lib knows nothing of it. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { promisify } from 'node:util';

import { CatalogError, createGitRunner, createSupplyCatalog, deriveSourceIdFromGitUrl } from '../lib/supply-catalog/index.mjs';
import { createStore, itemOf } from './store.mjs';
import { allowed } from './hosts.mjs';
import { File, Node, NotDone, Refusal } from './t2.mjs';

const readers = ['shell', 'scheduler', 'orchestration', 'library', 'research', 'max'];
const HOSTS = (process.env.MARKET_HOSTS || 'github.com gitlab.com codeberg.org').split(/\s+/).filter(Boolean);
// A folder of its own for what is fetched, empty at each start: a crash leaves some.
process.env.TMPDIR = '/tmp/market';
fs.rmSync(os.tmpdir(), { recursive: true, force: true });
fs.mkdirSync(os.tmpdir());
const run = promisify(execFile);
const kit = process.env.T2_CONFORM ? await import('./kit.mjs') : null;

/** Git may speak HTTPS only, asks for no password, and gives up after a minute. */
const execGit = async (args) => (await run('git', args, {
  maxBuffer: 10 * 1024 ** 2, timeout: 60_000, env: { PATH: process.env.PATH, HOME: os.tmpdir(), GIT_ALLOW_PROTOCOL: kit ? 'file' : 'https', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
})).stdout.trim();

const catalogFor = (node) => createSupplyCatalog({
  gitRunner: createGitRunner({ execGit, ...(kit && { resolveTransportUrl: () => kit.repository() }) }),
  adapter: createStore({
    work: os.tmpdir(), give: async (file) => new File(file, 'application/x-tar'),
    ask: kit ? kit.ask : (to, action, args, more) => node.ask(to, action, args, more),
  }),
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
      const surface = await catalogFor(this).surface({ kinds: args.kinds, include_non_ready: !args.ready_only });
      if (surface.completeness === 'degraded' && !surface.items.length && surface.diagnostics.some((d) => d.code === 'DB_UNREACHABLE')) throw new Refusal(surface.diagnostics[0].message);
      return args.brief ? { items: brief(surface, args.git_url) } : surface;
    }
    const why = allowed(args.git_url, HOSTS);
    if (why) throw new Refusal(why);
    const given = ['ref', 'subpath'].find((name) => args[name] !== undefined && (typeof args[name] !== 'string' || args[name].startsWith('-')));
    if (given) throw new Refusal(`${given} is not usable`);
    const entry = {
      source_id: deriveSourceIdFromGitUrl(args.git_url), git_url: args.git_url, enabled: true, submitted_by: operation, submitted_at: new Date().toISOString(),
      ...(args.ref ? { requested_ref: args.ref } : {}), ...(args.subpath ? { subpath_filters: [args.subpath] } : {}),
    };
    try {
      return await catalogFor(this).onboardSource(entry);
    } catch (problem) {
      // What was refused before anything was saved. Anything else may be half done, and is done again.
      if (problem instanceof CatalogError) throw new Refusal(problem.message);
      throw problem;
    }
  }

  /** Each package is saved under an operation of its own, so all of it can be done again. */
  async recover() { throw new NotDone(); }
}

await new Market({
  name: 'market', bus: 'find',
  answers: { list: { who: readers }, add: { who: ['shell', 'max'], effect: 'once', recover: 'lookup' } },
}).run();
