/**
 * Outer whitelist (.git-only) validation and pluggable Git source resolution.
 */
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { CatalogError, ERROR_CODES } from './errors.mjs';
import { loadSchemas, SCHEMA_FILES } from './validate.mjs';

const execFile = promisify(execFileCb);

let cachedGitUrlRegex = null;
function gitUrlRegex() {
  if (!cachedGitUrlRegex) {
    const schemas = loadSchemas();
    cachedGitUrlRegex = new RegExp(schemas[SCHEMA_FILES.whitelist].$defs.git_url.pattern);
  }
  return cachedGitUrlRegex;
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

/**
 * Returns true iff `url` satisfies the strict `.git` whitelist pattern.
 * Rejects npm:, uv:, oci:, file:, local:, and non-git URLs.
 */
export function isAllowedGitUrl(url) {
  return typeof url === 'string' && gitUrlRegex().test(url);
}

export function assertAllowedGitUrl(url) {
  if (!isAllowedGitUrl(url)) {
    throw new CatalogError(
      ERROR_CODES.WHITELIST_INVALID_URL,
      `Source URL "${url}" is rejected by the .git whitelist (only HTTPS/SSH/git:// repository URLs are allowed).`,
      { subject: String(url) },
    );
  }
}

/**
 * Derives a stable, schema-valid source_id slug from a whitelisted Git URL.
 */
export function deriveSourceIdFromGitUrl(gitUrl) {
  assertAllowedGitUrl(gitUrl);
  const cleaned = gitUrl.replace(/\.git$/i, '').replace(/\/+$/, '');
  const lastSegment = cleaned.split(/[/:]/).filter(Boolean).pop() ?? 'source';
  const slug = lastSegment
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 64);
  if (slug.length < 2) return `src-${slug || 'repo'}`;
  return slug;
}

/**
 * Creates a pluggable Git runner using real `git` commands.
 * - `resolveCommit(entry)` resolves `pinned_commit`, `requested_ref`, or `HEAD` to a 40-char SHA.
 * - `fetchTree(entry, commitSha)` checks out the commit into a temp directory and returns `{ treeDir, gitTreeSha, cleanup }`.
 */
export function createGitRunner(options = {}) {
  const execGit =
    options.execGit ??
    (async (args, execOpts = {}) => {
      const { stdout } = await execFile('git', args, {
        maxBuffer: 10 * 1024 * 1024,
        ...execOpts,
      });
      return stdout.trim();
    });

  // Optional transport override ONLY for hermetic tests that mirror a local git repo;
  // whitelist validation STILL enforces isAllowedGitUrl(entry.git_url) first.
  const resolveTransportUrl = options.resolveTransportUrl ?? ((gitUrl) => gitUrl);

  async function resolveCommit(entry) {
    assertAllowedGitUrl(entry.git_url);
    if (entry.pinned_commit && COMMIT_SHA_RE.test(entry.pinned_commit)) {
      return entry.pinned_commit;
    }
    const transportUrl = resolveTransportUrl(entry.git_url);
    const ref = entry.requested_ref || 'HEAD';
    let out;
    try {
      out = await execGit(['ls-remote', transportUrl, ref, `refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`]);
    } catch (cause) {
      throw new CatalogError(
        ERROR_CODES.SOURCE_UNREACHABLE,
        `Failed to resolve ref "${ref}" from ${entry.git_url}: ${cause.message}`,
        { cause, subject: entry.source_id },
      );
    }
    const lines = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      throw new CatalogError(
        ERROR_CODES.SOURCE_UNREACHABLE,
        `Ref "${ref}" not found on remote ${entry.git_url}.`,
        { subject: entry.source_id },
      );
    }
    // Prefer peeled tag commit (`^{}`), then exact match, then first returned SHA.
    const peeled = lines.find((line) => line.includes('^{}'));
    const chosen = peeled ?? lines[0];
    const sha = chosen.split(/\s+/)[0];
    if (!COMMIT_SHA_RE.test(sha)) {
      throw new CatalogError(
        ERROR_CODES.SOURCE_UNREACHABLE,
        `Remote ${entry.git_url} returned non-SHA revision "${sha}".`,
        { subject: entry.source_id },
      );
    }
    return sha;
  }

  async function fetchTree(entry, commitSha) {
    assertAllowedGitUrl(entry.git_url);
    if (!COMMIT_SHA_RE.test(commitSha)) {
      throw new CatalogError(
        ERROR_CODES.SOURCE_UNREACHABLE,
        `Expected immutable 40-char commit SHA, got "${commitSha}".`,
        { subject: entry.source_id },
      );
    }
    const transportUrl = resolveTransportUrl(entry.git_url);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'curated-market-inspect-'));
    const treeDir = path.join(tmpRoot, 'repo');
    const cleanup = () => {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    };
    try {
      await execGit(['init', treeDir]);
      await execGit(['-C', treeDir, 'remote', 'add', 'origin', transportUrl]);
      await execGit(['-C', treeDir, 'fetch', '--depth=1', 'origin', commitSha]);
      await options.beforeCheckout?.(treeDir); // may refuse what would be too large on disk
      await execGit(['-C', treeDir, 'checkout', '--detach', 'FETCH_HEAD']);
      let gitTreeSha;
      try {
        const candidate = await execGit(['-C', treeDir, 'rev-parse', 'HEAD^{tree}']);
        if (COMMIT_SHA_RE.test(candidate)) gitTreeSha = candidate;
      } catch {
        gitTreeSha = undefined;
      }
      return { treeDir, gitTreeSha, cleanup };
    } catch (cause) {
      cleanup();
      throw new CatalogError(
        ERROR_CODES.SOURCE_UNREACHABLE,
        `Failed to fetch commit ${commitSha} from ${entry.git_url}: ${cause.message}`,
        { cause, subject: entry.source_id },
      );
    }
  }

  return { resolveCommit, fetchTree };
}
