# CONTEXT.md

Project status and handoff context for **YouTube Lite**.
For full architecture, API contract, env vars, and ES5/iOS 9 compatibility rules, read **[AGENTS.md](AGENTS.md)**.

---

## Current Status

### Completed & Verified
- `server.py` — Python 3 stdlib HTTP server + `yt-dlp` + optional `ffmpeg` backend:
  - Playlist loading (`/api/playlist`) and channel video lookup (`/api/channel` by name, `@handle`, `UC...` ID, or URL).
  - Saved playlist/channel bookmarks in `data/playlists.json`.
  - **`Remux (720p)` mode** (`hd`, default when `ffmpeg` is available): downloads & remuxes native H.264 (`136`) + AAC-LC (`140`) tracks using `-c copy -movflags +faststart` into a bounded LRU cache (`VIDEO_CACHE_MAX_MB=600`), served with RFC-7233 `206 Partial Content` ranges (`416` on out-of-range).
  - **`Direct (360p)` mode** (`?mode=direct`): proxies progressive MP4 via `yt-dlp -j` exact headers directly through RAM with zero disk writes.
  - Per-video locking + global `MAX_CONCURRENT_YTDLP=1` semaphore + process-group timeout kills (`_run_ytdlp`) to prevent orphaned `node` processes and swap thrashing on 1 GB RAM boards.
  - Quiet default stdout logging (`DEBUG_LOGS=1` for verbose diagnostics) + Docker `json-file` log rotation (`max-size: 1m`, `max-file: 2`).
- `public/index.html`, `public/styles.css`, `public/app.js`, `public/apple-touch-icon.png` — strict ES5 / iOS 9.3.5 & 10.3.3 Safari client:
  - Split-pane UI with HTML5 `<video controls playsinline webkit-playsinline>`, Prev / Play-Pause / Next, Auto-Play, Shuffle, Repeat, **Mode toggle (`Remux` vs `Direct`)**, **Fullscreen** (`webkitEnterFullscreen`), clickable channel link (`/?channel=...` in a new tab), and **`Up Next` / `All` / `Channel`** tabs.
- `Dockerfile` (`python:3.12-alpine` + `ffmpeg` + `nodejs` + `yt-dlp[default]`), `docker-compose.yml` (port `3691`, read-only bind mounts for `server.py` and `public/`, capped logging), `.dockerignore`, `.gitignore`, `README.md`, `AGENTS.md`.
- Verified locally on macOS and deployed on a 1 GB RAM `aarch64` Raspberry Pi (idle ~`15 MiB` RAM / `0.03%` CPU).

### Key Legacy iOS Lessons
- `Range: bytes=0-1` probe instead of `bytes=0-0`
- Explicit `206 Partial Content` + `Content-Range` + `Cache-Control: public, max-age=3600`
- `video.pause(); video.setAttribute("src", url); video.load(); video.play();` called synchronously inside the user tap handler
- All thumbnails and video streams proxied through the backend so old iPads avoid expired root CAs / modern TLS errors
- Keep `yt-dlp` updated (`>= 2026.12.12`) with a JS runtime (`deno` locally, `nodejs` in Alpine Docker) to avoid `HTTP 403 Forbidden` on `googlevideo.com`
