# YouTube Lite

A lightweight, self-hosted web app I built so **old iPads** (like **iPad 2/3 on iOS 9.3.5** and **iPad 4 on iOS 10.3.3**) can still browse and watch YouTube videos, playlists, and channels cleanly — **with no jailbreak, no 7-day sideload expiry, and no YouTube Data API key**.

## Why I Built This

Modern YouTube apps and the YouTube website no longer work on legacy iOS 9 and iOS 10 devices because of:
- Dropped app support and discontinued official clients
- Expired root TLS certificates and modern TLS requirements on `youtube.com`, `googlevideo.com`, and `i.ytimg.com`
- Heavy modern JavaScript bundles that old WebKit engines (`AppleWebKit/601`) cannot parse or run

YouTube Lite keeps those iPads useful by moving YouTube extraction, TLS, and optional 720p remuxing onto a small local server (like a Raspberry Pi), while serving a **strict ES5 HTML5 `<video>` client** over simple HTTP on your LAN (or behind Cloudflare Access / a VPN).

## Features

- **Load Public Playlists:** Paste any `youtube.com/playlist?list=...` URL or raw `PL...` playlist ID.
- **Predefined Favorite Channels Dropdown (server-side):** Populate `data/fav_channels.json` (see `fav_channels.example.json`) to show a **★ Channels** selector in the top bar; selecting a channel fills the search box with its name and loads its videos automatically.
- **Published Date & Clickable Channel Name:** Every video in the queue and now-playing bar shows its approximate published date and clickable channel name (no description clutter). Clicking any video's channel name opens that channel's videos in a new browser tab with the channel name prepopulated in the search box (`/?channel=...&name=...`).
- **Native Hardware H.264/AAC Playback:** Streams strictly H.264 (`avc1`) + AAC (`mp4a`) MP4s with RFC-7233 `206 Partial Content` byte-range support so legacy iOS Safari plays and scrubs smoothly.
- **Two Switchable Streaming Modes (in the UI):**
  - **Remux (720p):** Downloads separate native 720p H.264 + AAC tracks and remuxes them with `ffmpeg -c copy -movflags +faststart` (zero re-encoding!) into a bounded LRU cache (`VIDEO_CACHE_MAX_MB`), then serves exact local byte ranges.
  - **Direct (360p):** Pure RAM pass-through proxy of progressive format `18` using exact `yt-dlp -j` headers — zero disk writes and faster first start.
- **Split-Pane Player UI:** `<video controls playsinline webkit-playsinline>` on the left, scrollable **Up Next / All / Channel** queue on the right (stacks vertically on portrait screens).
- **Controls & Bookmarks:** Prev / Play-Pause / Next, **Auto-Play**, **Shuffle**, **Repeat** (`Off` / `All` / `One`), **Playback Speed** (`0.75x`–`2x`, remembered across refreshes), **Fullscreen** (`webkitEnterFullscreen` on iOS), and server-side saved bookmarks (`data/playlists.json`).
- **Icon Filters & Video Flags (server-side):** Compact icon-only filter bar (**All**, **Unplayed**, **Favorites**, **Archived**) with per-video quick toggles stored in `data/video_meta.json` (shared across devices; videos are automatically marked played when they finish).
- **Watch History (server-side):** Click **History** in the top bar to review recently played videos (with watched time, play count, and completed status), replay them instantly, remove individual entries, or clear history (`data/watch_history.json`).
- **Global Favorites (★):** Click the **★** icon next to **History** to view all favorited videos across every channel and playlist (synced across devices).
- **Shared Clipboard (`Pull`):** Send any URL or text from your phone via `GET http://<server>:3691/clip?text=<url_or_text>` (or `/api/clip?text=...`), then tap **Pull** on your iPad to view and copy it directly to the iOS clipboard (plus quick **Open** / **Load Here** buttons for YouTube links).
- **Thumbnail Proxy:** Serves video thumbnails via `/thumb/<video_id>.jpg` so old iPads never hit TLS errors on `i.ytimg.com`.
- **Raspberry Pi Friendly:**
  - Low idle footprint (~15 MiB RAM, ~0.03% CPU on a 1 GB Pi)
  - `MAX_CONCURRENT_YTDLP=1` semaphore + per-video locking + process-group timeout kills to prevent orphaned `node` processes and swap thrashing
  - Quiet default stdout logging (`DEBUG_LOGS=1` for troubleshooting) and capped Docker `json-file` log rotation (`1m × 2`) to minimize SD-card wear
  - Read-only bind mounts for `server.py` and `public/` so updates don't require rebuilding the image

## Quick Start

### Docker (Recommended — Raspberry Pi / Linux / macOS)

```bash
git clone https://github.com/nk-gears/youtube-lite.git
cd youtube-lite
docker compose up -d --build
```

Open `http://<server-ip>:3691` on your iPad and optionally use **Share → Add to Home Screen**.

### Local (macOS / Linux)

Requires Python 3, an up-to-date `yt-dlp` (`>= 2026.12.12`), a JS runtime (`deno` or `node`) for YouTube's JS challenge solver, and optionally `ffmpeg` for 720p remuxing.

```bash
python3 server.py
# Open http://127.0.0.1:3691
```

## Configuration (Environment Variables)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `PORT` | `3691` | HTTP listen port |
| `STREAM_MODE` | `hd` | Default mode: `hd` (720p cached remux) or `direct` (360p RAM proxy) |
| `TARGET_HEIGHT` | `720` | Preferred H.264 video height |
| `VIDEO_CACHE_MAX_MB` | `600` | Max LRU cache size on disk (oldest `.mp4` evicted automatically) |
| `MAX_CONCURRENT_YTDLP` | `1` | Max simultaneous `yt-dlp` / JS-solver invocations |
| `MAX_PLAYLIST_ITEMS` | `200` | Max videos fetched per playlist or channel |
| `DEFAULT_PLAYLIST_URL` | `""` | Optional playlist URL/ID loaded on page open |
| `YTDLP_COOKIES_FILE` | `""` | Optional path to a Netscape `cookies.txt` file |
| `DEBUG_LOGS` | unset | Set to `1` to enable verbose HTTP/range/cache stdout logs |

## Security Note

YouTube Lite has **no built-in authentication**. Run it on your private LAN, behind a VPN, or behind **Cloudflare Access** if exposing it via Cloudflare Tunnel. Never commit `data/` or `cookies.txt`.

## Keeping `yt-dlp` Updated

YouTube periodically changes player extraction logic. If videos stop playing with `403 Forbidden` (while thumbnails still load), rebuild to pull the latest `yt-dlp`:

```bash
docker compose build --no-cache && docker compose up -d
```

For contributor details, API endpoints, and strict iOS 9 ES5/CSS rules, see [AGENTS.md](AGENTS.md).
