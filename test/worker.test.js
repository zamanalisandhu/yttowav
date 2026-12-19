import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { parseVideoId } from '../src/worker.js';

test('parseVideoId handles common link shapes', () => {
  const id = 'dQw4w9WgXcQ';
  for (const s of [
    id,
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?feature=share&v=${id}&t=10`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}&list=x`,
    `https://youtu.be/${id}?si=abc`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/live/${id}?feature=share`,
    `https://www.youtube.com/embed/${id}`,
    `youtube.com/watch?v=${id}`,
  ]) assert.equal(parseVideoId(s), id, s);
  for (const s of ['', 'hello', 'https://example.com/watch?v=dQw4w9WgXcQ', 'https://youtube.com/watch?v=short'])
    assert.equal(parseVideoId(s), null, s);
});

const env = { COBALT_API_URL: '', COBALT_PUBLIC_INSTANCES: 'https://cobalt.example' };
const call = (path) => worker.fetch(new Request(`https://w.test${path}`), env);

test('health endpoint', async () => {
  const res = await call('/api/health');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'ok');
});

test('resolve rejects bad links with 400', async () => {
  const res = await call('/api/resolve?url=not-a-link');
  assert.equal(res.status, 400);
});

test('stream proxy refuses other hosts', async () => {
  for (const u of ['https://evil.example/file', 'http://rr1---sn.googlevideo.com/x', 'https://googlevideo.com.evil.example/x']) {
    const res = await call(`/api/stream?u=${encodeURIComponent(u)}`);
    assert.equal(res.status, 403, u);
  }
});

test('legacy API used by yt-to-wav.com keeps its contract', async () => {
  let res = await call('/?ping');
  assert.equal((await res.json()).status, 'healthy');
  res = await call('/health');
  assert.equal((await res.json()).status, 'healthy');
  res = await call('/?id=bad');
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.success, false);
  assert.match(body.message, /VIDEO_ID/);
  res = await call(`/?stream=1&url=${encodeURIComponent('https://evil.example/x')}`);
  assert.equal(res.status, 403);
});
