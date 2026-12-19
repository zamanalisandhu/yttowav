# yt-to-wav Cloudflare Worker

Cloudflare Edge Worker for yt-to-wav.com: resolves a YouTube audio stream through YouTube's Innertube API and proxies it with Range support.

Deployed automatically by Cloudflare (Worker `yt-to-wav`) on every push to `main`.

## Endpoints
| Request | Response |
|---|---|
| `GET /health`, `/ping`, `/?ping` | `{ status: "healthy", ... }` |
| `GET /?id=VIDEO_ID` (or `?v=`, or `POST {url}` / `{id}`) | `{ success, title, thumbnail_url, audio_url, stream_url, quality }`, or 404 with `success: false` |
| `GET /?stream=1&url=STREAM_URL&title=TITLE` | Proxied audio stream (Range supported) |

## Local
```bash
npm install
npm test
npx wrangler dev
```
