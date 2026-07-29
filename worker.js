const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Max-Age': '86400'
};

const COBALT_INSTANCES = [
  'https://api.cobalt.liubquanti.click',
  'https://rue-cobalt.xenon.zone',
  'https://api.cobalt.blackcat.sweeux.org',
  'https://melon.clxxped.lol',
  'https://nuko-c.meowing.de',
  'https://subito-c.meowing.de',
  'https://api.qwkuns.me',
  'https://cobalt.alpha.wolfy.love',
  'https://api.cobalt.tools'
];

function getYoutubeId(url) {
  const regExp = /^.*(youtu.be\/|v\/|u\/\w\/|embed\/|watch\?v=|\&v=)([^#\&\?]*).*/;
  const match = url.match(regExp);
  return (match && match[2].length === 11) ? match[2] : null;
}

async function fetchMetadata(youtubeUrl) {
  const videoId = getYoutubeId(youtubeUrl);
  if (!videoId) {
    throw new Error('Invalid YouTube URL.');
  }

  let title = 'YouTube Audio';
  let author = 'Unknown Creator';
  let thumbnail = `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`;
  let duration = null;

  try {
    const oEmbedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(youtubeUrl)}&format=json`;
    const res = await fetch(oEmbedUrl);
    if (res.ok) {
      const data = await res.json();
      title = data.title || title;
      author = data.author_name || author;
      thumbnail = data.thumbnail_url || thumbnail;
    }
  } catch (e) {
    console.error('oEmbed failed:', e.message);
  }

  try {
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const res = await fetch(watchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    if (res.ok) {
      const html = await res.text();
      const durationMatch = html.match(/"lengthSeconds"\s*:\s*"(\d+)"/);
      if (durationMatch) {
        duration = parseInt(durationMatch[1], 10);
      } else {
        const approxDurationMatch = html.match(/"approxDurationMs"\s*:\s*"(\d+)"/);
        if (approxDurationMatch) {
          duration = Math.floor(parseInt(approxDurationMatch[1], 10) / 1000);
        }
      }
    }
  } catch (e) {
    console.error('Scraping duration failed:', e.message);
  }

  return { title, author, thumbnail, duration };
}

async function getWavUrlFromCobalt(youtubeUrl) {
  for (const apiRoot of COBALT_INSTANCES) {
    try {
      console.log(`Trying Cobalt instance: ${apiRoot}`);
      const res = await fetch(apiRoot, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        body: JSON.stringify({
          url: youtubeUrl,
          downloadMode: 'audio',
          audioFormat: 'wav'
        })
      });

      if (res.ok) {
        const data = await res.json();
        if (data.url) {
          console.log(`Success with ${apiRoot}: ${data.url}`);
          return data.url;
        }
      } else {
        const cobaltUrl = apiRoot.endsWith('/') ? `${apiRoot}api/json` : `${apiRoot}/api/json`;
        const fallbackRes = await fetch(cobaltUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'User-Agent': 'Mozilla/5.0'
          },
          body: JSON.stringify({
            url: youtubeUrl,
            downloadMode: 'audio',
            audioFormat: 'wav'
          })
        });
        if (fallbackRes.ok) {
          const data = await fallbackRes.json();
          if (data.url) {
            console.log(`Success with fallback ${cobaltUrl}: ${data.url}`);
            return data.url;
          }
        }
      }
    } catch (err) {
      console.error(`Cobalt instance ${apiRoot} failed:`, err.message);
    }
  }
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response(JSON.stringify({
        status: 'online',
        message: '🎙️ YouTube to WAV Conversion API is online.',
        endpoints: {
          info: `${url.origin}/api/info?url=[YOUTUBE_URL]`,
          getUrl: `${url.origin}/api/get-url?url=[YOUTUBE_URL]`,
          download: `${url.origin}/api/download?downloadUrl=[RESOLVED_URL]&title=[VIDEO_TITLE]`
        }
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ...corsHeaders }
      });
    }

    if (url.pathname === '/api/info' && request.method === 'GET') {
      const youtubeUrl = url.searchParams.get('url');
      if (!youtubeUrl) {
        return new Response(JSON.stringify({ error: 'Missing "url" parameter.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      try {
        const metadata = await fetchMetadata(youtubeUrl);
        return new Response(JSON.stringify(metadata), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      } catch (err) {
        return new Response(JSON.stringify({ error: err.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }
    }

    if (url.pathname === '/api/get-url' && request.method === 'GET') {
      const youtubeUrl = url.searchParams.get('url');
      if (!youtubeUrl) {
        return new Response(JSON.stringify({ error: 'Missing "url" parameter.' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }

      try {
        console.log(`Resolving WAV download URL for: ${youtubeUrl}`);
        const downloadUrl = await getWavUrlFromCobalt(youtubeUrl);
        if (!downloadUrl) {
          throw new Error('All downloader instances are offline.');
        }
        return new Response(JSON.stringify({ success: true, url: downloadUrl }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      } catch (err) {
        return new Response(JSON.stringify({ success: false, error: err.message }), {
          status: 500,
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      }
    }

    // Proxy download stream directly from your workers domain
    if (url.pathname === '/api/download' && request.method === 'GET') {
      const downloadUrl = url.searchParams.get('downloadUrl');
      const title = url.searchParams.get('title') || 'YouTube Audio';
      
      if (!downloadUrl) {
        return new Response('Missing "downloadUrl" parameter.', {
          status: 400,
          headers: { 'Content-Type': 'text/plain', ...corsHeaders }
        });
      }

      try {
        console.log(`Proxying download stream: ${downloadUrl}`);
        const mediaResponse = await fetch(downloadUrl, {
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
          }
        });

        if (!mediaResponse.ok) {
          return new Response(`Failed to fetch media stream. Status: ${mediaResponse.status}`, {
            status: mediaResponse.status,
            headers: corsHeaders
          });
        }

        const responseHeaders = new Headers(corsHeaders);
        responseHeaders.set('Content-Type', 'audio/wav');
        
        const safeTitle = encodeURIComponent(title.replace(/[\\/:*?"<>|]/g, '').substring(0, 80));
        responseHeaders.set('Content-Disposition', `attachment; filename="${safeTitle}.wav"`);

        const contentLength = mediaResponse.headers.get('Content-Length');
        if (contentLength) {
          responseHeaders.set('Content-Length', contentLength);
        }

        return new Response(mediaResponse.body, {
          status: 200,
          headers: responseHeaders
        });
      } catch (err) {
        return new Response(`Proxy streaming failed: ${err.message}`, {
          status: 500,
          headers: { 'Content-Type': 'text/plain', ...corsHeaders }
        });
      }
    }

    return new Response(JSON.stringify({ error: 'Endpoint not found.' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json', ...corsHeaders }
    });
  }
};