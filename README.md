# YT to WAV (yt-to-wav.com) on Cloudflare Workers

The whole site runs on one Cloudflare Worker: the pages in `public/` (same design as yt-to-wav.com) and the API in `src/worker.js`. No PHP server is needed.

- `public/index.html` + `public/assets/js/app.js`: the converter. The browser downloads the audio through the Worker and writes the file itself: **Studio Master (WAV)** at the chosen sample rate and bit depth (16/24-bit PCM or 32-bit float), and **Fast Download (MP3)** at 128 kbps.
- `public/about.html`, `contact.html`, `blog.html`, `privacy-policy.html`, `terms-of-service.html`, `dmca.html`: static copies of the live pages (served at `/about`, `/contact`, ...). The blog and admin panel were PHP/SQLite and are not on the Worker; edit these HTML files to change the pages.
- `public/assets/js/lame.min.js`: MP3 encoder [lamejs](https://github.com/zhuker/lamejs) 1.2.1 (LGPL-3.0), unmodified, loaded only when someone clicks the MP3 button.
- The old API that yt-to-wav.com's PHP site calls (`/?id=VIDEO_ID`, `/?stream=1&url=...`, `/health`, `?ping`) still works.

## How it works

`/api/resolve` tries these in order until one works:

1. **Your own Cobalt server** (`COBALT_API_URL` + `COBALT_API_KEY`). It converts to WAV on the server. **Most reliable.**
2. **YouTube's player API** (Innertube, Android VR / iOS / Android clients). Returns WebM/Opus or M4A; the web page converts it to WAV in the browser.
3. **Public Cobalt servers** (free, but often down or need a key).

`/api/stream` proxies the audio (with Range support) and only fetches from `*.googlevideo.com` and your Cobalt hosts, so it can't be abused as an open proxy.

> YouTube blocks many requests from cloud/datacenter IPs, Cloudflare's included. Without step 1, some videos will fail sometimes. That is YouTube's blocking, not a bug. For "works every time", run your own Cobalt server.

---

## Cloudflare par deploy kaise karein (Roman Urdu)

### Tareeqa A — Cloudflare Dashboard se (sab se aasan, is repo par yahi laga hua hai: Worker `yt-to-wav`)
1. https://dash.cloudflare.com → **Workers & Pages** → **Create** → **Import a repository**.
2. GitHub connect karein aur ye repo select karein.
3. Build settings: *Deploy command* `npx wrangler deploy` (default theek hai). **Save and Deploy**.
4. Ab har `git push` par khud deploy ho jayega. URL milega: `https://yt-to-wav.<aap-ka-subdomain>.workers.dev`

> Agar Tareeqa A use karein to `.github/workflows/deploy.yml` delete kar dein, warna do dafa deploy hoga.

### Tareeqa B — GitHub Actions se
1. Cloudflare → **My Profile → API Tokens → Create Token** → template **"Edit Cloudflare Workers"** → token copy karein.
2. Account ID: Cloudflare dashboard ke **Workers & Pages** page par right side.
3. GitHub repo → **Settings → Secrets and variables → Actions** → do secrets banayein:
   - `CLOUDFLARE_API_TOKEN`
   - `CLOUDFLARE_ACCOUNT_ID`
4. `main` par push karein → **Actions** tab mein deploy chalega.

### Tareeqa C — Apne computer se
```bash
npm install
npx wrangler login
npx wrangler deploy
```

### Apna Cobalt server (har dafa chalne ke liye — recommended)
1. Ek chhota VPS (Docker ke sath) lein aur Cobalt chalayein: https://github.com/imputnet/cobalt/blob/main/docs/run-an-instance.md
2. Cobalt mein API key banayein (docs: "api keys").
3. `wrangler.toml` mein `COBALT_API_URL = "https://aap-ka-cobalt.com/"` likhein.
4. Key secret ke taur par rakhein (code mein kabhi nahi):
   ```bash
   npx wrangler secret put COBALT_API_KEY
   ```
   Ya dashboard: Worker → **Settings → Variables and Secrets**.

### Check karein
- `https://<worker-url>/api/health` → `{"status":"ok"}`
- `https://<worker-url>/` → web page khulega.
- Agar video fail ho, page par **Details** kholein: har tareeqe ka error wahan likha hota hai.

---

## Local development
```bash
npm install
npm test
npm run dev      # http://localhost:8787
```

## API
| Endpoint | Description |
|---|---|
| `GET /api/health` | Status |
| `GET /api/resolve?url=<link or id>` | `{ success, title, author, duration, thumbnail, source, ext, isWav, contentLength, stream_url }` |
| `GET /api/stream?u=…&title=…&ext=…&dl=1` | Audio proxy (Range supported). `dl=1` adds a download filename. |

Note: downloading from YouTube may break YouTube's Terms of Service. Use it for content you have rights to.
