# AGENTS.md

Guide for coding agents working in the `youtube-lite` repository.

## Project Overview

**YouTube Lite** is a lightweight, strict **ES5** Home Screen web app designed for legacy **iOS 9.3.5 (iPad 2 / iPad 3)** and **iOS 10.3.3 (iPad 4)** Safari as well as modern browsers — **no jailbreak, no 7-day sideload expiry, no YouTube Data API key**.

Features:
- Load any **public YouTube playlist** by full URL (`youtube.com/playlist?list=...`) or raw playlist ID (`PL...`), **or load a channel's videos** by channel name, `@handle`, `UC...` ID, or channel URL (via `/api/channel` and the **`Channel`** tab; clicking the channel name under the video opens `/?channel=<query>` in a new browser tab).
- **Split-pane layout:** Video player on the **left** (`64%`, `<video controls playsinline webkit-playsinline>`), scrollable **Up Next** / **All** / **Channel** queue on the **right** (`36%`, stacks vertically below `820px`).
- **Auto-Play** (ON by default, persisted in `localStorage`), **Shuffle**, **Repeat** (`Off` / `All` / `One`), **Mode toggle (`Remux` 720p cached vs `Direct` 360p proxy)**, **Fullscreen**, **Save Video (`360p` / `720p` MP4 download + copyable URL)**, **Auto-Resume** (saves active source/video/timestamp in `localStorage` so reopening the iOS Home Screen app resumes where you left off), **Playback Speed** (`0.75x` / `1x` / `1.25x` / `1.5x` / `2x`, persisted in `localStorage`), **Previous / Play-Pause / Next**.
- **Saved Playlist Bookmarks & Per-Video Flags** persisted server-side in `data/playlists.json` and `data/video_meta.json` (shared across all devices), with icon-only queue filters (**All**, **Unplayed**, **Favorites**, **Archived**) and auto-mark-played on video end.
- **Favorite Channels Dropdown (server-side):** Predefined channel list loaded from `data/fav_channels.json` (`/api/fav-channels`); selecting one auto-populates the search box with the channel name and loads its videos. A heart icon button next to the playing video's actions adds/removes that channel in `fav_channels.json`.
- **Published Date & Clickable Channel Links:** Every video displays its approximate published date (`youtubetab:approximate_date`) and clickable channel name (no original description); tapping a channel name opens `/?channel=<query>&name=<display_name>` in a new browser tab with that channel prepopulated in the search box.
- **Watch History (server-side):** Top-bar **`History`** button shows recently played videos with watched time, play count, completed status, one-tap replay, per-item remove, and clear-all, stored in `data/watch_history.json` (capped at `MAX_WATCH_HISTORY=150`).
- **Global Favorites (server-side):** Top-bar **★** button next to `History` lists all favorited videos across every channel and playlist (with full snapshots in `data/video_meta.json`).
- **Shared Clipboard (`Pull`):** Share any URL or text from a phone via `GET /clip?text=...` (or `/api/clip?text=...`), then tap **`Pull`** in the top bar on the iPad to view and copy it to the iOS clipboard (with one-tap **Open** / **Load Here** for YouTube URLs).
- **Cast Mode (server-side Chromecast via `pychromecast`):** Toggle **`Cast Mode`** to discover LAN Chromecasts (`network_mode: host`) and control Play/Pause/Stop/Seek (`-15s`/`+15s`/scrubber)/Volume/Mute/Next/Prev from any iPad. Supports **`Via Pi`** (Default Media Receiver streaming from `/stream/<id>.mp4`, ad-free), **`Play Direct`** (official YouTube Chromecast app via `YouTubeController`, zero Pi bandwidth/cache), and non-destructive auto-attach (`POST /api/cast/attach`) so opening Cast Mode while a TV is already playing immediately exposes live media controls (speed control is not supported by Default Media Receiver).
- **720p H.264/AAC MP4 remuxing & bounded LRU cache (`hd` mode, default when `ffmpeg` is available):** Downloads & remuxes native `avc1` (`136` 720p) + `mp4a` (`140` AAC-LC) tracks via `yt-dlp` + `ffmpeg -c copy -movflags +faststart` (zero re-encoding) into `data/video_cache` (bounded by `VIDEO_CACHE_MAX_MB`), served with exact RFC-7233 `206 Partial Content` + `Content-Range` so iOS 9.3.5 / 10.3.3 Safari `<video>` plays and scrubs natively without YouTube's modern JS/TLS. Falls back automatically to direct progressive MP4 proxying (`direct` mode using `yt-dlp -j` exact headers).
- **Thumbnail proxying** (`/thumb/<video_id>.jpg`) so iOS 9.3.5 / 10.3.3 avoids expired TLS root certs on `i.ytimg.com`.

