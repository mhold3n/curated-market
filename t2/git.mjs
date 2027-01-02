/** Git for repositories of strangers: HTTPS only, no password, and an end to its time and its size. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { CatalogError, ERROR_CODES, createGitRunner } from '../lib/supply-catalog/index.mjs';

const run = promisify(execFile);
const MB = 1024 ** 2;

/** One runner is for one repository: `seconds` are for all that Git does for it. */
export function createGit({ home, protocol = 'https', seconds = 20, most = 128 * MB, files = 20_000, ...more }) {
  const end = Date.now() + seconds * 1000;
  const execGit = async (args) => {
    const left = end - Date.now();
    if (left <= 0) throw new Error(`it took longer than ${seconds} seconds`);
    try {
      // The limit is on any one file that Git writes, so on the pack that arrives. It counts in halves of a kilobyte.
      return (await run('sh', ['-c', `ulimit -f ${Math.ceil(most / 512)} && exec git "$@"`, 'git', ...args], {
        maxBuffer: 10 * MB, timeout: left, killSignal: 'SIGKILL',
        env: { PATH: process.env.PATH, HOME: home, GIT_ALLOW_PROTOCOL: protocol, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1',
          GIT_COMMITTER_NAME: 'market', GIT_COMMITTER_EMAIL: 'market@localhost' }, // else Git asks the network for its own name
      })).stdout.trim();
    } catch (problem) {
      throw problem.killed ? new Error(`it took longer than ${seconds} seconds`) : problem;
    }
  };
  const beforeCheckout = async (tree) => {
    const sizes = (await execGit(['-C', tree, 'ls-tree', '-r', '-l', 'FETCH_HEAD'])).split('\n').map((line) => Number(line.split('\t')[0].split(/\s+/)[3]) || 0);
    const bytes = sizes.reduce((sum, one) => sum + one, 0);
    if (sizes.length > files || bytes > most) {
      throw new CatalogError(ERROR_CODES.SOURCE_UNREACHABLE, `it has ${sizes.length} files and ${Math.ceil(bytes / MB)} MB; at most ${files} and ${most / MB} MB are taken`);
    }
  };
  return createGitRunner({ execGit, beforeCheckout, ...more });
}
