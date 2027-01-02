#!/usr/bin/env python3
"""
YouTube Lite Server (Python 3 stdlib + yt-dlp CLI + optional ffmpeg).
- Serves strict ES5 / iOS 9.3.5 & 10.3.3 Safari web client from ./public
- Fetches public YouTube playlists via `yt-dlp --flat-playlist --dump-single-json`
  (no YouTube Data API key required)
- HD mode (default when ffmpeg is installed): downloads & remuxes native H.264
  720p (avc1) + AAC (mp4a) tracks with `-c copy -movflags +faststart` (zero
  re-encoding, very low CPU on Raspberry Pi 4) into a bounded LRU cache and
  serves exact RFC-7233 206 Partial Content byte ranges for iOS 9/10 Safari
- Direct fallback mode: resolves progressive H.264/AAC MP4 via `yt-dlp -j`
  (reusing exact http_headers & filesize) and proxies with RFC-7233 206 ranges
- Proxies /thumb/<video_id>.jpg so old iPads avoid expired TLS root certs on i.ytimg.com
- Stores saved playlist bookmarks in /data/playlists.json
"""

import glob
import ipaddress
import json
import mimetypes
import os
import posixpath
import re
import shutil
import signal
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LISTEN_HOST = os.environ.get("LISTEN_HOST", "0.0.0.0")
LISTEN_PORT = int(os.environ.get("PORT", "3691"))
PUBLIC_DIR = os.environ.get(
    "PUBLIC_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "public"),
)
DATA_DIR = os.environ.get(
    "DATA_DIR",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "data"),
)
DEFAULT_PLAYLIST_URL = os.environ.get("DEFAULT_PLAYLIST_URL", "").strip()
YT_DLP_BIN = os.environ.get("YT_DLP_BIN", "yt-dlp")
FFMPEG_BIN = os.environ.get("FFMPEG_BIN", "ffmpeg")
YTDLP_COOKIES_FILE = os.environ.get("YTDLP_COOKIES_FILE", "").strip()
MAX_PLAYLIST_ITEMS = int(os.environ.get("MAX_PLAYLIST_ITEMS", "200"))
PLAYLIST_CACHE_TTL = int(os.environ.get("PLAYLIST_CACHE_TTL", "900"))   # 15 min
STREAM_CACHE_TTL = int(os.environ.get("STREAM_CACHE_TTL", "7200"))      # 2 hr
TARGET_HEIGHT = int(os.environ.get("TARGET_HEIGHT", "720"))
VIDEO_CACHE_DIR = os.environ.get("VIDEO_CACHE_DIR", os.path.join(DATA_DIR, "video_cache"))
VIDEO_CACHE_MAX_MB = int(os.environ.get("VIDEO_CACHE_MAX_MB", "600"))
REMUX_TIMEOUT = int(os.environ.get("REMUX_TIMEOUT", "180"))
MAX_CONCURRENT_YTDLP = max(1, int(os.environ.get("MAX_CONCURRENT_YTDLP", "1")))
CHUNK_SIZE = 65536
PLAYLISTS_FILE = os.path.join(DATA_DIR, "playlists.json")
VIDEO_META_FILE = os.path.join(DATA_DIR, "video_meta.json")
FAV_CHANNELS_FILE = os.environ.get("FAV_CHANNELS_FILE", os.path.join(DATA_DIR, "fav_channels.json"))
WATCH_HISTORY_FILE = os.path.join(DATA_DIR, "watch_history.json")
MAX_WATCH_HISTORY = max(10, int(os.environ.get("MAX_WATCH_HISTORY", "150")))
CLIPBOARD_FILE = os.path.join(DATA_DIR, "clipboard.json")
MAX_CLIPBOARD_LEN = int(os.environ.get("MAX_CLIPBOARD_LEN", "16384"))
LAN_BASE_URL = os.environ.get("LAN_BASE_URL", "").strip().rstrip("/")
CAST_HOSTS = [h.strip() for h in os.environ.get("CAST_HOSTS", "").split(",") if h.strip()]

try:
    import pychromecast
    from pychromecast.discovery import stop_discovery as _stop_cast_discovery
    HAS_PYCHROMECAST = True
    try:
        from pychromecast.controllers.youtube import YouTubeController as _YouTubeController
        HAS_YOUTUBE_CAST = True
    except Exception:
        _YouTubeController = None
        HAS_YOUTUBE_CAST = False
    try:
        from pychromecast.config import APP_YOUTUBE as _APP_YOUTUBE
    except Exception:
        _APP_YOUTUBE = "233637DE"
except Exception:
    pychromecast = None
    _stop_cast_discovery = None
    _YouTubeController = None
    _APP_YOUTUBE = "233637DE"
    HAS_PYCHROMECAST = False
    HAS_YOUTUBE_CAST = False

VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,20}$")
PLAYLIST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{10,64}$")
CHANNEL_ID_RE = re.compile(r"^UC[A-Za-z0-9_-]{22}$")
CHANNEL_HANDLE_RE = re.compile(r"^@[A-Za-z0-9._-]{2,50}$")
CHANNEL_PATH_RE = re.compile(r"^/(?:(@[A-Za-z0-9._-]{2,50})|(channel/UC[A-Za-z0-9_-]{22})|(c/[A-Za-z0-9._-]{2,80})|(user/[A-Za-z0-9._-]{2,80}))(?:/(?:videos|featured|shorts|streams|playlists))?/?$")
RANGE_RE = re.compile(r"^\s*bytes=(\d*)-(\d*)\s*$", re.IGNORECASE)

_cache_lock = threading.Lock()
_playlists_lock = threading.Lock()
_meta_lock = threading.Lock()
_fav_channels_lock = threading.Lock()
_history_lock = threading.Lock()
_clip_lock = threading.Lock()
_video_locks_guard = threading.Lock()
_video_locks = {}      # video_id -> threading.Lock()
_ytdlp_sem = threading.Semaphore(MAX_CONCURRENT_YTDLP)
_playlist_cache = {}   # canonical_url -> (expires_at, payload)
_stream_cache = {}     # video_id -> (expires_at, resolved_url, mime, headers, filesize)

STATIC_MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".ico": "image/x-icon",
    ".json": "application/json; charset=utf-8",
}

DEFAULT_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"


def _detect_lan_base_url():
    if LAN_BASE_URL:
        return LAN_BASE_URL
    ip = "127.0.0.1"
    for target in (("8.8.8.8", 80), ("192.168.1.1", 80), ("10.0.0.1", 80)):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect(target)
            cand = sock.getsockname()[0]
            if cand and not cand.startswith("127."):
                ip = cand
                break
        except Exception:
            pass
        finally:
            sock.close()
    return "http://%s:%d" % (ip, LISTEN_PORT)


