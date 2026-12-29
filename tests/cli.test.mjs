import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin/curated-market');

function runCli(args) {
  return execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

test('curated-market CLI validates schemas and reference examples', () => {
  assert.match(runCli(['validate-schemas']), /OK: validated 4 schemas/);
  assert.match(runCli(['validate-whitelist', 'schemas/examples/git-source-whitelist.example.json']), /OK:/);
  assert.match(runCli(['validate-wiring', 'schemas/examples/db-wiring-config.example.json']), /OK:/);
  assert.match(runCli(['validate-item', 'schemas/examples/catalog-items.example.json']), /OK:/);
  assert.match(runCli(['validate-surface', 'schemas/examples/catalog-surface.example.json']), /OK:/);
});

test('curated-market CLI surface works against empty DB root and rejects invalid .git URL on onboard', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-cli-'));
  try {
    const out = runCli([
      'surface',
      '--wiring',
      'examples/reference-fs-db/db-wiring-config.json',
      '--db-root',
      tmp,
    ]);
    const parsed = JSON.parse(out);
    assert.equal(parsed.completeness, 'complete');
    assert.deepEqual(parsed.items, []);

    assert.throws(
      () =>
        runCli([
          'onboard',
          '--git',
          'npm:@ast-grep/cli@0.43.0',
          '--wiring',
          'examples/reference-fs-db/db-wiring-config.json',
          '--db-root',
          tmp,
        ]),
      /WHITELIST_INVALID_URL/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
