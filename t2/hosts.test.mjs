import assert from 'node:assert/strict';
import { test } from 'node:test';

import { allowed, sourceOf, whole } from './hosts.mjs';

test('only repositories of the places Max allows are fetched', () => {
  assert.equal(allowed('https://github.com/a/b.git', ['github.com']), '');
  for (const address of [undefined, '', 'x', 'http://github.com/a/b.git', 'ssh://git@github.com/a/b.git', 'https://k:s@github.com/a/b.git', 'https://github.com:8443/a/b.git',
    'https://github.com/a/b', 'https://nats/a.git', 'https://169.254.169.254/a.git', 'https://github.com.evil.example/a.git', '--upload-pack=x']) {
    assert.notEqual(allowed(address, ['github.com']), '', String(address));
  }
});

test('the address that a page shows is taken, and nothing else is made of it', () => {
  for (const address of ['https://github.com/a/b', 'https://github.com/a/b/', 'https://github.com/a/b.git']) assert.equal(whole(address), 'https://github.com/a/b.git');
  for (const address of [undefined, 7, 'x', 'ssh://git@github.com/a/b', 'https://github.com/a/b?x=1']) assert.equal(whole(address), address);
});

test('two repositories of the same name have two names here', () => {
  const [alice, bob] = ['alice', 'bob'].map((owner) => sourceOf(`https://github.com/${owner}/skills.git`));
  assert.notEqual(alice, bob);
  assert.notEqual(sourceOf('https://github.com/a-b/c.git'), sourceOf('https://github.com/a/b-c.git'));
  assert.equal(sourceOf('https://github.com/Alice/Skills.git'), alice);
  for (const one of [alice, sourceOf(`https://github.com/${'x'.repeat(200)}/y.git`), sourceOf('https://github.com/_/_.git')]) assert.match(one, /^[a-z0-9][a-z0-9._-]{1,63}$/);
});
