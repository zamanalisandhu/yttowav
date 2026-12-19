import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.js';

const call = (path, init) => worker.fetch(new Request(`https://w.test${path}`, init), {}, {});

test('health / ping', async () => {
  for (const p of ['/health', '/ping', '/?ping']) {
    const res = await call(p);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).status, 'healthy');
  }
});

test('missing or invalid id gives 400', async () => {
  for (const p of ['/', '/?id=bad']) {
    const res = await call(p);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).success, false);
  }
});

test('OPTIONS preflight', async () => {
  const res = await call('/', { method: 'OPTIONS' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
});
