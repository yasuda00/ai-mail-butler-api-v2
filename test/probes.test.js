import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { app } from '../dist/app.js';

test('the server exposes liveness and readiness over HTTP', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;

  for (const [path, status] of [['/healthz', 'ok'], ['/readyz', 'ready']]) {
    const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200, path);
    assert.deepEqual(await response.json(), { status }, path);
  }
});