class CastManager:
    """Lazy, low-memory Chromecast controller (stops mDNS browser after each scan)."""

    def __init__(self):
        self._lock = threading.Lock()
        self._devices = []         # list of dicts: { uuid, name, model, host, port }
        self._devices_expires = 0
        self._cast_infos = {}      # uuid -> CastInfo (pychromecast)
        self._active = None        # pychromecast.Chromecast
        self._active_uuid = ""
        self._active_name = ""
        self._video_id = ""
        self._title = ""
        self._source = "pi"        # "pi" (Default Media Receiver) | "youtube" (YouTube app)
        self._yt_ctrl = None       # cached YouTubeController bound to self._active

    def discover(self, force_refresh=False, timeout=5):
        if not HAS_PYCHROMECAST:
            raise RuntimeError("pychromecast is not installed on the server")
        now = time.time()
        with self._lock:
            if not force_refresh and self._devices and self._devices_expires > now:
                return list(self._devices)

        known = CAST_HOSTS if CAST_HOSTS else None
        chromecasts, browser = pychromecast.get_chromecasts(timeout=timeout, known_hosts=known)
        try:
            found = []
            info_map = {}
            for cc in chromecasts:
                ci = cc.cast_info
                uid = str(ci.uuid)
                name = str(ci.friendly_name or ci.host or uid)
                found.append({
                    "uuid": uid,
                    "name": name,
                    "model": str(ci.model_name or ""),
                    "host": str(ci.host or ""),
                    "port": int(ci.port or 8009),
                })
                info_map[uid] = cc
                # Disconnect unused probe instances immediately to keep Pi RAM low
                if not self._active_uuid or uid != self._active_uuid:
                    try:
                        cc.disconnect(timeout=1)
                    except Exception:
                        pass
            found.sort(key=lambda d: d["name"].lower())
        finally:
            try:
                if _stop_cast_discovery and browser:
                    _stop_cast_discovery(browser)
            except Exception:
                pass

        with self._lock:
            self._devices = found
            self._cast_infos = {uid: cc.cast_info for uid, cc in info_map.items()}
            self._devices_expires = time.time() + 60
            return list(found)

    def _resolve_device(self, device_ref=""):
        ref = str(device_ref or "").strip()
        target_dev = None
        with self._lock:
            for d in self._devices:
                if (not ref) or d["uuid"] == ref or d["name"].lower() == ref.lower() or d["host"] == ref:
                    target_dev = d
                    break
        if target_dev is None:
            self.discover(force_refresh=True, timeout=5)
            with self._lock:
                for d in self._devices:
                    if (not ref) or d["uuid"] == ref or d["name"].lower() == ref.lower() or d["host"] == ref:
                        target_dev = d
                        break
        if target_dev is None:
            raise LookupError("Chromecast device not found on LAN.")
        return target_dev

    def _connect_device(self, target_dev):
        with self._lock:
            need_new = (self._active is None or self._active_uuid != target_dev["uuid"])
            old = self._active if need_new else None
            cc = None if need_new else self._active

        if old is not None:
            try:
                old.disconnect(timeout=2)
            except Exception:
                pass

        if cc is None:
            cc = pychromecast.get_chromecast_from_host(
                (target_dev["host"], target_dev["port"], target_dev["uuid"], target_dev["model"], target_dev["name"])
            )
            cc.wait(timeout=10)
            with self._lock:
                self._active = cc
                self._active_uuid = target_dev["uuid"]
                self._active_name = target_dev["name"]
                self._yt_ctrl = None
        return cc

    def attach(self, device_ref=""):
        """Non-destructively attach to a Chromecast to control whatever is already playing."""
        if not HAS_PYCHROMECAST:
            raise RuntimeError("pychromecast is not installed on the server")
        target_dev = self._resolve_device(device_ref)
        cc = self._connect_device(target_dev)
        mc = cc.media_controller
        try:
            mc.update_status()
            if getattr(mc.status, "last_updated", None) is None:
                time.sleep(0.8)
        except Exception:
            pass
        app_id = str(getattr(cc, "app_id", None) or "")
        st_title = str(getattr(mc.status, "title", None) or "")
        with self._lock:
            if app_id == _APP_YOUTUBE:
                self._source = "youtube"
            if st_title:
                self._title = st_title[:140]
        return self.status()

    def play_media(self, device_ref, video_id, title="", mode="direct", start_time=0, source="pi"):
        # Connect fresh using get_chromecast_from_host or cached CastInfo
        if not HAS_PYCHROMECAST:
            raise RuntimeError("pychromecast is not installed on the server")
        use_source = "youtube" if str(source or "").strip().lower() == "youtube" else "pi"
        if use_source == "youtube" and not HAS_YOUTUBE_CAST:
            raise RuntimeError("YouTube direct cast controller is not available on this server")
        target_dev = self._resolve_device(device_ref)
        with self._lock:
            prev_source = self._source
        cc = self._connect_device(target_dev)
        with self._lock:
            yt_ctrl = self._yt_ctrl

        mc = cc.media_controller
        if use_source == "youtube":
            if yt_ctrl is None:
                yt_ctrl = _YouTubeController(timeout=15)
                cc.register_handler(yt_ctrl)
                with self._lock:
                    self._yt_ctrl = yt_ctrl
            try:
                yt_ctrl.play_video(video_id)
            except Exception:
                # Stale Lounge session: force fresh screen_id/session once
                yt_ctrl._session = None
                yt_ctrl._screen_id = None
                yt_ctrl.play_video(video_id)
            try:
                mc.block_until_active(timeout=12)
            except Exception:
                pass
            if float(start_time or 0) >= 5:
                try:
                    mc.seek(float(start_time))
                except Exception:
                    pass
        else:
            if prev_source == "youtube":
                try:
                    cc.quit_app()
                    time.sleep(0.5)
                except Exception:
                    pass
                with self._lock:
                    self._yt_ctrl = None
            base = _detect_lan_base_url()
            use_mode = "remux" if mode in ("hd", "remux") else "direct"
            media_url = "%s/stream/%s.mp4?mode=%s" % (base, urllib.parse.quote(video_id), use_mode)
            thumb_url = "%s/thumb/%s.jpg" % (base, urllib.parse.quote(video_id))
            mc.play_media(
                media_url,
                "video/mp4",
                title=(title or video_id)[:140],
                thumb=thumb_url,
                current_time=max(0, float(start_time or 0)),
            )
            try:
                mc.block_until_active(timeout=12)
            except Exception:
                pass

        with self._lock:
            self._video_id = video_id
            self._title = (title or video_id)[:140]
            self._source = use_source
        return self.status()

    def _get_active(self):
        with self._lock:
            if self._active is None:
                raise LookupError("No active Chromecast session")
            return self._active

    def pause(self):
        cc = self._get_active()
        cc.media_controller.pause()
        return self.status()

    def resume(self):
        cc = self._get_active()
        cc.media_controller.play()
        return self.status()

    def stop(self, disconnect=False):
        with self._lock:
            cc = self._active
        if cc is not None:
            try:
                cc.media_controller.stop()
            except Exception:
                pass
            if disconnect:
                try:
                    cc.quit_app()
                except Exception:
                    pass
                try:
                    cc.disconnect(timeout=2)
                except Exception:
                    pass
                with self._lock:
                    self._active = None
                    self._active_uuid = ""
                    self._active_name = ""
                    self._video_id = ""
                    self._title = ""
                    self._source = "pi"
                    self._yt_ctrl = None
        return self.status()

    def seek(self, target_time=None, delta=None):
        cc = self._get_active()
        mc = cc.media_controller
        try:
            mc.update_status()
        except Exception:
            pass
        st = mc.status
        if target_time is not None:
            pos = max(0.0, float(target_time))
        else:
            cur = float(getattr(st, "current_time", 0) or 0)
            pos = max(0.0, cur + float(delta or 0))
        dur = getattr(st, "duration", None)
        if dur and dur > 0:
            pos = min(pos, float(dur) - 1.0) if float(dur) > 1.0 else 0.0
        mc.seek(pos)
        return self.status()

    def set_volume(self, level=None, muted=None):
        cc = self._get_active()
        if level is not None:
            v = max(0.0, min(1.0, float(level) / 100.0))
            cc.set_volume(v)
        if muted is not None:
            cc.set_volume_muted(bool(muted))
        return self.status()

    def status(self):
        if not HAS_PYCHROMECAST:
            return {"available": False, "active": False, "error": "pychromecast not installed"}
        with self._lock:
            cc = self._active
            uid = self._active_uuid
            name = self._active_name
            vid = self._video_id
            title = self._title
            source = self._source
        if cc is None:
            return {
                "available": True,
                "youtube_direct_available": HAS_YOUTUBE_CAST,
                "active": False,
                "device": "",
                "device_uuid": "",
                "source": source,
                "lan_base_url": _detect_lan_base_url(),
            }
        try:
            mc = cc.media_controller
            st = mc.status
            cs = cc.status
            vol = getattr(cs, "volume_level", None)
            adj = getattr(st, "adjusted_current_time", None)
            cur = float(adj if adj is not None else (getattr(st, "current_time", 0) or 0))
            app_id = str(getattr(cc, "app_id", None) or "")
            app_name = str(getattr(cc, "app_display_name", None) or "")
            live_source = "youtube" if app_id == _APP_YOUTUBE else source
            return {
                "available": True,
                "youtube_direct_available": HAS_YOUTUBE_CAST,
                "active": True,
                "device": name,
                "device_uuid": uid,
                "app_id": app_id,
                "app_name": app_name,
                "video_id": vid,
                "source": live_source,
                "title": str(getattr(st, "title", None) or title or ""),
                "player_state": str(getattr(st, "player_state", None) or "UNKNOWN"),
                "idle_reason": str(getattr(st, "idle_reason", None) or ""),
                "current_time": cur,
                "duration": float(getattr(st, "duration", 0) or 0),
                "volume_level": int(round(float(vol) * 100)) if vol is not None else 50,
                "volume_muted": bool(getattr(cs, "volume_muted", False)),
                "lan_base_url": _detect_lan_base_url(),
            }
        except Exception as e:
            return {
                "available": True,
                "active": False,
                "device": name,
                "device_uuid": uid,
                "error": str(e),
            }


_cast_mgr = CastManager()


def _detect_js_runtime():
    forced = os.environ.get("YT_DLP_JS_RUNTIME", "").strip()
    if forced:
        return forced
    for candidate in ("deno", "node"):
        if shutil.which(candidate):
            return candidate
    return ""


def _has_ffmpeg():
    return shutil.which(FFMPEG_BIN) is not None


JS_RUNTIME = _detect_js_runtime()
HAS_FFMPEG = _has_ffmpeg()
_raw_stream_mode = os.environ.get("STREAM_MODE", "hd").strip().lower()
STREAM_MODE = _raw_stream_mode if _raw_stream_mode in ("hd", "direct") else "hd"
if STREAM_MODE == "hd" and not HAS_FFMPEG:
    STREAM_MODE = "direct"
DEBUG_LOGS = os.environ.get("DEBUG_LOGS", "").strip() in ("1", "true", "yes")


def _dlog(msg):
    if DEBUG_LOGS:
        print(msg, flush=True)


def _ytdlp_base_args():
    args = [YT_DLP_BIN, "--no-playlist", "--no-warnings"]
    if JS_RUNTIME:
        args += ["--js-runtimes", JS_RUNTIME]
    if YTDLP_COOKIES_FILE and os.path.isfile(YTDLP_COOKIES_FILE):
        args += ["--cookies", YTDLP_COOKIES_FILE]
    return args


def _get_video_lock(video_id):
    with _video_locks_guard:
        lk = _video_locks.get(video_id)
        if lk is None:
            lk = threading.Lock()
            _video_locks[video_id] = lk
        return lk


def _run_ytdlp(cmd, timeout):
    """Run yt-dlp serialized by _ytdlp_sem and kill entire process group on timeout (no orphan node processes)."""
    with _ytdlp_sem:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass
            try:
                proc.communicate(timeout=5)
            except Exception:
                pass
            raise
        return subprocess.CompletedProcess(cmd, proc.returncode, stdout, stderr)


def _hd_format_selector():
    h = TARGET_HEIGHT
    # Prefer native H.264 (avc1) + AAC (mp4a) at target height (720p), then >=720p up to 1080p,
    # then <=720p, then progressive H.264/AAC (e.g. format 18). Never allow video-only or VP9/AV1.
    return (
        "bestvideo[ext=mp4][vcodec^=avc1][height=%d]+bestaudio[ext=m4a][acodec^=mp4a]/"
        "bestvideo[ext=mp4][vcodec^=avc1][height>=%d][height<=1080]+bestaudio[ext=m4a][acodec^=mp4a]/"
        "bestvideo[ext=mp4][vcodec^=avc1][height<=%d]+bestaudio[ext=m4a][acodec^=mp4a]/"
        "best[ext=mp4][vcodec^=avc1][acodec^=mp4a][height>=%d]/"
        "18/"
        "best[ext=mp4][vcodec^=avc1][acodec^=mp4a]/"
        "best[ext=mp4][vcodec!=none][acodec!=none]"
    ) % (h, h, h, h)


