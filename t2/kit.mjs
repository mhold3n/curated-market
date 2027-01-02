/** Stand-ins for the store and for a repository, only while T2's test kit runs: there, nothing else is joined. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KEPT = '/journal/kit-store.json';

export async function ask(_to, action, args) {
  const held = fs.existsSync(KEPT) ? JSON.parse(fs.readFileSync(KEPT, 'utf8')) : [];
  if (action === 'find') return { found: held.slice(args.skip, args.skip + args.limit) };
  const rest = held.filter((one) => one.item !== args.item);
  fs.writeFileSync(KEPT, JSON.stringify([...rest, { item: args.item, metadata: args.metadata, created_at: '2027-01-01T00:00:00.000Z' }]));
  return { item: args.item };
}

export function repository() {
  const at = path.join(os.tmpdir(), 'kit-repository');
  if (!fs.existsSync(at)) {
    fs.mkdirSync(at);
    fs.writeFileSync(path.join(at, 'SKILL.md'), '---\nname: kit\ndescription: A skill for the kit.\n---\nIt does nothing.\n');
    const git = (...args) => execFileSync('git', ['-C', at, '-c', 'user.name=kit', '-c', 'user.email=kit@localhost', ...args], {
      env: { ...process.env, GIT_AUTHOR_DATE: '2027-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2027-01-01T00:00:00Z' },
    });
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'kit');
  }
  return at;
}