## Directory Layout

```text
youtube-lite/
├── AGENTS.md                   # Agent guide, API contract, ES5 rules & verification
├── README.md                   # Project overview, motivation & quick start
├── CONTEXT.md                  # Handoff status & legacy iOS notes
├── fav_channels.example.json   # Sample schema for server-side data/fav_channels.json
├── .dockerignore               # Excludes data/, __pycache__/, *.md from build context
├── .gitignore                  # Ignores __pycache__/, data/, .DS_Store
├── server.py                   # Python 3 stdlib HTTP server + yt-dlp/ffmpeg 720p cache & 206 proxy
├── Dockerfile                  # python:3.12-alpine + ffmpeg + nodejs + yt-dlp[default] + pychromecast
├── docker-compose.yml          # Port 3691 deployment (network_mode: host) with persistent ./data volume (Raspberry Pi / Docker)
└── public/
    ├── index.html              # Home Screen meta tags, split-pane shell, ?v=<n> cache-busters
    ├── styles.css              # iOS 9 Safari-safe CSS (no vars/grid/gap/aspect-ratio/backdrop-filter)
    ├── app.js                  # Strict ES5 client (XMLHttpRequest, HTML5 <video>)
    └── apple-touch-icon.png    # 180x180 Home Screen icon
```

## Running Locally & Deploying

### Local (macOS / Linux with `python3` + `yt-dlp`)

```bash
cd youtube-lite
python3 server.py
# Open http://127.0.0.1:3691
```

Environment variables:

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` | `3691` | HTTP listen port |
| `LISTEN_HOST` | `0.0.0.0` | Bind address |
| `DEFAULT_PLAYLIST_URL` | `""` | Optional public YouTube playlist URL/ID loaded automatically on page open |
| `YT_DLP_BIN` | `yt-dlp` | Path to `yt-dlp` executable |
| `FFMPEG_BIN` | `ffmpeg` | Path to `ffmpeg` executable (used for zero-reencode `-c copy` remuxing) |
| `YT_DLP_JS_RUNTIME` | auto (`deno`/`node`) | JS runtime passed to `yt-dlp --js-runtimes` for YouTube JS challenge solving |
| `YTDLP_COOKIES_FILE` | `""` | Optional path to a Netscape `cookies.txt` file for restricted videos |
| `STREAM_MODE` | `hd` | `hd` (cached 720p H.264/AAC `+faststart` MP4 when `ffmpeg` is available) or `direct` (direct proxy) |
| `TARGET_HEIGHT` | `720` | Preferred H.264 video height (`720` -> fallback `720..1080` -> `<=720` -> format `18`) |
| `VIDEO_CACHE_DIR` | `<DATA_DIR>/video_cache` | Directory holding remuxed `.mp4` cache files |
| `VIDEO_CACHE_MAX_MB` | `600` | Max LRU video cache size on disk (oldest `.mp4` evicted automatically) |
| `REMUX_TIMEOUT` | `180` | Timeout in seconds for downloading & remuxing a video in `hd` mode |
| `MAX_CONCURRENT_YTDLP` | `1` | Max concurrent `yt-dlp`/`node` invocations (prevents swap thrashing on 1 GB Pi) |
| `MAX_PLAYLIST_ITEMS` | `200` | Maximum videos fetched per playlist (`--playlist-end`) |
| `PLAYLIST_CACHE_TTL` | `900` | Playlist JSON cache TTL in seconds (15 min) |
| `STREAM_CACHE_TTL` | `7200` | Resolved `googlevideo` stream URL cache TTL in seconds (2 hr) |
| `FAV_CHANNELS_FILE` | `<DATA_DIR>/fav_channels.json` | Path to predefined favorite channels JSON (reloaded per request) |
| `MAX_WATCH_HISTORY` | `150` | Maximum entries retained in `watch_history.json` |
| `MAX_CLIPBOARD_LEN` | `16384` | Maximum character length stored in `clipboard.json` |
| `LAN_BASE_URL` | auto-detected | Optional override URL (e.g. `http://192.168.1.x:3691`) passed to Chromecast in `Via Pi` mode |
| `CAST_HOSTS` | `""` | Optional comma-separated Chromecast IPs when mDNS discovery is blocked on the LAN |
| `DATA_DIR` | `./data` | Directory holding `playlists.json`, `video_meta.json`, `fav_channels.json`, `watch_history.json`, `clipboard.json`, and default `video_cache/` |
| `DEBUG_LOGS` | unset | Set to `1` to enable verbose HTTP, cache, stream range, and non-error `/client-log` stdout logging (default is quiet to minimize SD-card wear) |