def _direct_format_selector():
    h = TARGET_HEIGHT
    # Single progressive MP4 with both H.264 video and AAC audio (no video-only / AV1 fallback)
    return (
        "best[ext=mp4][vcodec^=avc1][acodec^=mp4a][height>=%d]/"
        "best[ext=mp4][vcodec^=avc1][acodec^=mp4a][height<=%d]/"
        "18/"
        "best[ext=mp4][vcodec^=avc1][acodec^=mp4a]/"
        "best[ext=mp4][vcodec!=none][acodec!=none]"
    ) % (h, h)


def _cleanup_tmp_files(video_id):
    pattern = os.path.join(VIDEO_CACHE_DIR, video_id + ".tmp*")
    for path in glob.glob(pattern):
        try:
            os.remove(path)
        except OSError:
            pass


def _prune_video_cache(keep_path=None):
    max_bytes = max(50, VIDEO_CACHE_MAX_MB) * 1024 * 1024
    try:
        entries = []
        total = 0
        for name in os.listdir(VIDEO_CACHE_DIR):
            if not name.endswith(".mp4") or ".tmp" in name:
                continue
            full = os.path.join(VIDEO_CACHE_DIR, name)
            try:
                st = os.stat(full)
            except OSError:
                continue
            entries.append((st.st_mtime, st.st_size, full))
            total += st.st_size
        if total <= max_bytes:
            return
        entries.sort(key=lambda x: x[0])  # oldest first
        for _, size, full in entries:
            if total <= max_bytes:
                break
            if keep_path and os.path.abspath(full) == os.path.abspath(keep_path):
                continue
            try:
                os.remove(full)
                total -= size
                _dlog("[cache] evicted %s (freed %.1fMB)" % (os.path.basename(full), size / 1048576.0))
            except OSError:
                pass
    except OSError:
        pass


def ensure_cached_mp4(video_id):
    """
    Download and remux native H.264/AAC into a faststart progressive MP4 in VIDEO_CACHE_DIR.
    Uses `-c copy -movflags +faststart` (no re-encoding) for minimal CPU usage on Raspberry Pi 4.
    Returns path to cached MP4 file.
    """
    dest = os.path.join(VIDEO_CACHE_DIR, video_id + ".mp4")
    if os.path.isfile(dest) and os.path.getsize(dest) > 0:
        try:
            os.utime(dest, None)
        except OSError:
            pass
        return dest

    lock = _get_video_lock(video_id)
    with lock:
        if os.path.isfile(dest) and os.path.getsize(dest) > 0:
            try:
                os.utime(dest, None)
            except OSError:
                pass
            return dest

        os.makedirs(VIDEO_CACHE_DIR, exist_ok=True)
        _cleanup_tmp_files(video_id)
        tmp_out = os.path.join(VIDEO_CACHE_DIR, video_id + ".tmp.%(ext)s")
        tmp_mp4 = os.path.join(VIDEO_CACHE_DIR, video_id + ".tmp.mp4")
        watch_url = "https://www.youtube.com/watch?v=" + video_id

        cmd = _ytdlp_base_args() + [
            "-f", _hd_format_selector(),
            "--merge-output-format", "mp4",
            "--postprocessor-args", "Merger:-movflags +faststart",
            "--ffmpeg-location", shutil.which(FFMPEG_BIN) or FFMPEG_BIN,
            "--no-progress",
            "-o", tmp_out,
            watch_url,
        ]
        t0 = time.time()
        try:
            proc = _run_ytdlp(cmd, timeout=REMUX_TIMEOUT)
            if proc.returncode != 0 or not os.path.isfile(tmp_mp4) or os.path.getsize(tmp_mp4) == 0:
                err = (proc.stderr or proc.stdout or "yt-dlp remux failed").strip()
                raise RuntimeError(err[:300])
            os.replace(tmp_mp4, dest)
            size_mb = os.path.getsize(dest) / 1048576.0
            _dlog("[cache] ready %s %.1fMB in %.1fs (target=%dp)" % (video_id, size_mb, time.time() - t0, TARGET_HEIGHT))
            _prune_video_cache(keep_path=dest)
            return dest
        finally:
            _cleanup_tmp_files(video_id)


def normalize_playlist_url(raw):
    s = str(raw or "").strip()
    if not s:
        return None, None
    # Direct playlist ID (e.g. PL..., OLAK..., UU...)
    if PLAYLIST_ID_RE.match(s) and "/" not in s and "." not in s:
        return "https://www.youtube.com/playlist?list=" + s, s
    try:
        parsed = urllib.parse.urlsplit(s)
    except Exception:
        return None, None
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https"):
        return None, None
    if host not in ("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"):
        return None, None
    qs = urllib.parse.parse_qs(parsed.query)
    pl_id = (qs.get("list", [""])[0] or "").strip()
    if not pl_id or not PLAYLIST_ID_RE.match(pl_id):
        return None, None
    return "https://www.youtube.com/playlist?list=" + pl_id, pl_id


def normalize_channel_url(raw):
    s = str(raw or "").strip()
    if not s:
        return None, None
    if CHANNEL_ID_RE.match(s):
        return "https://www.youtube.com/channel/" + s + "/videos", s
    if CHANNEL_HANDLE_RE.match(s):
        return "https://www.youtube.com/" + s + "/videos", s
    try:
        parsed = urllib.parse.urlsplit(s)
    except Exception:
        return None, None
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https"):
        return None, None
    if host not in ("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"):
        return None, None
    m = CHANNEL_PATH_RE.match(parsed.path or "")
    if not m:
        return None, None
    base_part = m.group(1) or m.group(2) or m.group(3) or m.group(4)
    ch_key = m.group(1) or (m.group(2).split("/", 1)[1] if m.group(2) else base_part)
    return "https://www.youtube.com/" + base_part + "/videos", ch_key


def resolve_channel_by_name(query):
    """Search YouTube Channels (sp=EgIQAg==) and return (videos_url, channel_id, channel_title)."""
    q = str(query or "").strip()
    if not q or len(q) > 100:
        raise ValueError("Provide a valid YouTube channel name, @handle, or URL.")
    search_url = "https://www.youtube.com/results?search_query=" + urllib.parse.quote_plus(q) + "&sp=EgIQAg%3D%3D"
    cmd = _ytdlp_base_args() + [
        "--flat-playlist",
        "--dump-single-json",
        "--playlist-end", "5",
        search_url,
    ]
    cmd = [c for c in cmd if c != "--no-playlist"]
    proc = _run_ytdlp(cmd, timeout=30)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "Channel search failed").strip()
        raise RuntimeError(err[:300])
    data = json.loads(proc.stdout)
    entries = [e for e in (data.get("entries") or []) if e]
    q_low = q.lower()
    chosen = None
    for entry in entries:
        cid = str(entry.get("id") or entry.get("channel_id") or "").strip()
        title = str(entry.get("title") or entry.get("channel") or "").strip()
        if not CHANNEL_ID_RE.match(cid):
            continue
        if title.lower() == q_low:
            chosen = (cid, title)
            break
        if chosen is None:
            chosen = (cid, title)
    if chosen is None:
        raise LookupError("No YouTube channel found matching: " + q)
    cid, title = chosen
    return "https://www.youtube.com/channel/" + cid + "/videos", cid, title


