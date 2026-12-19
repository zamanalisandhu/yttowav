/**
 * YouTube -> WAV  —  Cloudflare Worker
 *
 * How the worker finds the audio (it tries each step until one works):
 *   1. Your own Cobalt server (COBALT_API_URL + COBALT_API_KEY). It converts
 *      to a real WAV on the server. This is the most reliable option.
 *   2. YouTube's own player API (Innertube) with mobile/VR client profiles.
 *      This returns WebM/Opus or M4A/AAC; the browser page turns it into WAV.
 *   3. Public Cobalt servers (COBALT_PUBLIC_INSTANCES). Free, but often down.
 *
 * Endpoints:
 *   GET /api/health
 *   GET /api/resolve?url=<youtube link or video id>
 *   GET /api/stream?u=<resolved url>&title=..&ext=..&dl=1   (Range supported)
 *   Everything else is served from /public (the web page).
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, Content-Disposition',
  'Access-Control-Max-Age': '86400',
};

// Innertube client profiles. YouTube changes these from time to time: if
// step 2 starts failing for every video, update the versions here.
const CLIENTS = [
  {
    name: 'ANDROID_VR',
    id: 28,
    ua: 'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip',
    context: {
      clientName: 'ANDROID_VR', clientVersion: '1.60.19', deviceMake: 'Oculus', deviceModel: 'Quest 3',
      androidSdkVersion: 32, osName: 'Android', osVersion: '12L', hl: 'en', gl: 'US',
    },
  },
  {
    name: 'IOS',
    id: 5,
    ua: 'com.google.ios.youtube/19.45.4 (iPhone16,2; U; CPU iOS 18_1_0 like Mac OS X;)',
    context: {
      clientName: 'IOS', clientVersion: '19.45.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2',
      osName: 'iPhone', osVersion: '18.1.0.22B83', hl: 'en', gl: 'US',
    },
  },
  {
    name: 'ANDROID',
    id: 3,
    ua: 'com.google.android.youtube/19.44.38 (Linux; U; Android 11) gzip',
    context: {
      clientName: 'ANDROID', clientVersion: '19.44.38', androidSdkVersion: 30,
      osName: 'Android', osVersion: '11', hl: 'en', gl: 'US',
    },
  },
];

// Exactly the requests the earlier worker sent (Chrome User-Agent, no client
// headers). Tried first because they were working in production.
const LEGACY_CLIENTS = [
  { clientName: 'ANDROID_VR', clientVersion: '1.50.2', deviceMake: 'Oculus', deviceModel: 'Quest 3', hl: 'en', gl: 'US' },
  { clientName: 'VISIONOS', clientVersion: '1.0.2', hl: 'en', gl: 'US' },
  { clientName: 'ANDROID', clientVersion: '19.02.39', androidSdkVersion: 30, hl: 'en', gl: 'US' },
  { clientName: 'IOS', clientVersion: '19.45.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', hl: 'en', gl: 'US' },
  { clientName: 'MWEB', clientVersion: '2.20240306.01.00', hl: 'en', gl: 'US' },
].map((context) => ({ name: `LEGACY_${context.clientName}`, legacy: true, context }));

const DEFAULT_PUBLIC_COBALT = [
  'https://api.cobalt.liubquanti.click',
  'https://rue-cobalt.xenon.zone',
  'https://api.cobalt.blackcat.sweeux.org',
  'https://melon.clxxped.lol',
  'https://nuko-c.meowing.de',
  'https://subito-c.meowing.de',
  'https://api.qwkuns.me',
  'https://cobalt.alpha.wolfy.love',
];

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ---------------------------------------------------------------- helpers

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra },
  });
}

function fetchWithTimeout(url, options = {}, ms = 10000) {
  // Only for API calls: a timeout signal would also cut a long download.
  return fetch(url, { ...options, signal: AbortSignal.timeout(ms) });
}

export function parseVideoId(input) {
  if (!input) return null;
  input = input.trim();
  if (/^[\w-]{11}$/.test(input)) return input;
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, '');
  let id = null;
  if (host === 'youtu.be') {
    id = u.pathname.split('/')[1];
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    id = u.searchParams.get('v');
    if (!id) {
      const m = u.pathname.match(/^\/(?:shorts|embed|live|v|e)\/([\w-]{11})/);
      if (m) id = m[1];
    }
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

function cobaltList(env) {
  const raw = env.COBALT_PUBLIC_INSTANCES;
  if (raw === undefined || raw === null) return DEFAULT_PUBLIC_COBALT;
  return String(raw).split(',').map((s) => s.trim()).filter(Boolean);
}

function hostOf(u) {
  try { return new URL(u).hostname.toLowerCase(); } catch { return null; }
}

// The stream proxy only fetches from YouTube's media servers and the Cobalt
// servers you configured, so nobody can use the worker as an open proxy.
function isAllowedStreamHost(host, env) {
  if (!host) return false;
  if (host.endsWith('.googlevideo.com')) return true;
  const allowed = [env.COBALT_API_URL, ...cobaltList(env)].map(hostOf).filter(Boolean);
  return allowed.some((h) => host === h || host.endsWith(`.${h}`));
}

function contentDisposition(title, ext) {
  const base = (title || 'youtube_audio').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 120) || 'youtube_audio';
  const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  return `attachment; filename="${ascii}.${ext}"; filename*=UTF-8''${encodeURIComponent(`${base}.${ext}`)}`;
}

function extFromMime(mime = '') {
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('mp4')) return 'm4a';
  if (mime.includes('wav')) return 'wav';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('mpeg')) return 'mp3';
  return 'bin';
}

// ---------------------------------------------------------------- metadata

async function fetchOEmbed(videoId) {
  try {
    const res = await fetchWithTimeout(
      `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`,
      {}, 6000,
    );
    if (res.ok) {
      const d = await res.json();
      return { title: d.title, author: d.author_name };
    }
  } catch {}
  return {};
}

// ---------------------------------------------------------------- strategies

async function tryCobalt(base, apiKey, videoId) {
  const endpoint = base.endsWith('/') ? base : `${base}/`;
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': BROWSER_UA };
  if (apiKey) headers.Authorization = `Api-Key ${apiKey}`;
  const res = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      url: `https://www.youtube.com/watch?v=${videoId}`,
      downloadMode: 'audio',
      audioFormat: 'wav',
      filenameStyle: 'basic',
    }),
  }, 20000);
  const data = await res.json().catch(() => null);
  if (data && (data.status === 'tunnel' || data.status === 'redirect') && data.url) {
    return { url: data.url, mimeType: 'audio/wav', ext: 'wav' };
  }
  throw new Error(data?.error?.code || data?.text || `HTTP ${res.status}`);
}

async function tryInnertube(client, videoId) {
  const res = client.legacy
    ? await fetchWithTimeout('https://www.youtube.com/youtubei/v1/player', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_UA },
      body: JSON.stringify({ videoId, context: { client: client.context } }),
    }, 10000)
    : await fetchWithTimeout('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': client.ua,
      'X-YouTube-Client-Name': String(client.id),
      'X-YouTube-Client-Version': client.context.clientVersion,
      Origin: 'https://www.youtube.com',
    },
    body: JSON.stringify({
      videoId,
      context: { client: client.context },
      contentCheckOk: true,
      racyCheckOk: true,
    }),
  }, 10000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const status = data.playabilityStatus?.status;
  if (status !== 'OK') throw new Error(`${status || 'UNKNOWN'}: ${data.playabilityStatus?.reason || 'not playable'}`);

  const formats = (data.streamingData?.adaptiveFormats || [])
    .filter((f) => f.url && f.mimeType?.startsWith('audio/'))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  const best = formats[0];
  if (!best) throw new Error('no direct audio formats (needs signature or PO token)');

  const mimeType = best.mimeType.split(';')[0];
  return {
    legacy: Boolean(client.legacy),
    url: best.url,
    mimeType,
    ext: extFromMime(mimeType),
    contentLength: best.contentLength ? Number(best.contentLength) : null,
    bitrate: best.bitrate || null,
    title: data.videoDetails?.title,
    author: data.videoDetails?.author,
    duration: data.videoDetails?.lengthSeconds ? Number(data.videoDetails.lengthSeconds) : null,
  };
}

async function resolve(videoId, env, skip = new Set()) {
  const errors = [];

  if (env.COBALT_API_URL && !skip.has('cobalt-private')) {
    try {
      return { source: 'cobalt-private', sourceKey: 'cobalt-private', ...(await tryCobalt(env.COBALT_API_URL, env.COBALT_API_KEY, videoId)) };
    } catch (e) {
      errors.push(`cobalt-private: ${e.message}`);
    }
  }

  for (const client of [...LEGACY_CLIENTS, ...CLIENTS]) {
    const key = `innertube-${client.name.toLowerCase()}`;
    if (skip.has(key) || skip.has('innertube')) continue;
    try {
      return { source: key, sourceKey: key, ...(await tryInnertube(client, videoId)) };
    } catch (e) {
      errors.push(`innertube ${client.name}: ${e.message}`);
    }
  }

  for (const base of cobaltList(env)) {
    const key = `cobalt:${hostOf(base)}`;
    if (skip.has(key) || skip.has('cobalt-public')) continue;
    try {
      return { source: `cobalt-public (${hostOf(base)})`, sourceKey: key, ...(await tryCobalt(base, null, videoId)) };
    } catch (e) {
      errors.push(`cobalt ${hostOf(base)}: ${e.message}`);
    }
  }

  const err = new Error('Every method failed for this video.');
  err.details = errors;
  throw err;
}

// ---------------------------------------------------------------- handlers

async function handleResolve(url, env) {
  const input = url.searchParams.get('url') || url.searchParams.get('id') || url.searchParams.get('v');
  const videoId = parseVideoId(input);
  if (!videoId) return json({ success: false, error: 'Missing or invalid YouTube link (?url=...).' }, 400);

  const [meta, result] = await Promise.all([
    fetchOEmbed(videoId),
    resolve(videoId, env, new Set((url.searchParams.get('skip') || '').split(',').map((s) => s.trim()).filter(Boolean))).catch((e) => e),
  ]);

  if (result instanceof Error) {
    return json({ success: false, videoId, error: result.message, details: result.details || [] }, 502);
  }

  const title = result.title || meta.title || `YouTube ${videoId}`;
  const author = result.author || meta.author || null;
  const qs = new URLSearchParams({ u: result.url, title, ext: result.ext, type: result.mimeType });
  if (result.legacy) qs.set('lg', '1');
  return json({
    success: true,
    videoId,
    title,
    author,
    duration: result.duration ?? null,
    thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    source: result.source,
    sourceKey: result.sourceKey,
    mimeType: result.mimeType,
    ext: result.ext,
    isWav: result.ext === 'wav',
    contentLength: result.contentLength ?? null,
    bitrate: result.bitrate ?? null,
    stream_url: `${url.origin}/api/stream?${qs}`,
  }, 200, { 'Cache-Control': 'no-store' });
}

async function handleStream(request, url, env) {
  const u = url.searchParams.get('u');
  let target;
  try { target = new URL(u); } catch { return json({ error: 'Invalid "u" parameter.' }, 400); }
  if (target.protocol !== 'https:' || !isAllowedStreamHost(target.hostname.toLowerCase(), env)) {
    return json({ error: 'This host is not allowed.' }, 403);
  }

  // googlevideo links name the client that made them (&c=ANDROID_VR):
  // download with that client's User-Agent.
  const client = url.searchParams.get('lg') === '1' ? null : CLIENTS.find((c) => c.name === target.searchParams.get('c'));
  const headers = { 'User-Agent': client ? client.ua : BROWSER_UA, Accept: '*/*', 'Accept-Encoding': 'identity' };
  const range = request.headers.get('Range');
  if (range) headers.Range = range;

  let upstream;
  try {
    upstream = await fetch(target.toString(), { headers, redirect: 'follow' });
  } catch (e) {
    return json({ error: `Upstream fetch failed: ${e.message}` }, 502);
  }
  if (!upstream.ok) {
    return json({ error: `Upstream returned HTTP ${upstream.status}.` }, upstream.status === 416 ? 416 : 502);
  }

  const ext = (url.searchParams.get('ext') || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'bin';
  const out = new Headers(CORS);
  out.set('Content-Type', url.searchParams.get('type') || upstream.headers.get('Content-Type') || 'application/octet-stream');
  for (const h of ['Content-Length', 'Content-Range', 'Accept-Ranges']) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  if (!out.has('Accept-Ranges') && target.hostname.endsWith('.googlevideo.com')) out.set('Accept-Ranges', 'bytes');
  if (url.searchParams.get('dl') === '1') out.set('Content-Disposition', contentDisposition(url.searchParams.get('title'), ext));
  out.set('Cache-Control', 'no-store');

  // Cobalt sometimes answers 200 with an empty body when it couldn't get the
  // video. Look at the first chunk so the page can try another source.
  if (!upstream.body) return json({ error: 'Empty response from source.', empty: true }, 502);
  const reader = upstream.body.getReader();
  let first;
  try {
    first = await reader.read();
  } catch (e) {
    return json({ error: `Upstream read failed: ${e.message}` }, 502);
  }
  if (first.done || !first.value || first.value.length === 0) {
    return json({ error: 'Empty response from source.', empty: true }, 502);
  }
  const body = new ReadableStream({
    start(controller) { controller.enqueue(first.value); },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close(); else controller.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return new Response(body, { status: upstream.status, headers: out });
}

// ------------------------------------------------- legacy API (yt-to-wav.com)
// The yt-to-wav.com frontend calls GET /?id=VIDEO_ID and expects
// { success, title, thumbnail_url, audio_url, stream_url } within 4.5 seconds,
// then falls back to its own convert.php. Keep that contract exactly.

async function handleLegacyResolve(request, url) {
  let input = url.searchParams.get('id') || url.searchParams.get('v');
  if (request.method === 'POST') {
    try {
      const body = await request.json();
      input = body?.url || body?.id || input;
    } catch {}
  }
  const videoId = parseVideoId(input);
  if (!videoId) {
    return json({ success: false, message: 'Missing or invalid YouTube Video ID parameter (?id=VIDEO_ID)' }, 400);
  }

  // All client profiles at once: the frontend only waits 4.5 seconds.
  const attempts = [...LEGACY_CLIENTS, ...CLIENTS].map((client) => tryInnertube(client, videoId));
  const [meta, result] = await Promise.all([
    fetchOEmbed(videoId),
    Promise.any(attempts).catch(() => null),
  ]);

  if (!result) {
    return json({
      success: false,
      message: 'Could not extract video audio stream via Cloudflare Edge. Falling back to local server engine.',
    }, 404);
  }

  const title = result.title || meta.title || `YouTube Video (${videoId})`;
  const cleanTitle = title.replace(/[^\w\s\-.]+/g, '').replace(/\s+/g, ' ').trim();
  const qs = new URLSearchParams({ stream: '1', title: cleanTitle, url: result.url });
  if (result.legacy) qs.set('lg', '1');
  return json({
    success: true,
    title,
    author: result.author || meta.author || null,
    duration: result.duration ?? null,
    thumbnail_url: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    audio_url: result.url,
    stream_url: `${url.origin}/?${qs}`,
    mime_type: result.mimeType,
    quality: 'Studio Quality Audio (WAV)',
  }, 200, { 'Cache-Control': 'no-store' });
}

function isLegacyRequest(request, url) {
  if (url.pathname !== '/') return false;
  if (request.method === 'POST') return true;
  const q = url.searchParams;
  return q.has('id') || q.has('v') || q.has('ping') || ((q.get('stream') === '1' || q.get('proxy') === '1') && (q.has('url') || q.has('stream_url')));
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (url.pathname === '/health' || url.pathname === '/ping' || (url.pathname === '/' && url.searchParams.has('ping'))) {
      return json({ status: 'healthy', engine: 'Cloudflare Edge Audio Resolver 2.0', timestamp: new Date().toISOString() });
    }

    if (isLegacyRequest(request, url)) {
      const q = url.searchParams;
      if (q.get('stream') === '1' || q.get('proxy') === '1') {
        // Old stream proxy: same parameters, routed through the safe proxy.
        const p = new URL(url);
        p.search = '';
        p.searchParams.set('u', q.get('url') || q.get('stream_url'));
        p.searchParams.set('title', q.get('title') || 'youtube_audio');
        p.searchParams.set('ext', 'wav');
        p.searchParams.set('dl', '1');
        if (q.get('lg') === '1') p.searchParams.set('lg', '1');
        return handleStream(request, p, env);
      }
      return handleLegacyResolve(request, url);
    }

    if (url.pathname.startsWith('/api/')) {
      if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
      if (url.pathname === '/api/health') {
        return json({ status: 'ok', privateCobalt: Boolean(env.COBALT_API_URL), time: new Date().toISOString() });
      }
      if (url.pathname === '/api/resolve') return handleResolve(url, env);
      if (url.pathname === '/api/stream') return handleStream(request, url, env);
      return json({ error: 'Endpoint not found.' }, 404);
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return json({ error: 'Not found.' }, 404);
  },
};