### Docker (e.g., Raspberry Pi / LAN server on port `3691`)

- On low-memory boards (~1 GB RAM, `aarch64`), keep `VIDEO_CACHE_MAX_MB` on disk (e.g. an external USB drive), not tmpfs.
- `server.py` and `public/` are bind-mounted read-only in `docker-compose.yml`, so code updates only need `docker compose up -d` (no slow rebuild unless `Dockerfile` / `yt-dlp` changes).
- Docker logging is capped with `json-file` (`max-size: "1m"`, `max-file: "2"`) and `server.py` stays quiet unless `DEBUG_LOGS=1` to minimize SD-card wear.
- Put behind Cloudflare Access / VPN / reverse-proxy auth when accessed externally (port `3691` has no built-in auth).

```bash
cd youtube-lite
docker compose up -d --build
```

*(Note: Remember to keep `yt-dlp` updated when YouTube changes player signatures: `docker compose build --no-cache` or `pip install -U "yt-dlp[default]"`.)*

## Backend HTTP Endpoints (`server.py`)

| Endpoint | Method(s) | Purpose |
| :--- | :--- | :--- |
| `/health` | `GET` | Healthcheck → `{"ok": true, "stream_mode": "hd", "target_height": 720, "ffmpeg": true, "js_runtime": "...", ...}` |
| `/api/config` | `GET` | Returns `default_playlist_url`, `max_playlist_items`, `stream_mode`, and `target_height` |
| `/api/playlist?url=<url_or_id>[&refresh=1]` | `GET` | Fetches & caches a public YouTube playlist via `yt-dlp --flat-playlist --dump-single-json` with `youtubetab:approximate_date` (`published_ts`/`published_date`, `channel_id`) |
| `/api/channel?q=<name_handle_or_url>[&refresh=1]` | `GET` | Resolves a YouTube channel by name (`sp=EgIQAg==`), `@handle`, `UC...` ID, or URL and fetches its `/videos` list with `youtubetab:approximate_date` |
| `/api/saved-playlists` | `GET`, `POST` | List or save a playlist or channel bookmark (`{"url": "...", "title": "..."}`) |
| `/api/saved-playlists/<id>` | `DELETE` | Delete a saved playlist/channel bookmark |
| `/api/video-meta` | `GET`, `POST` | Get or update per-video flags (`fav`, `archived`, `played`) and optional metadata snapshots (`title`, `channel`, `channel_id`, `duration`, `published_ts`, `published_date`, `youtube_url`) stored in `data/video_meta.json` |
| `/api/fav-channels` | `GET`, `POST` | List or add predefined favorite channels or custom remote JSON feeds (`{"name": "...", "query": "...", "type": "channel"|"remote"}`) stored in `data/fav_channels.json` |
| `/api/remote-feed?url=<https_url>[&title=...&refresh=1]` | `GET` | Fetches & caches a public remote JSON feed of YouTube links (supports unlisted videos; blocks private/local IPs for SSRF safety) |
| `/api/fav-channels/<id>` | `DELETE` | Remove a predefined favorite channel |
| `/api/watch-history` | `GET`, `POST`, `DELETE` | List, record (deduplicated, play count + completed, capped by `MAX_WATCH_HISTORY`), or clear watch history (`data/watch_history.json`) |
| `/api/watch-history/<id>` | `DELETE` | Remove a single entry from watch history |
| `/api/clip` / `/clip` | `GET`, `POST`, `DELETE` | Shared clipboard drop stored in `data/clipboard.json`. Send via `GET /clip?text=<value>` (aliases `t`, `url`, `u`) or `POST`; retrieve via `GET` (plain text on `/clip`, JSON on `/api/clip`); clear via `DELETE` |
| `/api/cast/devices[?refresh=1]` | `GET` | Discover LAN Chromecasts via `pychromecast` mDNS (plus optional `CAST_HOSTS`); stops mDNS browser immediately after scan |
| `/api/cast/status` | `GET` | Current active Chromecast session (`available`, `youtube_direct_available`, `active`, `device`, `app_id`, `app_name`, `source`, `title`, `player_state`, `current_time`, `duration`, `volume_level`, `volume_muted`) |
| `/api/cast/attach` | `POST` | Non-destructively connect to a Chromecast (`{"device": "..."}`) and read live playback state without interrupting what is already playing |
| `/api/cast/play` | `POST` | Start casting (`{"device", "video_id", "title", "mode": "remux"|"direct", "source": "pi"|"youtube", "start_time"}`) via Pi proxy or official YouTube Chromecast app |
| `/api/cast/pause` / `/api/cast/resume` / `/api/cast/stop` | `POST` | Pause, resume, or stop active Chromecast playback (`stop` accepts `{"disconnect": true}`) |
| `/api/cast/seek` / `/api/cast/volume` | `POST` | Seek (`{"time": <sec>}` or `{"delta": <sec>}`) and set volume/mute (`{"level": 0..100, "muted": bool}`) |
| `/thumb/<video_id>.jpg` | `GET`, `HEAD` | Proxies `https://i.ytimg.com/vi/<video_id>/mqdefault.jpg` (cached 24h) |
| `/stream/<video_id>.mp4[?mode=remux|direct]` | `GET`, `HEAD` | Optional `?mode=remux` (alias `hd`) or `?mode=direct` overrides server default `STREAM_MODE`; in `hd`/`remux` mode, remuxes native 720p H.264/AAC to cached `+faststart` MP4 and serves RFC-7233 `206` ranges (`416` on out-of-range); falls back to direct proxy using `yt-dlp -j` exact headers |
| `/download/<video_id>.mp4[?quality=360|720&title=...&inline=1]` | `GET`, `HEAD` | Serves MP4 with `Content-Disposition: attachment` (or `inline` if `inline=1`) for saving/offline playback (`360` streams directly from RAM; `720` reuses/creates cached remuxed MP4) |
| `/client-log?m=<msg>` | `GET` | Diagnostic beacon logging playback/error events + `User-Agent` to stdout (quiet for non-errors unless `DEBUG_LOGS=1`) |
| `/*` | `GET`, `HEAD` | Static assets from `public/` (safe subpath check; `index.html` served with `Cache-Control: no-store, max-age=0` to avoid stale iOS Home Screen shells) |