def load_saved_playlists():
    with _playlists_lock:
        if not os.path.exists(PLAYLISTS_FILE):
            return []
        try:
            with open(PLAYLISTS_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                return data if isinstance(data, list) else []
        except Exception:
            return []


def save_saved_playlists(items):
    with _playlists_lock:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = PLAYLISTS_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(items, f, indent=2, ensure_ascii=False)
        os.replace(tmp, PLAYLISTS_FILE)


def load_video_meta():
    with _meta_lock:
        if not os.path.exists(VIDEO_META_FILE):
            return {}
        try:
            with open(VIDEO_META_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                return data if isinstance(data, dict) else {}
        except Exception:
            return {}


def save_video_meta(meta):
    with _meta_lock:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = VIDEO_META_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(meta, f, indent=2, ensure_ascii=False)
        os.replace(tmp, VIDEO_META_FILE)


def load_fav_channels():
    with _fav_channels_lock:
        if not os.path.exists(FAV_CHANNELS_FILE):
            return []
        try:
            with open(FAV_CHANNELS_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                if not isinstance(data, list):
                    return []
                out = []
                for entry in data:
                    if not isinstance(entry, dict):
                        continue
                    name = str(entry.get("name") or "").strip()
                    query = str(entry.get("query") or entry.get("url") or entry.get("id") or name).strip()
                    cid = str(entry.get("id") or query).strip()
                    raw_type = str(entry.get("type") or "").strip().lower()
                    if not raw_type:
                        raw_type = "remote" if _is_remote_feed_url(query) else "channel"
                    if name and query:
                        row = {"id": cid, "name": name, "query": query}
                        if raw_type == "remote":
                            row["type"] = "remote"
                        out.append(row)
                return out
        except Exception:
            return []


def _is_remote_feed_url(raw):
    s = str(raw or "").strip()
    if not (s.startswith("http://") or s.startswith("https://")):
        return False
    try:
        host = (urllib.parse.urlsplit(s).hostname or "").lower()
    except Exception:
        return False
    if not host:
        return False
    if host in ("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"):
        return False
    return True


def _validate_public_remote_url(raw):
    s = str(raw or "").strip()
    try:
        parsed = urllib.parse.urlsplit(s)
    except Exception:
        raise ValueError("Invalid remote URL")
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("Remote URL must be http:// or https://")
    host = parsed.hostname.lower()
    if host in ("localhost",):
        raise ValueError("Private/local remote URLs are not allowed")
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise RuntimeError("Could not resolve remote host: " + host)
    for info in infos:
        ip_str = info[4][0]
        try:
            ip_obj = ipaddress.ip_address(ip_str)
            if ip_obj.is_private or ip_obj.is_loopback or ip_obj.is_link_local or ip_obj.is_reserved or ip_obj.is_multicast:
                raise ValueError("Private/local remote URLs are not allowed")
        except ValueError as ve:
            if "not allowed" in str(ve):
                raise
    return s


def _extract_youtube_id(raw):
    s = str(raw or "").strip()
    if not s:
        return ""
    if VIDEO_ID_RE.match(s) and "/" not in s and "." not in s and "?" not in s:
        return s
    try:
        parsed = urllib.parse.urlsplit(s)
    except Exception:
        return ""
    host = (parsed.hostname or "").lower()
    if host == "youtu.be":
        cand = (parsed.path or "").lstrip("/").split("/", 1)[0]
        return cand if VIDEO_ID_RE.match(cand) else ""
    if host in ("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"):
        qs = urllib.parse.parse_qs(parsed.query)
        v = (qs.get("v", [""])[0] or "").strip()
        if VIDEO_ID_RE.match(v):
            return v
        m = re.match(r"^/(?:shorts|live|embed|v)/([A-Za-z0-9_-]{6,20})(?:[/?#]|$)", parsed.path or "")
        if m:
            return m.group(1)
    return ""


def _parse_iso_or_ts(val):
    if isinstance(val, (int, float)) and val > 0:
        try:
            ts_int = int(val)
            dt = datetime.fromtimestamp(ts_int, tz=timezone.utc)
            return ts_int, dt.strftime("%Y-%m-%d")
        except (ValueError, OSError, OverflowError):
            return 0, ""
    s = str(val or "").strip()
    if not s:
        return 0, ""
    if len(s) == 8 and s.isdigit():
        try:
            dt = datetime(int(s[0:4]), int(s[4:6]), int(s[6:8]), tzinfo=timezone.utc)
            return int(dt.timestamp()), "%s-%s-%s" % (s[0:4], s[4:6], s[6:8])
        except ValueError:
            return 0, ""
    try:
        iso = s[:-1] + "+00:00" if s.endswith("Z") else s
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp()), dt.strftime("%Y-%m-%d")
    except ValueError:
        m = re.match(r"^(\d{4}-\d{2}-\d{2})", s)
        if m:
            return 0, m.group(1)
    return 0, ""


def fetch_remote_feed(raw_url, display_title="", force_refresh=False):
    url = _validate_public_remote_url(raw_url)
    cache_key = "remote:" + url
    now = time.time()
    if not force_refresh:
        with _cache_lock:
            cached = _playlist_cache.get(cache_key)
            if cached and cached[0] > now:
                payload = dict(cached[1])
                if display_title:
                    payload["title"] = display_title
                return payload

    req = urllib.request.Request(url, headers={"User-Agent": DEFAULT_USER_AGENT, "Accept": "application/json"}, method="GET")
    with urllib.request.urlopen(req, timeout=20) as resp:
        raw_bytes = resp.read(5 * 1024 * 1024)  # 5 MB safety cap
    data = json.loads(raw_bytes.decode("utf-8"))
    if isinstance(data, list):
        entries = data
        feed_title = display_title or "Custom Source"
    elif isinstance(data, dict):
        entries = data.get("items") or data.get("data") or data.get("videos") or data.get("results") or []
        feed_title = display_title or str(data.get("title") or data.get("name") or "Custom Source")
    else:
        raise ValueError("Remote URL must return a JSON array or object with an items list")

    items = []
    seen = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        raw_link = entry.get("link") or entry.get("url") or entry.get("youtube_url") or entry.get("video_url") or ""
        vid = _extract_youtube_id(raw_link) or _extract_youtube_id(entry.get("video_id") or "")
        if not vid or vid in seen:
            continue
        seen.add(vid)
        title = str(entry.get("title") or vid).strip()[:200]
        ch_name = str(entry.get("channel") or entry.get("author") or feed_title).strip()[:120]
        ch_id = str(entry.get("channel_id") or "").strip()
        dur = entry.get("duration")
        dur_sec = int(dur) if isinstance(dur, (int, float)) and dur > 0 else 0
        pub_ts, pub_date = 0, ""
        for dk in ("date", "published_date", "publishedAt", "upload_date", "timestamp"):
            if entry.get(dk):
                pub_ts, pub_date = _parse_iso_or_ts(entry.get(dk))
                if pub_date or pub_ts:
                    break
        items.append({
            "id": vid,
            "title": title,
            "channel": ch_name,
            "channel_id": ch_id if CHANNEL_ID_RE.match(ch_id) else "",
            "duration": dur_sec,
            "published_ts": pub_ts,
            "published_date": pub_date,
            "thumbnail": "/thumb/" + vid + ".jpg",
            "stream_url": "/stream/" + vid + ".mp4",
            "youtube_url": "https://www.youtube.com/watch?v=" + vid,
        })

    payload = {
        "id": url,
        "kind": "remote",
        "title": feed_title,
        "channel": feed_title,
        "url": url,
        "count": len(items),
        "fetched_at": int(now * 1000),
        "items": items,
    }
    with _cache_lock:
        _playlist_cache[cache_key] = (now + PLAYLIST_CACHE_TTL, payload)
    return payload


def save_fav_channels(items):
    with _fav_channels_lock:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = FAV_CHANNELS_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(items, f, indent=2, ensure_ascii=False)
        os.replace(tmp, FAV_CHANNELS_FILE)


def load_watch_history():
    with _history_lock:
        if not os.path.exists(WATCH_HISTORY_FILE):
            return []
        try:
            with open(WATCH_HISTORY_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                return data if isinstance(data, list) else []
        except Exception:
            return []


def save_watch_history(items):
    with _history_lock:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = WATCH_HISTORY_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(items[:MAX_WATCH_HISTORY], f, indent=2, ensure_ascii=False)
        os.replace(tmp, WATCH_HISTORY_FILE)


def load_clipboard():
    with _clip_lock:
        if not os.path.exists(CLIPBOARD_FILE):
            return {"text": "", "updated_at": 0}
        try:
            with open(CLIPBOARD_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, dict):
                    return {
                        "text": str(data.get("text") or ""),
                        "updated_at": int(data.get("updated_at") or 0),
                    }
        except Exception:
            pass
        return {"text": "", "updated_at": 0}


def save_clipboard(text):
    clean = str(text or "")[:MAX_CLIPBOARD_LEN]
    entry = {
        "text": clean,
        "updated_at": int(time.time() * 1000),
    }
    with _clip_lock:
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = CLIPBOARD_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(entry, f, indent=2, ensure_ascii=False)
        os.replace(tmp, CLIPBOARD_FILE)
    return entry


def _extract_published_info(entry):
    """Return (unix_ts_int_or_0, 'YYYY-MM-DD' or '') from a yt-dlp flat-playlist entry."""
    for key in ("upload_date", "release_date"):
        val = str(entry.get(key) or "").strip()
        if len(val) == 8 and val.isdigit():
            try:
                dt = datetime(int(val[0:4]), int(val[4:6]), int(val[6:8]), tzinfo=timezone.utc)
                return int(dt.timestamp()), "%s-%s-%s" % (val[0:4], val[4:6], val[6:8])
            except ValueError:
                pass
    for key in ("timestamp", "release_timestamp"):
        ts = entry.get(key)
        if isinstance(ts, (int, float)) and ts > 0:
            try:
                ts_int = int(ts)
                dt = datetime.fromtimestamp(ts_int, tz=timezone.utc)
                return ts_int, dt.strftime("%Y-%m-%d")
            except (ValueError, OSError, OverflowError):
                pass
    return 0, ""


def fetch_playlist_via_ytdlp(canonical_url, pl_id, force_refresh=False):
    now = time.time()
    if not force_refresh:
        with _cache_lock:
            cached = _playlist_cache.get(canonical_url)
            if cached and cached[0] > now:
                return cached[1]

    cmd = _ytdlp_base_args() + [
        "--flat-playlist",
        "--dump-single-json",
        "--extractor-args", "youtubetab:approximate_date",
        "--playlist-end", str(MAX_PLAYLIST_ITEMS),
        canonical_url,
    ]
    # Remove --no-playlist because we are explicitly fetching a playlist
    cmd = [c for c in cmd if c != "--no-playlist"]

    proc = _run_ytdlp(cmd, timeout=45)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "yt-dlp failed").strip()
        raise RuntimeError(err[:300])

    data = json.loads(proc.stdout)
    entries = data.get("entries") or []
    items = []
    for entry in entries:
        if not entry:
            continue
        vid = str(entry.get("id") or "").strip()
        if not VIDEO_ID_RE.match(vid):
            continue
        title = str(entry.get("title") or "").strip()
        if not title or title in ("[Deleted video]", "[Private video]"):
            continue
        channel = str(entry.get("channel") or entry.get("uploader") or "").strip()
        channel_id = str(entry.get("channel_id") or "").strip()
        duration = entry.get("duration")
        dur_sec = int(duration) if isinstance(duration, (int, float)) and duration > 0 else 0
        pub_ts, pub_date = _extract_published_info(entry)
        items.append({
            "id": vid,
            "title": title,
            "channel": channel,
            "channel_id": channel_id if CHANNEL_ID_RE.match(channel_id) else "",
            "duration": dur_sec,
            "published_ts": pub_ts,
            "published_date": pub_date,
            "thumbnail": "/thumb/" + vid + ".jpg",
            "stream_url": "/stream/" + vid + ".mp4",
            "youtube_url": "https://www.youtube.com/watch?v=" + vid + "&list=" + pl_id,
        })

    payload = {
        "id": pl_id,
        "kind": "playlist",
        "title": str(data.get("title") or "YouTube Playlist"),
        "channel": str(data.get("channel") or data.get("uploader") or ""),
        "url": canonical_url,
        "count": len(items),
        "fetched_at": int(now * 1000),
        "items": items,
    }
    with _cache_lock:
        _playlist_cache[canonical_url] = (now + PLAYLIST_CACHE_TTL, payload)
    return payload


def fetch_channel_via_ytdlp(raw_query, force_refresh=False):
    q = str(raw_query or "").strip()
    if not q:
        raise ValueError("Provide a YouTube channel name, @handle, or URL.")
    cache_key = "channel:" + q.lower()
    now = time.time()
    if not force_refresh:
        with _cache_lock:
            cached = _playlist_cache.get(cache_key)
            if cached and cached[0] > now:
                return cached[1]

    videos_url, ch_id = normalize_channel_url(q)
    fallback_title = q
    if not videos_url:
        videos_url, ch_id, fallback_title = resolve_channel_by_name(q)

    cmd = _ytdlp_base_args() + [
        "--flat-playlist",
        "--dump-single-json",
        "--extractor-args", "youtubetab:approximate_date",
        "--playlist-end", str(MAX_PLAYLIST_ITEMS),
        videos_url,
    ]
    cmd = [c for c in cmd if c != "--no-playlist"]
    proc = _run_ytdlp(cmd, timeout=45)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "yt-dlp channel fetch failed").strip()
        raise RuntimeError(err[:300])

    data = json.loads(proc.stdout)
    raw_title = str(data.get("channel") or data.get("uploader") or data.get("title") or fallback_title).strip()
    # Strip trailing " - Videos" added by yt-dlp on /videos tabs
    if raw_title.endswith(" - Videos"):
        ch_name = raw_title[:-9].strip() or raw_title
    else:
        ch_name = raw_title
    resolved_cid = str(data.get("channel_id") or "").strip()
    if CHANNEL_ID_RE.match(resolved_cid):
        ch_id = resolved_cid

    entries = data.get("entries") or []
    items = []
    for entry in entries:
        if not entry:
            continue
        vid = str(entry.get("id") or "").strip()
        if not VIDEO_ID_RE.match(vid):
            continue
        title = str(entry.get("title") or "").strip()
        if not title or title in ("[Deleted video]", "[Private video]"):
            continue
        entry_ch = str(entry.get("channel") or entry.get("uploader") or ch_name).strip()
        entry_cid = str(entry.get("channel_id") or ch_id or "").strip()
        duration = entry.get("duration")
        dur_sec = int(duration) if isinstance(duration, (int, float)) and duration > 0 else 0
        pub_ts, pub_date = _extract_published_info(entry)
        items.append({
            "id": vid,
            "title": title,
            "channel": entry_ch,
            "channel_id": entry_cid if CHANNEL_ID_RE.match(entry_cid) else "",
            "duration": dur_sec,
            "published_ts": pub_ts,
            "published_date": pub_date,
            "thumbnail": "/thumb/" + vid + ".jpg",
            "stream_url": "/stream/" + vid + ".mp4",
            "youtube_url": "https://www.youtube.com/watch?v=" + vid,
        })

    payload = {
        "id": ch_id,
        "kind": "channel",
        "title": ch_name,
        "channel": ch_name,
        "url": videos_url,
        "count": len(items),
        "fetched_at": int(now * 1000),
        "items": items,
    }
    with _cache_lock:
        _playlist_cache[cache_key] = (now + PLAYLIST_CACHE_TTL, payload)
        _playlist_cache["channel:" + videos_url.lower()] = (now + PLAYLIST_CACHE_TTL, payload)
    return payload


def resolve_stream_info(video_id, force_refresh=False):
    now = time.time()
    if not force_refresh:
        with _cache_lock:
            cached = _stream_cache.get(video_id)
            if cached and cached[0] > now:
                return cached[1], cached[2], cached[3], cached[4]

    lock = _get_video_lock("direct:" + video_id)
    with lock:
        now = time.time()
        if not force_refresh:
            with _cache_lock:
                cached = _stream_cache.get(video_id)
                if cached and cached[0] > now:
                    return cached[1], cached[2], cached[3], cached[4]

        watch_url = "https://www.youtube.com/watch?v=" + video_id
        cmd = _ytdlp_base_args() + [
            "-f", _direct_format_selector(),
            "-j",
            watch_url,
        ]
        proc = _run_ytdlp(cmd, timeout=45)
        if proc.returncode != 0:
            err = (proc.stderr or proc.stdout or "Failed to resolve stream").strip()
            raise RuntimeError(err[:280])

        info = json.loads(proc.stdout.strip().splitlines()[-1])
        stream_url = str(info.get("url") or "").strip()
        if not stream_url.startswith("http"):
            raise RuntimeError("No playable progressive MP4 URL returned by yt-dlp")

        mime = "video/mp4"
        raw_headers = info.get("http_headers") or {}
        headers = {}
        for k, v in raw_headers.items():
            if isinstance(k, str) and isinstance(v, str) and k.lower() not in ("range", "host", "content-length"):
                headers[k] = v
        if not any(k.lower() == "user-agent" for k in headers):
            headers["User-Agent"] = DEFAULT_USER_AGENT

        filesize = info.get("filesize") or info.get("filesize_approx")
        filesize = int(filesize) if isinstance(filesize, (int, float)) and filesize > 0 else None

        with _cache_lock:
            _stream_cache[video_id] = (now + STREAM_CACHE_TTL, stream_url, mime, headers, filesize)
        return stream_url, mime, headers, filesize


def is_safe_subpath(base, target):
    base_real = os.path.realpath(base)
    target_real = os.path.realpath(target)
    return target_real == base_real or target_real.startswith(base_real + os.sep)


class YouTubeLiteHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        if DEBUG_LOGS:
            super().log_message(format, *args)

    def send_json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            return

    def send_text(self, code, text, content_type="text/plain; charset=utf-8"):
        body = text.encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            return

    def read_request_body(self):
        length = self.headers.get("Content-Length")
        if not length:
            return None
        try:
            n = int(length)
        except ValueError:
            return None
        if n <= 0 or n > 1024 * 1024:
            return None
        return self.rfile.read(n)

    def do_HEAD(self):
        self.route(is_head=True)

    def do_GET(self):
        self.route(is_head=False)

    def do_POST(self):
        self.route(is_head=False)

    def do_DELETE(self):
        self.route(is_head=False)

    def route(self, is_head=False):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path

        if path == "/health":
            self.send_json(200, {
                "ok": True,
                "default_playlist_url": DEFAULT_PLAYLIST_URL,
                "yt_dlp": YT_DLP_BIN,
                "stream_mode": STREAM_MODE,
                "target_height": TARGET_HEIGHT,
                "ffmpeg": HAS_FFMPEG,
                "js_runtime": JS_RUNTIME or None,
                "video_cache_max_mb": VIDEO_CACHE_MAX_MB,
                "cast_available": HAS_PYCHROMECAST,
            })
            return

        if path == "/client-log":
            qs = urllib.parse.parse_qs(parsed.query)
            msg = (qs.get("m", [""])[0] or "")[:400]
            msg_low = msg.lower()
            if DEBUG_LOGS or "error" in msg_low or "reject" in msg_low or "throw" in msg_low:
                ua = (self.headers.get("User-Agent") or "")[:120]
                print("[client] ip=%s msg=%s ua=%s" % (self.client_address[0], msg, ua), flush=True)
            self.send_json(200, {"ok": True})
            return

        if path == "/api/config" and self.command == "GET":
            self.send_json(200, {
                "default_playlist_url": DEFAULT_PLAYLIST_URL,
                "max_playlist_items": MAX_PLAYLIST_ITEMS,
                "stream_mode": STREAM_MODE,
                "target_height": TARGET_HEIGHT,
            })
            return

        if path == "/api/playlist" and self.command == "GET":
            self.handle_playlist(parsed.query)
            return

        if path == "/api/channel" and self.command == "GET":
            self.handle_channel(parsed.query)
            return

        if path == "/api/remote-feed" and self.command == "GET":
            self.handle_remote_feed(parsed.query)
            return

        if path == "/api/saved-playlists" or path.startswith("/api/saved-playlists/"):
            self.handle_saved_playlists(path)
            return

        if path == "/api/video-meta":
            self.handle_video_meta()
            return

        if path == "/api/fav-channels" or path.startswith("/api/fav-channels/"):
            self.handle_fav_channels(path)
            return

        if path == "/api/watch-history" or path.startswith("/api/watch-history/"):
            self.handle_watch_history(path)
            return

        if path == "/api/clip" or path == "/clip":
            self.handle_clip(parsed.query, plain_mode=(path == "/clip"))
            return

        if path.startswith("/api/cast/"):
            self.handle_cast(path[len("/api/cast/"):], parsed.query)
            return

        if path.startswith("/thumb/"):
            self.proxy_thumbnail(path[len("/thumb/"):], is_head=is_head)
            return

        if path.startswith("/stream/"):
            qs = urllib.parse.parse_qs(parsed.query)
            req_mode = (qs.get("mode", [""])[0] or "").strip().lower()
            self.proxy_video_stream(path[len("/stream/"):], is_head=is_head, requested_mode=req_mode)
            return

        if path.startswith("/download/"):
            self.download_video(path[len("/download/"):], parsed.query, is_head=is_head)
            return

        self.serve_static(path, is_head=is_head)

    def handle_playlist(self, query):
        qs = urllib.parse.parse_qs(query)
        raw_url = (qs.get("url", [""])[0] or DEFAULT_PLAYLIST_URL).strip()
        force = (qs.get("refresh", [""])[0] or "") == "1"
        canonical_url, pl_id = normalize_playlist_url(raw_url)
        if not canonical_url:
            self.send_json(400, {"error": "Provide a valid public YouTube playlist URL or list ID."})
            return
        try:
            payload = fetch_playlist_via_ytdlp(canonical_url, pl_id, force_refresh=force)
            self.send_json(200, payload)
        except subprocess.TimeoutExpired:
            self.send_json(504, {"error": "Timed out fetching playlist from YouTube."})
        except Exception as e:
            self.send_json(502, {"error": str(e)})

    def handle_channel(self, query):
        qs = urllib.parse.parse_qs(query)
        raw_q = (qs.get("q", [""])[0] or qs.get("url", [""])[0] or "").strip()
        force = (qs.get("refresh", [""])[0] or "") == "1"
        if not raw_q:
            self.send_json(400, {"error": "Provide a YouTube channel name, @handle, ID, or URL."})
            return
        try:
            payload = fetch_channel_via_ytdlp(raw_q, force_refresh=force)
            self.send_json(200, payload)
        except ValueError as e:
            self.send_json(400, {"error": str(e)})
        except LookupError as e:
            self.send_json(404, {"error": str(e)})
        except subprocess.TimeoutExpired:
            self.send_json(504, {"error": "Timed out fetching channel from YouTube."})
        except Exception as e:
            self.send_json(502, {"error": str(e)})

    def handle_remote_feed(self, query):
        qs = urllib.parse.parse_qs(query)
        raw_url = (qs.get("url", [""])[0] or "").strip()
        title = (qs.get("title", [""])[0] or "").strip()
        force = (qs.get("refresh", [""])[0] or "") == "1"
        if not raw_url:
            self.send_json(400, {"error": "Provide a remote JSON URL."})
            return
        try:
            payload = fetch_remote_feed(raw_url, display_title=title, force_refresh=force)
            self.send_json(200, payload)
        except ValueError as e:
            self.send_json(400, {"error": str(e)})
        except Exception as e:
            self.send_json(502, {"error": "Failed to fetch remote feed: " + str(e)})

    def handle_saved_playlists(self, path):
        parts = [p for p in path.split("/") if p]
        items = load_saved_playlists()

        if len(parts) == 2:
            if self.command == "GET":
                self.send_json(200, {"items": items})
                return
            if self.command == "POST":
                raw = self.read_request_body() or b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except Exception:
                    self.send_json(400, {"error": "Invalid JSON"})
                    return
                raw_target = body.get("url") or body.get("id") or ""
                canonical_url, pl_id = normalize_playlist_url(raw_target)
                kind = "playlist"
                if not canonical_url:
                    canonical_url, pl_id = normalize_channel_url(raw_target)
                    kind = "channel"
                if not canonical_url:
                    self.send_json(400, {"error": "Invalid YouTube playlist or channel URL/ID"})
                    return
                default_title = ("Channel " + pl_id[:12]) if kind == "channel" else ("Playlist " + pl_id[:8])
                title = str(body.get("title") or "").strip() or default_title
                for existing in items:
                    if existing.get("id") == pl_id:
                        existing["title"] = title
                        existing["url"] = canonical_url
                        existing["kind"] = kind
                        save_saved_playlists(items)
                        self.send_json(200, existing)
                        return
                entry = {
                    "id": pl_id,
                    "kind": kind,
                    "title": title,
                    "url": canonical_url,
                    "saved_at": int(time.time() * 1000),
                }
                items.append(entry)
                save_saved_playlists(items)
                self.send_json(201, entry)
                return

        if len(parts) == 3 and self.command == "DELETE":
            pl_id = urllib.parse.unquote(parts[2])
            next_items = [x for x in items if x.get("id") != pl_id]
            if len(next_items) == len(items):
                self.send_json(404, {"error": "Saved playlist not found"})
                return
            save_saved_playlists(next_items)
            self.send_json(200, {"deleted": pl_id})
            return

        self.send_json(405, {"error": "Method not allowed"})

    def handle_video_meta(self):
        if self.command == "GET":
            self.send_json(200, {"items": load_video_meta()})
            return
        if self.command == "POST":
            raw = self.read_request_body() or b"{}"
            try:
                body = json.loads(raw.decode("utf-8"))
            except Exception:
                self.send_json(400, {"error": "Invalid JSON"})
                return
            vid = str(body.get("id") or "").strip()
            if not VIDEO_ID_RE.match(vid):
                self.send_json(400, {"error": "Invalid video ID"})
                return
            meta = load_video_meta()
            curr = meta.get(vid)
            if not isinstance(curr, dict):
                curr = {"fav": False, "archived": False, "played": False}
            entry = {
                "fav": bool(body["fav"]) if "fav" in body else bool(curr.get("fav")),
                "archived": bool(body["archived"]) if "archived" in body else bool(curr.get("archived")),
                "played": bool(body["played"]) if "played" in body else bool(curr.get("played")),
                "updated_at": int(time.time() * 1000),
            }
            # Preserve or save video metadata snapshot so Global Favorites works across channels/playlists
            title = str(body.get("title") or curr.get("title") or "").strip()[:200]
            channel = str(body.get("channel") or curr.get("channel") or "").strip()[:120]
            ch_id = str(body.get("channel_id") or curr.get("channel_id") or "").strip()
            if ch_id and not CHANNEL_ID_RE.match(ch_id):
                ch_id = ""
            dur = body.get("duration")
            dur_sec = int(dur) if isinstance(dur, (int, float)) and dur > 0 else int(curr.get("duration") or 0)
            pub_ts = body.get("published_ts")
            pub_ts_int = int(pub_ts) if isinstance(pub_ts, (int, float)) and pub_ts > 0 else int(curr.get("published_ts") or 0)
            pub_date = str(body.get("published_date") or curr.get("published_date") or "").strip()[:10]
            yt_url = str(body.get("youtube_url") or curr.get("youtube_url") or "").strip()
            if title:
                entry["title"] = title
            if channel:
                entry["channel"] = channel
            if ch_id:
                entry["channel_id"] = ch_id
            if dur_sec:
                entry["duration"] = dur_sec
            if pub_ts_int:
                entry["published_ts"] = pub_ts_int
            if pub_date:
                entry["published_date"] = pub_date
            if yt_url:
                entry["youtube_url"] = yt_url
            if entry["fav"] or entry["archived"] or entry["played"]:
                meta[vid] = entry
            else:
                meta.pop(vid, None)
            save_video_meta(meta)
            self.send_json(200, {"id": vid, "meta": entry})
            return
        self.send_json(405, {"error": "Method not allowed"})

    def handle_fav_channels(self, path):
        parts = [p for p in path.split("/") if p]
        items = load_fav_channels()

        if len(parts) == 2:
            if self.command == "GET":
                self.send_json(200, {"items": items})
                return
            if self.command == "POST":
                raw = self.read_request_body() or b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except Exception:
                    self.send_json(400, {"error": "Invalid JSON"})
                    return
                name = str(body.get("name") or "").strip()
                query = str(body.get("query") or body.get("url") or body.get("id") or name).strip()
                if not name or not query:
                    self.send_json(400, {"error": "Provide channel name and query"})
                    return
                cid = str(body.get("id") or query).strip()
                raw_type = str(body.get("type") or "").strip().lower()
                if not raw_type:
                    raw_type = "remote" if _is_remote_feed_url(query) else "channel"
                for existing in items:
                    if existing.get("id") == cid or existing.get("name", "").lower() == name.lower():
                        existing["id"] = cid
                        existing["name"] = name
                        existing["query"] = query
                        if raw_type == "remote":
                            existing["type"] = "remote"
                        else:
                            existing.pop("type", None)
                        save_fav_channels(items)
                        self.send_json(200, existing)
                        return
                entry = {"id": cid, "name": name, "query": query}
                if raw_type == "remote":
                    entry["type"] = "remote"
                items.append(entry)
                save_fav_channels(items)
                self.send_json(201, entry)
                return

        if len(parts) == 3 and self.command == "DELETE":
            cid = urllib.parse.unquote(parts[2])
            next_items = [x for x in items if x.get("id") != cid]
            if len(next_items) == len(items):
                self.send_json(404, {"error": "Favorite channel not found"})
                return
            save_fav_channels(next_items)
            self.send_json(200, {"deleted": cid})
            return

        self.send_json(405, {"error": "Method not allowed"})

    def handle_watch_history(self, path):
        parts = [p for p in path.split("/") if p]
        items = load_watch_history()

        if len(parts) == 2:
            if self.command == "GET":
                self.send_json(200, {"items": items})
                return
            if self.command == "DELETE":
                save_watch_history([])
                self.send_json(200, {"cleared": True})
                return
            if self.command == "POST":
                raw = self.read_request_body() or b"{}"
                try:
                    body = json.loads(raw.decode("utf-8"))
                except Exception:
                    self.send_json(400, {"error": "Invalid JSON"})
                    return
                vid = str(body.get("id") or "").strip()
                if not VIDEO_ID_RE.match(vid):
                    self.send_json(400, {"error": "Invalid video ID"})
                    return
                now_ms = int(time.time() * 1000)
                existing = None
                remaining = []
                for x in items:
                    if x.get("id") == vid:
                        existing = x
                    else:
                        remaining.append(x)
                inc_play = bool(body.get("increment", True))
                prev_count = int((existing or {}).get("play_count") or 0)
                play_count = (prev_count + 1) if inc_play else max(1, prev_count)
                ch_id = str(body.get("channel_id") or (existing or {}).get("channel_id") or "").strip()
                if ch_id and not CHANNEL_ID_RE.match(ch_id):
                    ch_id = ""
                dur = body.get("duration")
                dur_sec = int(dur) if isinstance(dur, (int, float)) and dur > 0 else int((existing or {}).get("duration") or 0)
                pub_ts = body.get("published_ts")
                pub_ts_int = int(pub_ts) if isinstance(pub_ts, (int, float)) and pub_ts > 0 else int((existing or {}).get("published_ts") or 0)
                completed = bool(body["completed"]) if "completed" in body else bool((existing or {}).get("completed"))
                entry = {
                    "id": vid,
                    "title": str(body.get("title") or (existing or {}).get("title") or vid).strip()[:200],
                    "channel": str(body.get("channel") or (existing or {}).get("channel") or "").strip()[:120],
                    "channel_id": ch_id,
                    "duration": dur_sec,
                    "published_ts": pub_ts_int,
                    "published_date": str(body.get("published_date") or (existing or {}).get("published_date") or "").strip()[:10],
                    "thumbnail": "/thumb/" + vid + ".jpg",
                    "stream_url": "/stream/" + vid + ".mp4",
                    "youtube_url": str(body.get("youtube_url") or (existing or {}).get("youtube_url") or ("https://www.youtube.com/watch?v=" + vid)).strip(),
                    "watched_at": now_ms,
                    "play_count": play_count,
                    "completed": completed,
                }
                next_items = [entry] + remaining[:MAX_WATCH_HISTORY - 1]
                save_watch_history(next_items)
                self.send_json(200, {"item": entry})
                return

        if len(parts) == 3 and self.command == "DELETE":
            vid = urllib.parse.unquote(parts[2])
            next_items = [x for x in items if x.get("id") != vid]
            if len(next_items) == len(items):
                self.send_json(404, {"error": "History item not found"})
                return
            save_watch_history(next_items)
            self.send_json(200, {"deleted": vid})
            return

        self.send_json(405, {"error": "Method not allowed"})

    def handle_clip(self, query, plain_mode=False):
        if self.command == "DELETE":
            entry = save_clipboard("")
            if plain_mode:
                self.send_text(200, "Cleared")
            else:
                self.send_json(200, {"ok": True, "text": entry["text"], "updated_at": entry["updated_at"]})
            return

        if self.command == "GET":
            qs = urllib.parse.parse_qs(query, keep_blank_values=False)
            incoming = None
            for key in ("text", "t", "url", "u"):
                vals = qs.get(key)
                if vals and vals[0] != "":
                    incoming = vals[0]
                    break
            if incoming is not None:
                entry = save_clipboard(incoming)
                if plain_mode:
                    self.send_text(200, "Saved (%d chars)" % len(entry["text"]))
                else:
                    self.send_json(200, {"ok": True, "text": entry["text"], "updated_at": entry["updated_at"], "length": len(entry["text"])})
                return
            entry = load_clipboard()
            if plain_mode:
                self.send_text(200, entry["text"])
            else:
                self.send_json(200, {"ok": True, "text": entry["text"], "updated_at": entry["updated_at"], "length": len(entry["text"])})
            return

        if self.command == "POST":
            raw = self.read_request_body() or b""
            ctype = (self.headers.get("Content-Type") or "").lower()
            text = ""
            if "application/json" in ctype:
                try:
                    body = json.loads(raw.decode("utf-8"))
                    text = str(body.get("text") or body.get("url") or "")
                except Exception:
                    self.send_json(400, {"error": "Invalid JSON"})
                    return
            else:
                try:
                    text = raw.decode("utf-8")
                except Exception:
                    self.send_json(400, {"error": "Invalid UTF-8 body"})
                    return
            entry = save_clipboard(text)
            if plain_mode:
                self.send_text(200, "Saved (%d chars)" % len(entry["text"]))
            else:
                self.send_json(200, {"ok": True, "text": entry["text"], "updated_at": entry["updated_at"], "length": len(entry["text"])})
            return

        self.send_json(405, {"error": "Method not allowed"})

    def handle_cast(self, action, query):
        if not HAS_PYCHROMECAST:
            self.send_json(501, {"available": False, "error": "pychromecast is not installed on this server."})
            return

        if action == "devices" and self.command == "GET":
            qs = urllib.parse.parse_qs(query)
            force = (qs.get("refresh", [""])[0] or "") == "1"
            try:
                devices = _cast_mgr.discover(force_refresh=force)
                self.send_json(200, {"available": True, "items": devices, "lan_base_url": _detect_lan_base_url()})
            except Exception as e:
                self.send_json(502, {"available": True, "error": str(e), "items": []})
            return

        if action == "status" and self.command == "GET":
            self.send_json(200, _cast_mgr.status())
            return

        if self.command != "POST":
            self.send_json(405, {"error": "Method not allowed"})
            return

        raw = self.read_request_body() or b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            self.send_json(400, {"error": "Invalid JSON"})
            return

        try:
            if action == "attach":
                device = str(body.get("device") or "").strip()
                self.send_json(200, _cast_mgr.attach(device))
                return
            if action == "play":
                vid = str(body.get("video_id") or "").strip()
                if not VIDEO_ID_RE.match(vid):
                    self.send_json(400, {"error": "Invalid video ID"})
                    return
                device = str(body.get("device") or "").strip()
                title = str(body.get("title") or vid).strip()
                mode = str(body.get("mode") or STREAM_MODE).strip().lower()
                source = str(body.get("source") or "pi").strip().lower()
                start_time = body.get("start_time") or 0
                st = _cast_mgr.play_media(device, vid, title=title, mode=mode, start_time=start_time, source=source)
                self.send_json(200, st)
                return
            if action == "pause":
                self.send_json(200, _cast_mgr.pause())
                return
            if action == "resume":
                self.send_json(200, _cast_mgr.resume())
                return
            if action == "stop":
                self.send_json(200, _cast_mgr.stop(disconnect=bool(body.get("disconnect"))))
                return
            if action == "seek":
                self.send_json(200, _cast_mgr.seek(target_time=body.get("time"), delta=body.get("delta")))
                return
            if action == "volume":
                self.send_json(200, _cast_mgr.set_volume(level=body.get("level"), muted=body.get("muted")))
                return
            self.send_json(404, {"error": "Unknown cast action"})
        except LookupError as e:
            self.send_json(404, {"error": str(e)})
        except Exception as e:
            self.send_json(502, {"error": str(e)})

    def proxy_thumbnail(self, filename, is_head=False):
        stem, _ = os.path.splitext(os.path.basename(urllib.parse.unquote(filename)))
        if not VIDEO_ID_RE.match(stem):
            self.send_text(404, "Not found")
            return
        thumb_url = "https://i.ytimg.com/vi/" + stem + "/mqdefault.jpg"
        req = urllib.request.Request(thumb_url, headers={"User-Agent": DEFAULT_USER_AGENT}, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = b"" if is_head else resp.read()
                ctype = resp.headers.get("Content-Type", "image/jpeg")
                clen = resp.headers.get("Content-Length") or str(len(data))
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", clen)
                self.send_header("Cache-Control", "public, max-age=86400")
                self.send_header("Connection", "close")
                self.end_headers()
                if not is_head and data:
                    self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception:
            self.send_text(404, "Thumbnail unavailable")

    # --- Video streaming (HD cached faststart MP4 + direct RFC-7233 206 proxy fallback) ---
    def _parse_range(self, range_hdr):
        if not range_hdr:
            return None
        m = RANGE_RE.match(range_hdr)
        if not m:
            return None
        s_str, e_str = m.group(1), m.group(2)
        if s_str == "" and e_str == "":
            return None
        start = int(s_str) if s_str != "" else None
        end = int(e_str) if e_str != "" else None
        return (start, end)

    def _safe_download_filename(self, raw_title, video_id):
        cleaned = re.sub(r"[^A-Za-z0-9._ -]+", "", str(raw_title or "")).strip()
        cleaned = re.sub(r"\s+", " ", cleaned)[:80].strip(" .")
        return (cleaned if cleaned else video_id) + ".mp4"

    def _serve_local_mp4(self, video_id, file_path, is_head=False, extra_headers=None):
        try:
            total = os.path.getsize(file_path)
        except OSError:
            self.send_text(404, "Cached video missing")
            return

        if is_head:
            try:
                self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(total))
                self.send_header("Cache-Control", "public, max-age=3600")
                if extra_headers:
                    for hk, hv in extra_headers.items():
                        self.send_header(hk, hv)
                self.send_header("Connection", "close")
                self.end_headers()
            except (BrokenPipeError, ConnectionResetError):
                pass
            _dlog("[stream] HEAD %s -> 200 (cache) total=%d" % (video_id, total))
            return

        raw_range = self.headers.get("Range")
        parsed_range = self._parse_range(raw_range)

        if parsed_range is not None:
            r_start, r_end = parsed_range
            if r_start is None and r_end is not None:
                if r_end <= 0:
                    self._send_416(total)
                    return
                start = max(0, total - r_end)
                end = total - 1
            else:
                start = 0 if r_start is None else r_start
                end = (total - 1) if r_end is None else min(r_end, total - 1)
            if start >= total or start > end:
                self._send_416(total)
                return
            length = end - start + 1
            status = 206
        else:
            start = 0
            end = total - 1
            length = total
            status = 200

        try:
            with open(file_path, "rb") as f:
                if start > 0:
                    f.seek(start)
                self.send_response(status)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Accept-Ranges", "bytes")
                if status == 206:
                    self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, total))
                self.send_header("Content-Length", str(length))
                self.send_header("Cache-Control", "public, max-age=3600")
                if extra_headers:
                    for hk, hv in extra_headers.items():
                        self.send_header(hk, hv)
                self.send_header("Connection", "close")
                self.end_headers()
                if status == 206:
                    _dlog("[stream] GET %s Range=%s -> 206 (cache) %d-%d/%d" % (video_id, raw_range, start, end, total))
                else:
                    _dlog("[stream] GET %s -> 200 (cache) total=%d" % (video_id, total))

                remaining = length
                while remaining > 0:
                    chunk = f.read(min(CHUNK_SIZE, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            return

    def _send_416(self, total):
        try:
            self.send_response(416)
            self.send_header("Content-Range", "bytes */%d" % total)
            self.send_header("Content-Length", "0")
            self.send_header("Connection", "close")
            self.end_headers()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _probe_total_length(self, upstream_url, base_headers):
        headers = dict(base_headers)
        headers["Range"] = "bytes=0-1"
        req = urllib.request.Request(upstream_url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                cr = resp.headers.get("Content-Range")
                if cr and "/" in cr:
                    part = cr.rsplit("/", 1)[1].strip()
                    if part.isdigit():
                        return int(part), None
                cl = resp.headers.get("Content-Length")
                if cl and cl.isdigit():
                    return int(cl), None
                return None, None
        except urllib.error.HTTPError as e:
            return None, e.code
        except Exception:
            return None, None

    def download_video(self, filename, query, is_head=False):
        stem, _ = os.path.splitext(os.path.basename(urllib.parse.unquote(filename)))
        if not VIDEO_ID_RE.match(stem):
            self.send_text(400, "Invalid video ID")
            return
        qs = urllib.parse.parse_qs(query)
        quality = (qs.get("quality", ["360"])[0] or "360").strip().lower()
        inline = (qs.get("inline", [""])[0] or "") == "1"
        raw_title = (qs.get("title", [""])[0] or "").strip()
        dl_name = self._safe_download_filename(raw_title, stem)
        disp = "inline" if inline else ('attachment; filename="%s"' % dl_name)
        extra = {"Content-Disposition": disp}

        if quality == "720" and HAS_FFMPEG:
            try:
                cached_path = ensure_cached_mp4(stem)
                self._serve_local_mp4(stem, cached_path, is_head=is_head, extra_headers=extra)
                return
            except Exception as e:
                print("[download] 720p fallback to direct 360p for %s: %s" % (stem, e), flush=True)

        # Default 360p (format 18) streams directly through RAM with zero disk writes
        for attempt in (0, 1):
            try:
                upstream_url, mime, base_headers, cached_size = resolve_stream_info(stem, force_refresh=(attempt == 1))
            except Exception as e:
                self.send_text(502, "Failed to resolve video: " + str(e))
                return
            result = self._stream_upstream(stem, upstream_url, mime, base_headers, cached_size, is_head=is_head, extra_headers=extra)
            if result == "retry" and attempt == 0:
                continue
            return

    def proxy_video_stream(self, filename, is_head=False, requested_mode=""):
        stem, _ = os.path.splitext(os.path.basename(urllib.parse.unquote(filename)))
        if not VIDEO_ID_RE.match(stem):
            self.send_text(400, "Invalid video ID")
            return

        if requested_mode in ("hd", "remux"):
            effective_mode = "hd" if HAS_FFMPEG else "direct"
        elif requested_mode == "direct":
            effective_mode = "direct"
        else:
            effective_mode = STREAM_MODE

        if effective_mode == "hd":
            try:
                cached_path = ensure_cached_mp4(stem)
                self._serve_local_mp4(stem, cached_path, is_head=is_head)
                return
            except Exception as e:
                print("[cache] fallback to direct proxy for %s: %s" % (stem, e), flush=True)

        # Fallback: direct progressive MP4 proxy using exact yt-dlp headers
        for attempt in (0, 1):
            try:
                upstream_url, mime, base_headers, cached_size = resolve_stream_info(stem, force_refresh=(attempt == 1))
            except Exception as e:
                self.send_text(502, "Failed to resolve video: " + str(e))
                return

            result = self._stream_upstream(stem, upstream_url, mime, base_headers, cached_size, is_head=is_head)
            if result == "retry" and attempt == 0:
                continue
            return

    def _stream_upstream(self, video_id, upstream_url, mime, base_headers, cached_size=None, is_head=False, extra_headers=None):
        raw_range = self.headers.get("Range")
        parsed_range = self._parse_range(raw_range)

        if is_head:
            total, err_code = self._probe_total_length(upstream_url, base_headers)
            if err_code in (403, 410):
                print("[stream] HEAD upstream %d for %s, refreshing yt-dlp URL" % (err_code, video_id), flush=True)
                return "retry"
            if total is None and cached_size is not None:
                total = cached_size
            if total is None:
                self.send_text(502, "Unable to probe upstream stream length")
                return "err"
            try:
                self.send_response(200)
                self.send_header("Content-Type", mime)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(total))
                self.send_header("Cache-Control", "public, max-age=3600")
                if extra_headers:
                    for hk, hv in extra_headers.items():
                        self.send_header(hk, hv)
                self.send_header("Connection", "close")
                self.end_headers()
            except (BrokenPipeError, ConnectionResetError):
                pass
            _dlog("[stream] HEAD %s -> 200 total=%d" % (video_id, total))
            return "ok"

        headers = dict(base_headers)
        explicit_start = None
        explicit_end = None
        total_len = cached_size

        if parsed_range is not None:
            r_start, r_end = parsed_range
            if r_end is None or (r_start == 0 and r_end == 0):
                if total_len is None:
                    total_len, err_code = self._probe_total_length(upstream_url, base_headers)
                    if err_code in (403, 410):
                        print("[stream] probe upstream %d for %s, refreshing yt-dlp URL" % (err_code, video_id), flush=True)
                        return "retry"
                if total_len is not None and total_len > 0:
                    explicit_start = 0 if r_start is None else min(r_start, total_len - 1)
                    explicit_end = (total_len - 1) if r_end is None else min(r_end, total_len - 1)
                    up_end = min(total_len - 1, max(explicit_end, explicit_start + 1)) if (explicit_start == 0 and explicit_end == 0) else explicit_end
                    headers["Range"] = "bytes=%d-%d" % (explicit_start, up_end)
                elif raw_range:
                    headers["Range"] = raw_range
            elif r_start is None and r_end is not None:
                if total_len is None:
                    total_len, err_code = self._probe_total_length(upstream_url, base_headers)
                    if err_code in (403, 410):
                        return "retry"
                if total_len is not None and total_len > 0:
                    explicit_start = max(0, total_len - r_end)
                    explicit_end = total_len - 1
                    headers["Range"] = "bytes=%d-%d" % (explicit_start, explicit_end)
                else:
                    headers["Range"] = raw_range
            else:
                explicit_start = r_start
                explicit_end = r_end
                headers["Range"] = "bytes=%d-%d" % (explicit_start, explicit_end)

        req = urllib.request.Request(upstream_url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                up_status = resp.status
                up_cr = resp.headers.get("Content-Range")
                up_cl = resp.headers.get("Content-Length")

                if up_cr and "/" in up_cr:
                    part = up_cr.rsplit("/", 1)[1].strip()
                    if part.isdigit():
                        total_len = int(part)
                elif total_len is None and up_cl and up_cl.isdigit() and up_status == 200:
                    total_len = int(up_cl)

                skip_bytes = 0
                max_bytes = None

                if parsed_range is not None and explicit_start is not None and explicit_end is not None and total_len is not None:
                    expected_len = explicit_end - explicit_start + 1
                    max_bytes = expected_len
                    if up_status == 200:
                        skip_bytes = explicit_start
                    self.send_response(206)
                    self.send_header("Content-Type", mime)
                    self.send_header("Accept-Ranges", "bytes")
                    self.send_header("Content-Range", "bytes %d-%d/%d" % (explicit_start, explicit_end, total_len))
                    self.send_header("Content-Length", str(expected_len))
                    self.send_header("Cache-Control", "public, max-age=3600")
                    if extra_headers:
                        for hk, hv in extra_headers.items():
                            self.send_header(hk, hv)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    _dlog("[stream] GET %s Range=%s -> 206 %d-%d/%d" % (video_id, raw_range, explicit_start, explicit_end, total_len))
                else:
                    self.send_response(up_status)
                    self.send_header("Content-Type", mime)
                    self.send_header("Accept-Ranges", "bytes")
                    if up_cl:
                        self.send_header("Content-Length", up_cl)
                    if up_cr:
                        self.send_header("Content-Range", up_cr)
                    self.send_header("Cache-Control", "public, max-age=3600")
                    if extra_headers:
                        for hk, hv in extra_headers.items():
                            self.send_header(hk, hv)
                    self.send_header("Connection", "close")
                    self.end_headers()
                    _dlog("[stream] GET %s Range=%s -> %d" % (video_id, raw_range, up_status))

                while skip_bytes > 0:
                    drop = resp.read(min(CHUNK_SIZE, skip_bytes))
                    if not drop:
                        return "ok"
                    skip_bytes -= len(drop)

                remaining = max_bytes
                while True:
                    to_read = CHUNK_SIZE if remaining is None else min(CHUNK_SIZE, remaining)
                    if to_read <= 0:
                        break
                    chunk = resp.read(to_read)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    if remaining is not None:
                        remaining -= len(chunk)
            return "ok"
        except (BrokenPipeError, ConnectionResetError):
            return "ok"
        except urllib.error.HTTPError as e:
            if e.code in (403, 410):
                print("[stream] upstream %d for %s, refreshing yt-dlp URL" % (e.code, video_id), flush=True)
                return "retry"
            err = e.read()
            try:
                self.send_response(e.code)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(err)))
                self.send_header("Connection", "close")
                self.end_headers()
                if err:
                    self.wfile.write(err)
            except (BrokenPipeError, ConnectionResetError):
                pass
            return "err"
        except Exception as e:
            print("[stream] EXC %s -> %s" % (video_id, e), flush=True)
            self.send_text(502, "Stream proxy error: " + str(e))
            return "err"

    def serve_static(self, req_path, is_head=False):
        if req_path == "/" or req_path == "":
            rel = "index.html"
        else:
            rel = posixpath.normpath(urllib.parse.unquote(req_path)).lstrip("/")
        full_path = os.path.join(PUBLIC_DIR, rel)
        if not is_safe_subpath(PUBLIC_DIR, full_path) or not os.path.isfile(full_path):
            self.send_text(404, "Not found")
            return
        _, ext = os.path.splitext(full_path.lower())
        ctype = STATIC_MIME.get(ext) or mimetypes.guess_type(full_path)[0] or "application/octet-stream"
        size = os.path.getsize(full_path)
        try:
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(size))
            if ext in (".png", ".jpg", ".jpeg", ".ico"):
                self.send_header("Cache-Control", "public, max-age=604800")
            elif ext == ".html":
                self.send_header("Cache-Control", "no-store, max-age=0")
            else:
                self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            if not is_head:
                with open(full_path, "rb") as f:
                    while True:
                        chunk = f.read(CHUNK_SIZE)
                        if not chunk:
                            break
                        self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            return


def main():
    os.makedirs(DATA_DIR, exist_ok=True)
    if STREAM_MODE == "hd":
        os.makedirs(VIDEO_CACHE_DIR, exist_ok=True)
    server = ThreadingHTTPServer((LISTEN_HOST, LISTEN_PORT), YouTubeLiteHandler)
    print(
        "YouTube Lite listening on http://%s:%d (mode=%s, target=%dp, yt-dlp=%s, ffmpeg=%s, js=%s)"
        % (LISTEN_HOST, LISTEN_PORT, STREAM_MODE, TARGET_HEIGHT, YT_DLP_BIN, HAS_FFMPEG, JS_RUNTIME or "none"),
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
