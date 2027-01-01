import assert from 'node:assert/strict';
import { test } from 'node:test';

import { allowed } from './hosts.mjs';

test('only repositories of the places Max allows are fetched', () => {
  assert.equal(allowed('https://github.com/a/b.git', ['github.com']), '');
  for (const address of [undefined, '', 'x', 'http://github.com/a/b.git', 'ssh://git@github.com/a/b.git', 'https://k:s@github.com/a/b.git', 'https://github.com:8443/a/b.git',
    'https://github.com/a/b', 'https://nats/a.git', 'https://169.254.169.254/a.git', 'https://github.com.evil.example/a.git', '--upload-pack=x']) {
    assert.notEqual(allowed(address, ['github.com']), '', String(address));
  }
});