### Validation & Security Notes

- Playlist URLs are validated by `normalize_playlist_url()` (only `youtube.com`, `www.youtube.com`, `m.youtube.com`, `music.youtube.com` with `list=<id>` matching `^[A-Za-z0-9_-]{10,64}$`, or raw playlist ID).
- Channel URLs, handles, and IDs are validated by `normalize_channel_url()` (`@handle`, `UC...` 24-char ID, or YouTube channel URL paths); plain text names are searched via YouTube's channels-only filter (`sp=EgIQAg==`).
- Video IDs are strictly validated against `^[A-Za-z0-9_-]{6,20}$` before invoking `yt-dlp` or fetching thumbnails.
- **No built-in authentication:** Do not expose port `3691` publicly without Cloudflare Access / VPN / reverse-proxy auth.
- Do not hardcode passwords, cookies, or secrets in the repository.

## Strict iOS 9.3.5 / 10.3.3 Compatibility Rules

Rules proven on legacy **iPad hardware running iOS 9.3.5** (`AppleWebKit/601.1.46`) and **iOS 10.3.3**:

### JavaScript (`public/app.js`) — Strict ES5 Only
- Use `var`, `function () {}`, `XMLHttpRequest`, string `+` concatenation, and classic `for` loops.
- **Never use:** `let`, `const`, arrow functions (`=>`), template literals (`` ` ``), `fetch()`, `Promise`, `async`/`await`, `class`, `for..of`, destructuring, spread `...`, `Object.assign`, `.includes()`, or `.find()`.
- Wrap `window.localStorage` in `try/catch` (throws in iOS 9 Private Browsing).
- Call `video.pause(); video.setAttribute("src", url); video.load(); video.play();` **synchronously inside the user tap handler** so iOS 9 allows playback.
- Use inline `<svg>` icons instead of newer Unicode emojis (missing on iOS 9/10 fonts).
- For clipboard copy (`Pull` modal), use a pre-selected `<textarea>` + synchronous `document.execCommand("copy")` inside the tap handler (`navigator.clipboard.writeText` is unavailable before iOS 13.4).
- Bump `?v=<n>` on `styles.css` and `app.js` in `public/index.html` whenever modifying assets so Safari reloads cleanly.

### CSS (`public/styles.css`) — iOS 9 Safari Safe
- **Never use:** CSS custom properties (`var(--x)`), CSS Grid (`display: grid`), flexbox `gap`, `aspect-ratio`, `inset`, or `backdrop-filter`.
- Use classic 16:9 `height: 0; padding-bottom: 56.25%` container for the video frame.
- Use `-webkit-overflow-scrolling: touch` on scrollable panes.

### Streaming & Remuxing (`server.py`) — Proven iOS Safari Fixes
- **Why `hd` mode remuxes (`ffmpeg -c copy -movflags +faststart`):** YouTube no longer serves progressive 720p MP4 (format `22`) on most videos — 720p video (`136`, H.264 `avc1`) and audio (`140`, AAC-LC `mp4a`) are separate DASH tracks. Remuxing with `-c copy` avoids CPU-heavy re-encoding, moves the `moov` atom to byte 0 for instant seeking, and serves exact local byte ranges.
- **Per-video lock (`_get_video_lock`) + global `MAX_CONCURRENT_YTDLP` semaphore + process-group kill (`_run_ytdlp`):** Prevents duplicate/concurrent `yt-dlp` + `node` invocations (which can spike swap on a 1 GB Pi) and kills the entire process group on timeout so `node` is never orphaned.
- **Direct fallback fixes:** Use `yt-dlp -j` (not `-g`) to reuse exact `http_headers` (`User-Agent`, etc.) and `filesize`; never fall back to video-only `/best[ext=mp4]`; probe upstream with `Range: bytes=0-1` (not `bytes=0-0`); return `502`/retry on `HEAD` errors instead of `200 OK` without `Content-Length`.
- Always return **`206 Partial Content`** with explicit **`Content-Range: bytes <start>-<end>/<total>`**, **`Content-Length`**, **`Accept-Ranges: bytes`**, and **`Cache-Control: public, max-age=3600`** (older iOS CoreMedia rejects `no-cache` or `200 OK` on ranged requests).
- Auto-retry once with a fresh `yt-dlp -j` URL when upstream `googlevideo.com` returns `403` or `410` (expired signed URL).
- Format selectors strictly require H.264 (`avc1`) + AAC (`mp4a`) (never VP9/AV1 or video-only) because **iPad 2/3 (A5/A5X)** and **iPad 4 (A6X)** decode H.264/AAC in hardware.
- Keep `yt-dlp` up to date (`>= 2026.12.12`) with a JS runtime (`deno` locally, `nodejs` in Alpine Docker) — older `yt-dlp` builds (e.g. `2026.07.04`) fall back to `ANDROID_VR` and hit `HTTP 403 Forbidden` on `googlevideo.com`.

## Known Limitations

- **Private / unlisted / age-restricted / DRM videos:** Cannot be fetched without cookies or auth; `[Deleted video]` and `[Private video]` entries are skipped automatically.
- **iOS 9.3.5 `ended` → Auto-Play:** After the user taps Play once to unlock the `<video>` element, `ended` calls `prepareVideo(next, true)` to auto-advance. If iOS 9 blocks background tab autoplay or after a long network stall, tapping Play resumes immediately.
- **First-play delay in `hd` mode (~4–6 s per uncached video):** Because 720p requires downloading separate H.264 + AAC tracks and remuxing with `-movflags +faststart`, the first play of an uncached video pauses briefly while preparing. Replays and seeks are instant once cached.
- **YouTube format availability & JS challenges:** Requires an up-to-date `yt-dlp` (`>= 2026.12.12`) + JS runtime (`deno` or `node`) for signature extraction. Older versions hit `403 Forbidden` on `googlevideo.com` while thumbnails from `i.ytimg.com` still load fine. Rebuild with `docker compose build --no-cache` if YouTube changes extraction logic again.
- **No automated test suite yet.**

## Verification Checklist

```bash
# 1. Python syntax check
python3 -m py_compile server.py && rm -rf __pycache__

# 2. Strict ES5 / CSS compatibility scan (expect zero matches)
grep -nE "\b(let|const|async|await)\b|=>|\`|\bfetch\(|\bPromise\b|\.includes\(|\.find\(|Object\.assign" public/app.js
grep -nE "var\(|display:\s*grid|backdrop-filter|\bgap:|aspect-ratio" public/styles.css

# 3. Smoke-test HTTP server
PORT=3691 python3 server.py &
PID=$!
sleep 1
curl -sS "http://127.0.0.1:3691/health"
curl -sS -o /dev/null -w "%{http_code}\n" "http://127.0.0.1:3691/"
curl -sS -o /dev/null -w "%{http_code}\n" "http://127.0.0.1:3691/app.js"
kill "$PID"
```
