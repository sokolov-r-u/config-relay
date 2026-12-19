import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('Sites build packages the Worker and its shared Polling Policy validator', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  execFileSync('sh', ['build.sh'], { cwd: root, stdio: 'pipe' });
  assert.ok(existsSync(new URL('../dist/server/index.js', import.meta.url)));
  assert.ok(existsSync(new URL('../dist/shared/polling-policy.js', import.meta.url)));
  const worker = await import(new URL('../dist/server/index.js', import.meta.url).href);
  assert.equal(typeof worker.default.fetch, 'function');
});
