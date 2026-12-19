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

test('retries a blocked round and returns the old response shape', async () => {
  const realFetch = globalThis.fetch;
  let playerCalls = 0;
  globalThis.fetch = async (input, init) => {
    const u = String(input instanceof Request ? input.url : input);
    if (u.includes('/oembed')) return new Response(JSON.stringify({ title: 'From oEmbed' }));
    playerCalls++;
    const client = JSON.parse(init.body).context.client.clientName;
    if (playerCalls <= 5 || client !== 'ANDROID_VR') {
      return new Response(JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'bot' } }));
    }
    return new Response(JSON.stringify({
      playabilityStatus: { status: 'OK' },
      videoDetails: { title: 'Real Title' },
      streamingData: { adaptiveFormats: [
        { mimeType: 'audio/webm', bitrate: 50, url: 'https://rr1.googlevideo.com/low' },
        { mimeType: 'audio/webm', bitrate: 160, url: 'https://rr1.googlevideo.com/high' },
      ] },
    }));
  };
  try {
    const res = await call('/?id=dQw4w9WgXcQ&debug=1');
    const d = await res.json();
    assert.equal(res.status, 200);
    assert.equal(d.success, true);
    assert.equal(d.title, 'Real Title');
    assert.equal(d.audio_url, 'https://rr1.googlevideo.com/high');
    assert.match(d.stream_url, /^https:\/\/w\.test\/\?stream=1&title=Real%20Title&url=/);
    assert.equal(d.client, 'ANDROID_VR');
    assert.ok(d.errors.some((e) => e.startsWith('round 1 ANDROID_VR: LOGIN_REQUIRED')));
    for (const k of ['thumbnail_url', 'quality']) assert.ok(d[k]);
  } finally {
    globalThis.fetch = realFetch;
  }
});
