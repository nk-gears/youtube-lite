/* YouTube Lite Client - Strict ES5 for iOS 9.3.5 (iPad 2/3) & iOS 10.3.3 (iPad 4) Safari */
(function () {
  "use strict";

  var state = {
    playlist: null,       // { id, kind, title, channel, url, count, items }
    items: [],
    currentIndex: -1,
    channelData: null,    // { id, kind: "channel", title, channel, url, count, items }
    channelItems: [],
    channelQuery: "",
    queueTab: "upcoming", // "upcoming" | "all" | "channel"
    autoPlay: true,
    shuffle: false,
    repeat: "off",        // "off" | "all" | "one"
    streamMode: "remux",  // "remux" (720p cached) | "direct" (360p proxy)
    targetHeight: 720,
    playbackRate: 1,      // 0.75 | 1 | 1.25 | 1.5 | 2
    queueFilter: "all",   // "all" | "unplayed" | "fav" | "archived"
    videoMeta: {},        // video_id -> { fav, archived, played }
    favChannels: [],      // [{ id, name, query }]
    watchHistory: [],     // [{ id, title, channel, ..., watched_at, play_count, completed }]
    lastHistoryId: "",    // deduplicate pause/resume within same video load
    savedPlaylists: [],
    toastTimer: null
  };

  var video = document.getElementById("video-player");

  function el(id) {
    return document.getElementById(id);
  }

  function trim(s) {
    return String(s || "").replace(/^\s+|\s+$/g, "");
  }

  function esc(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatDuration(sec) {
    var n = parseInt(sec, 10) || 0;
    if (n <= 0) return "";
    var h = Math.floor(n / 3600);
    var m = Math.floor((n % 3600) / 60);
    var s = n % 60;
    var sStr = s < 10 ? ("0" + s) : ("" + s);
    if (h > 0) {
      var mStr = m < 10 ? ("0" + m) : ("" + m);
      return h + ":" + mStr + ":" + sStr;
    }
    return m + ":" + sStr;
  }

  function formatPublishedDate(item) {
    if (!item) return "";
    var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    var ds = String(item.published_date || "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(ds)) {
      var yr = ds.substring(0, 4);
      var mo = parseInt(ds.substring(5, 7), 10) - 1;
      var dy = parseInt(ds.substring(8, 10), 10);
      if (mo >= 0 && mo < 12 && dy > 0) {
        return months[mo] + " " + dy + ", " + yr;
      }
      return ds;
    }
    var ts = parseInt(item.published_ts, 10) || 0;
    if (ts > 0) {
      var d = new Date(ts * 1000);
      return months[d.getUTCMonth()] + " " + d.getUTCDate() + ", " + d.getUTCFullYear();
    }
    return "";
  }

  function buildChannelHref(item) {
    if (!item) return "#";
    var chName = item.channel || "";
    var chQuery = item.channel_id || chName;
    if (!chQuery) return "#";
    var href = "/?channel=" + encodeURIComponent(chQuery);
    if (chName) href += "&name=" + encodeURIComponent(chName);
    return href;
  }

  function loadFavChannels() {
    xhrJSON("GET", "/api/fav-channels", null, function (err, data) {
      if (err || !data || !data.items) return;
      state.favChannels = data.items;
      var sel = el("fav-channel-select");
      if (!sel) return;
      var currVal = sel.value;
      sel.innerHTML = '<option value="">&#9733; Channels</option>';
      for (var i = 0; i < state.favChannels.length; i++) {
        var ch = state.favChannels[i];
        var opt = document.createElement("option");
        opt.value = ch.query || ch.name;
        opt.textContent = ch.name;
        opt.setAttribute("data-name", ch.name);
        sel.appendChild(opt);
      }
      if (currVal) sel.value = currVal;
    });
  }

  function storageGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }

  function storageSet(key, val) {
    try { window.localStorage.setItem(key, val); } catch (e) {}
  }

  function xhrJSON(method, url, body, cb) {
    var xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    if (body !== null && body !== undefined) {
      xhr.setRequestHeader("Content-Type", "application/json");
    }
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        var data = null;
        if (xhr.responseText) {
          try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
        }
        cb(null, data, xhr.status);
      } else {
        var errMsg = "HTTP " + xhr.status;
        if (xhr.responseText) {
          try {
            var parsed = JSON.parse(xhr.responseText);
            if (parsed && parsed.error) errMsg = parsed.error;
          } catch (e) {
            errMsg = xhr.responseText.substring(0, 140);
          }
        }
        cb(errMsg, null, xhr.status);
      }
    };
    xhr.onerror = function () {
      cb("Network error", null, 0);
    };
    if (body !== null && body !== undefined) {
      xhr.send(JSON.stringify(body));
    } else {
      xhr.send();
    }
  }

  function clientLog(msg) {
    try {
      var x = new XMLHttpRequest();
      x.open("GET", "/client-log?m=" + encodeURIComponent(msg), true);
      x.send();
    } catch (e) {}
  }

  function showToast(msg, isErr) {
    var t = el("toast");
    t.textContent = msg;
    t.className = isErr ? "error" : "";
    if (state.toastTimer) clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      t.className = "hidden";
    }, isErr ? 4500 : 2400);
  }

  // --- Preferences & Init ---
  function loadPrefs() {
    var ap = storageGet("ytlite_autoplay");
    if (ap === "0") state.autoPlay = false;
    var sh = storageGet("ytlite_shuffle");
    if (sh === "1") state.shuffle = true;
    var rep = storageGet("ytlite_repeat");
    if (rep === "all" || rep === "one" || rep === "off") state.repeat = rep;
    var mode = storageGet("ytlite_stream_mode");
    if (mode === "direct" || mode === "remux") state.streamMode = mode;
    var rateStr = storageGet("ytlite_playback_rate");
    var parsedRate = parseFloat(rateStr);
    if (parsedRate === 0.75 || parsedRate === 1 || parsedRate === 1.25 || parsedRate === 1.5 || parsedRate === 2) {
      state.playbackRate = parsedRate;
    }
    var qf = storageGet("ytlite_queue_filter");
    if (qf === "all" || qf === "unplayed" || qf === "fav" || qf === "archived") {
      state.queueFilter = qf;
    }
    applyPlaybackRate();
    updateControlStates();
  }

  function applyPlaybackRate() {
    var r = state.playbackRate || 1;
    try { video.defaultPlaybackRate = r; } catch (e) {}
    try { video.playbackRate = r; } catch (e) {}
  }

  function getVideoMeta(vid) {
    var m = state.videoMeta[vid];
    if (!m) return { fav: false, archived: false, played: false };
    return { fav: !!m.fav, archived: !!m.archived, played: !!m.played };
  }

  function loadVideoMeta(renderAfter) {
    xhrJSON("GET", "/api/video-meta", null, function (err, data) {
      if (err || !data || !data.items) return;
      state.videoMeta = data.items;
      updateNowActionIcons();
      if (renderAfter !== false) renderQueue();
    });
  }

  function getGlobalFavItems() {
    var out = [];
    for (var vid in state.videoMeta) {
      if (!state.videoMeta.hasOwnProperty(vid)) continue;
      var m = state.videoMeta[vid];
      if (!m || !m.fav) continue;
      out.push({
        id: vid,
        title: m.title || vid,
        channel: m.channel || "",
        channel_id: m.channel_id || "",
        duration: m.duration || 0,
        published_ts: m.published_ts || 0,
        published_date: m.published_date || "",
        thumbnail: "/thumb/" + vid + ".jpg",
        stream_url: "/stream/" + vid + ".mp4",
        youtube_url: m.youtube_url || ("https://www.youtube.com/watch?v=" + vid),
        updated_at: m.updated_at || 0
      });
    }
    out.sort(function (a, b) {
      return (b.updated_at || 0) - (a.updated_at || 0);
    });
    return out;
  }

  function updateVideoMeta(vid, patch, itemObj) {
    if (!vid) return;
    var prev = state.videoMeta[vid] ? {
      fav: !!state.videoMeta[vid].fav,
      archived: !!state.videoMeta[vid].archived,
      played: !!state.videoMeta[vid].played,
      updated_at: state.videoMeta[vid].updated_at || 0,
      title: state.videoMeta[vid].title || "",
      channel: state.videoMeta[vid].channel || "",
      channel_id: state.videoMeta[vid].channel_id || "",
      duration: state.videoMeta[vid].duration || 0,
      published_ts: state.videoMeta[vid].published_ts || 0,
      published_date: state.videoMeta[vid].published_date || "",
      youtube_url: state.videoMeta[vid].youtube_url || ""
    } : { fav: false, archived: false, played: false };
    var next = {
      fav: (patch.fav !== undefined) ? !!patch.fav : prev.fav,
      archived: (patch.archived !== undefined) ? !!patch.archived : prev.archived,
      played: (patch.played !== undefined) ? !!patch.played : prev.played,
      updated_at: new Date().getTime(),
      title: (itemObj && itemObj.title) ? itemObj.title : (prev.title || ""),
      channel: (itemObj && itemObj.channel) ? itemObj.channel : (prev.channel || ""),
      channel_id: (itemObj && itemObj.channel_id) ? itemObj.channel_id : (prev.channel_id || ""),
      duration: (itemObj && itemObj.duration) ? itemObj.duration : (prev.duration || 0),
      published_ts: (itemObj && itemObj.published_ts) ? itemObj.published_ts : (prev.published_ts || 0),
      published_date: (itemObj && itemObj.published_date) ? itemObj.published_date : (prev.published_date || ""),
      youtube_url: (itemObj && itemObj.youtube_url) ? itemObj.youtube_url : (prev.youtube_url || "")
    };
    if (next.fav || next.archived || next.played) {
      state.videoMeta[vid] = next;
    } else {
      delete state.videoMeta[vid];
    }
    updateNowActionIcons();
    renderQueue();

    var body = { id: vid };
    if (patch.fav !== undefined) body.fav = next.fav;
    if (patch.archived !== undefined) body.archived = next.archived;
    if (patch.played !== undefined) body.played = next.played;
    if (next.title) body.title = next.title;
    if (next.channel) body.channel = next.channel;
    if (next.channel_id) body.channel_id = next.channel_id;
    if (next.duration) body.duration = next.duration;
    if (next.published_ts) body.published_ts = next.published_ts;
    if (next.published_date) body.published_date = next.published_date;
    if (next.youtube_url) body.youtube_url = next.youtube_url;
    xhrJSON("POST", "/api/video-meta", body, function (err) {
      if (err) {
        if (prev.fav || prev.archived || prev.played) state.videoMeta[vid] = prev;
        else delete state.videoMeta[vid];
        updateNowActionIcons();
        renderQueue();
        showToast("Failed to save flag: " + err, true);
      }
    });
  }

  function itemMatchesFilter(item) {
    var m = getVideoMeta(item.id);
    if (state.queueFilter === "fav") return m.fav;
    if (state.queueFilter === "archived") return m.archived;
    if (state.queueFilter === "unplayed") return !m.played && !m.archived;
    return true;
  }

  function formatWatchedAt(ms) {
    var n = parseInt(ms, 10) || 0;
    if (n <= 0) return "";
    var diffSec = Math.floor((new Date().getTime() - n) / 1000);
    if (diffSec < 60) return "Just now";
    if (diffSec < 3600) return Math.floor(diffSec / 60) + "m ago";
    if (diffSec < 86400) return Math.floor(diffSec / 3600) + "h ago";
    var d = new Date(n);
    var months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return months[d.getMonth()] + " " + d.getDate();
  }

  function loadWatchHistory(renderAfter) {
    xhrJSON("GET", "/api/watch-history", null, function (err, data) {
      if (err || !data || !data.items) return;
      state.watchHistory = data.items;
      if (renderAfter || state.queueTab === "history") {
        renderQueue();
      }
    });
  }

  function recordWatchHistory(item, completed, increment) {
    if (!item || !item.id) return;
    var payload = {
      id: item.id,
      title: item.title || item.id,
      channel: item.channel || "",
      channel_id: item.channel_id || "",
      duration: item.duration || 0,
      published_ts: item.published_ts || 0,
      published_date: item.published_date || "",
      youtube_url: item.youtube_url || "",
      increment: increment !== false
    };
    if (completed !== undefined) payload.completed = !!completed;
    xhrJSON("POST", "/api/watch-history", payload, function (err, data) {
      if (err || !data || !data.item) return;
      var saved = data.item;
      var next = [saved];
      for (var i = 0; i < state.watchHistory.length; i++) {
        if (state.watchHistory[i].id !== saved.id) next.push(state.watchHistory[i]);
      }
      var wasHistoryActive = (state.items === state.watchHistory);
      var activeId = (state.currentIndex >= 0 && state.currentIndex < state.items.length) ? state.items[state.currentIndex].id : "";
      state.watchHistory = next;
      if (wasHistoryActive) {
        state.items = state.watchHistory;
        if (activeId) {
          for (var ai = 0; ai < state.items.length; ai++) {
            if (state.items[ai].id === activeId) { state.currentIndex = ai; break; }
          }
        }
      }
      if (state.queueTab === "history") renderQueue();
    });
  }

  function getActiveListForFilter() {
    if (state.queueTab === "channel") return state.channelItems;
    if (state.queueTab === "history") return state.watchHistory;
    if (state.queueTab === "favs") return getGlobalFavItems();
    return state.items;
  }

  function updateFilterButtons() {
    var list = getActiveListForFilter();
    var cAll = list.length;
    var cUnplayed = 0;
    var cFav = 0;
    var cArchived = 0;
    for (var i = 0; i < list.length; i++) {
      var m = getVideoMeta(list[i].id);
      if (m.fav) cFav++;
      if (m.archived) cArchived++;
      if (!m.played && !m.archived) cUnplayed++;
    }
    el("cnt-all").textContent = "" + cAll;
    el("cnt-unplayed").textContent = "" + cUnplayed;
    el("cnt-fav").textContent = "" + cFav;
    el("cnt-archived").textContent = "" + cArchived;

    el("filter-all").className = "filter-btn" + (state.queueFilter === "all" ? " active" : "");
    el("filter-unplayed").className = "filter-btn" + (state.queueFilter === "unplayed" ? " active" : "");
    el("filter-fav").className = "filter-btn" + (state.queueFilter === "fav" ? " active" : "");
    el("filter-archived").className = "filter-btn" + (state.queueFilter === "archived" ? " active" : "");
  }

  function svgStar() {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>';
  }

  function svgCheck() {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
  }

  function svgArchive() {
    return '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="2" y="4" width="20" height="5" rx="1"></rect><path d="M4 9v10a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V9"></path><line x1="10" y1="13" x2="14" y2="13"></line></svg>';
  }

  function updateNowActionIcons() {
    var hasItem = (state.currentIndex >= 0 && state.currentIndex < state.items.length);
    var favBtn = el("now-fav");
    var playedBtn = el("now-played");
    var archBtn = el("now-archive");
    favBtn.disabled = !hasItem;
    playedBtn.disabled = !hasItem;
    archBtn.disabled = !hasItem;
    if (!hasItem) {
      favBtn.className = "icon-btn";
      playedBtn.className = "icon-btn";
      archBtn.className = "icon-btn";
      return;
    }
    var m = getVideoMeta(state.items[state.currentIndex].id);
    favBtn.className = "icon-btn" + (m.fav ? " fav-on" : "");
    playedBtn.className = "icon-btn" + (m.played ? " played-on" : "");
    archBtn.className = "icon-btn" + (m.archived ? " archived-on" : "");
  }

  function getQueryParam(name) {
    var search = window.location.search || "";
    if (!search || search.charAt(0) !== "?") return "";
    var parts = search.substring(1).split("&");
    for (var i = 0; i < parts.length; i++) {
      var kv = parts[i].split("=");
      if (decodeURIComponent(kv[0] || "") === name) {
        return decodeURIComponent((kv[1] || "").replace(/\+/g, " "));
      }
    }
    return "";
  }

  function looksLikePlaylist(raw) {
    var s = trim(raw);
    if (!s) return false;
    if (s.indexOf("list=") !== -1) return true;
    // Raw playlist ID (no spaces, no @, no slashes, starts with common YouTube playlist prefix)
    if (s.indexOf(" ") === -1 && s.indexOf("@") === -1 && s.indexOf("/") === -1 && s.indexOf(".") === -1) {
      if (/^(PL|UU|OLAK|RD|LL|FL)[A-Za-z0-9_-]{8,}$/.test(s)) return true;
    }
    return false;
  }

  function loadInput(rawInput, forceRefresh) {
    var s = trim(rawInput);
    if (!s) {
      showToast("Enter a playlist URL/ID, @handle, or channel name", true);
      return;
    }
    if (looksLikePlaylist(s)) {
      loadPlaylist(s, forceRefresh);
    } else {
      loadChannel(s, forceRefresh, true);
    }
  }

  function bootstrap() {
    loadPrefs();
    loadSavedPlaylists();
    loadFavChannels();
    loadWatchHistory(false);
    loadVideoMeta();

    xhrJSON("GET", "/api/config", null, function (err, cfg) {
      if (cfg && cfg.target_height) {
        state.targetHeight = cfg.target_height;
      }
      var savedMode = storageGet("ytlite_stream_mode");
      if (!savedMode && cfg && cfg.stream_mode) {
        state.streamMode = (cfg.stream_mode === "direct") ? "direct" : "remux";
      }
      updateControlStates();

      var urlChannel = trim(getQueryParam("channel"));
      if (urlChannel) {
        var urlChName = trim(getQueryParam("name")) || urlChannel;
        el("playlist-input").value = urlChName;
        state.queueTab = "channel";
        loadChannel(urlChannel, false, true, urlChName);
        return;
      }

      var lastUrl = storageGet("ytlite_last_playlist") || "";
      var initialUrl = (cfg && cfg.default_playlist_url) ? cfg.default_playlist_url : lastUrl;
      if (initialUrl) {
        el("playlist-input").value = initialUrl;
        loadInput(initialUrl, false);
      }
    });
  }

  // --- Playlists ---
  function loadPlaylist(rawUrl, forceRefresh) {
    var urlStr = trim(rawUrl);
    if (!urlStr) {
      showToast("Paste a YouTube playlist URL or ID", true);
      return;
    }
    el("queue-subtitle").textContent = "Loading playlist...";
    el("queue-list").innerHTML = '<div class="empty-list">Loading playlist from YouTube...</div>';

    var api = "/api/playlist?url=" + encodeURIComponent(urlStr) + (forceRefresh ? "&refresh=1" : "");
    xhrJSON("GET", api, null, function (err, data) {
      if (err || !data) {
        el("queue-subtitle").textContent = "Load failed";
        el("queue-list").innerHTML = '<div class="empty-list">' + esc(err || "Failed to load playlist.") + '</div>';
        showToast("Load failed: " + (err || "error"), true);
        return;
      }
      state.playlist = data;
      state.items = data.items || [];
      state.currentIndex = -1;
      if (state.queueTab === "channel") state.queueTab = "upcoming";
      el("playlist-input").value = data.url || urlStr;
      storageSet("ytlite_last_playlist", data.url || urlStr);

      if (!state.items.length) {
        el("queue-title").textContent = data.title || "Playlist";
        el("queue-subtitle").textContent = "0 playable videos";
        el("queue-list").innerHTML = '<div class="empty-list">No public videos found in this playlist.</div>';
        updatePlayerPanel();
        return;
      }

      // Auto-select first video without auto-starting (iOS 9 requires user tap to start audio/video)
      state.currentIndex = 0;
      prepareVideo(0, false);
      renderQueue();
      showToast("Loaded " + state.items.length + " video(s)");
    });
  }

  function loadChannel(rawQuery, forceRefresh, setAsActive, displayName) {
    var qStr = trim(rawQuery);
    if (!qStr) {
      showToast("Enter a channel name, @handle, or URL", true);
      return;
    }
    var shownLabel = trim(displayName || "");
    state.queueTab = "channel";
    state.channelQuery = qStr;
    if (shownLabel) {
      el("playlist-input").value = shownLabel;
    }
    el("queue-title").textContent = shownLabel || "Channel";
    el("queue-subtitle").textContent = "Searching channel...";
    el("queue-list").innerHTML = '<div class="empty-list">Loading videos for "' + esc(shownLabel || qStr) + '"...</div>';
    renderQueueTabsOnly();

    var api = "/api/channel?q=" + encodeURIComponent(qStr) + (forceRefresh ? "&refresh=1" : "");
    xhrJSON("GET", api, null, function (err, data) {
      if (err || !data) {
        el("queue-subtitle").textContent = "Channel load failed";
        el("queue-list").innerHTML = '<div class="empty-list">' + esc(err || "Failed to load channel.") + '</div>';
        showToast("Channel error: " + (err || "error"), true);
        return;
      }
      state.channelData = data;
      state.channelItems = data.items || [];
      if (setAsActive) {
        state.playlist = data;
        state.items = state.channelItems;
        state.currentIndex = -1;
        var inputVal = shownLabel || data.title || qStr;
        el("playlist-input").value = inputVal;
        storageSet("ytlite_last_playlist", data.url || qStr);
        if (state.items.length) {
          state.currentIndex = 0;
          prepareVideo(0, false);
        } else {
          updatePlayerPanel();
        }
      }
      renderQueue();
      showToast('Channel "' + (data.title || qStr) + '": ' + state.channelItems.length + " video(s)");
    });
  }

  function loadSavedPlaylists() {
    xhrJSON("GET", "/api/saved-playlists", null, function (err, data) {
      if (err || !data) return;
      state.savedPlaylists = data.items || [];
    });
  }

  function saveCurrentPlaylist() {
    if (!state.playlist || !state.playlist.url) {
      var typed = trim(el("playlist-input").value);
      if (!typed) {
        showToast("Load a playlist first", true);
        return;
      }
      xhrJSON("POST", "/api/saved-playlists", { url: typed }, function (err) {
        if (err) { showToast("Save failed: " + err, true); return; }
        loadSavedPlaylists();
        showToast("Saved playlist bookmark");
      });
      return;
    }
    xhrJSON("POST", "/api/saved-playlists", {
      url: state.playlist.url,
      title: state.playlist.title
    }, function (err) {
      if (err) { showToast("Save failed: " + err, true); return; }
      loadSavedPlaylists();
      showToast('Saved "' + state.playlist.title + '"');
    });
  }

  function openSavedModal() {
    el("modal-title").textContent = "Saved Playlists";
    var body = el("modal-body");
    body.innerHTML = "";
    if (!state.savedPlaylists.length) {
      body.innerHTML = '<div class="empty-list">No saved playlists yet. Load a playlist and tap Save.</div>';
    } else {
      for (var i = 0; i < state.savedPlaylists.length; i++) {
        (function (pl) {
          var row = document.createElement("div");
          row.className = "saved-row";
          row.innerHTML =
            '<div class="saved-row-title">' + esc(pl.title) + '</div>' +
            '<div class="saved-row-sub">' + esc(pl.url) + '</div>';
          row.onclick = function () {
            closeModal();
            el("playlist-input").value = pl.url;
            loadInput(pl.url, false);
          };

          var del = document.createElement("button");
          del.type = "button";
          del.className = "saved-del";
          del.innerHTML = "&times;";
          del.onclick = function (ev) {
            if (ev && ev.stopPropagation) ev.stopPropagation();
            xhrJSON("DELETE", "/api/saved-playlists/" + encodeURIComponent(pl.id), null, function (err) {
              if (err) { showToast("Delete failed", true); return; }
              loadSavedPlaylists();
              var next = [];
              for (var k = 0; k < state.savedPlaylists.length; k++) {
                if (state.savedPlaylists[k].id !== pl.id) next.push(state.savedPlaylists[k]);
              }
              state.savedPlaylists = next;
              openSavedModal();
            });
          };
          row.appendChild(del);
          body.appendChild(row);
        })(state.savedPlaylists[i]);
      }
    }
    el("modal-overlay").className = "";
  }

  function closeModal() {
    el("modal-overlay").className = "hidden";
  }

  function copyTextFromTextarea(ta) {
    try {
      ta.focus();
      ta.select();
      if (ta.setSelectionRange) ta.setSelectionRange(0, ta.value.length);
    } catch (e) {}
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        navigator.clipboard.writeText(ta.value).then(function () {
          showToast("Copied to clipboard");
        }, function () {
          fallbackExecCopy(ta);
        });
        return;
      } catch (e) {}
    }
    fallbackExecCopy(ta);
  }

  function fallbackExecCopy(ta) {
    var ok = false;
    try {
      ta.focus();
      ta.select();
      if (ta.setSelectionRange) ta.setSelectionRange(0, ta.value.length);
      ok = document.execCommand("copy");
    } catch (e) {
      ok = false;
    }
    if (ok) {
      showToast("Copied to clipboard");
    } else {
      showToast("Text selected — tap Copy on iOS menu", false);
    }
  }

  function openPullModal() {
    el("modal-title").textContent = "Shared Clipboard";
    var body = el("modal-body");
    body.innerHTML = '<div class="empty-list">Pulling from server...</div>';
    el("modal-overlay").className = "";

    xhrJSON("GET", "/api/clip", null, function (err, data) {
      if (err || !data) {
        body.innerHTML = '<div class="empty-list">' + esc(err || "Failed to pull text.") + '</div>';
        return;
      }
      body.innerHTML = "";
      var text = data.text || "";
      var shareExample = window.location.origin + "/clip?text=YOUR_URL_OR_TEXT";
      if (!text) {
        body.innerHTML =
          '<div class="empty-list">No shared text or URL stored on the server yet.</div>' +
          '<div class="clip-hint">Share from your phone via GET:<br><code>' + esc(shareExample) + '</code></div>';
        return;
      }

      var ta = document.createElement("textarea");
      ta.className = "clip-textarea";
      ta.readOnly = true;
      ta.value = text;
      body.appendChild(ta);

      var meta = document.createElement("div");
      meta.className = "clip-meta";
      var tsText = data.updated_at ? ("Updated " + formatWatchedAt(data.updated_at)) : "";
      meta.textContent = (tsText ? (tsText + " · ") : "") + text.length + " chars";
      body.appendChild(meta);

      var acts = document.createElement("div");
      acts.className = "clip-actions";

      var copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "ctrl-btn primary";
      copyBtn.textContent = "Copy";
      copyBtn.onclick = function () {
        copyTextFromTextarea(ta);
      };
      acts.appendChild(copyBtn);

      if (/youtube\.com|youtu\.be/i.test(text)) {
        var openLink = document.createElement("a");
        openLink.className = "ctrl-btn link-btn";
        openLink.href = trim(text);
        openLink.target = "_blank";
        openLink.rel = "noopener";
        openLink.textContent = "Open ↗";
        acts.appendChild(openLink);

        if (looksLikePlaylist(text) || /\/(@|channel\/|c\/|user\/)/i.test(text)) {
          var loadBtn = document.createElement("button");
          loadBtn.type = "button";
          loadBtn.className = "ctrl-btn";
          loadBtn.textContent = "Load Here";
          loadBtn.onclick = function () {
            closeModal();
            el("playlist-input").value = trim(text);
            loadInput(trim(text), false);
          };
          acts.appendChild(loadBtn);
        }
      } else if (/^https?:\/\//i.test(trim(text))) {
        var webLink = document.createElement("a");
        webLink.className = "ctrl-btn link-btn";
        webLink.href = trim(text);
        webLink.target = "_blank";
        webLink.rel = "noopener";
        webLink.textContent = "Open ↗";
        acts.appendChild(webLink);
      }

      var clrBtn = document.createElement("button");
      clrBtn.type = "button";
      clrBtn.className = "ctrl-btn";
      clrBtn.textContent = "Clear";
      clrBtn.onclick = function () {
        xhrJSON("DELETE", "/api/clip", null, function (delErr) {
          if (delErr) { showToast("Clear failed", true); return; }
          showToast("Clipboard cleared");
          openPullModal();
        });
      };
      acts.appendChild(clrBtn);

      body.appendChild(acts);

      var hint = document.createElement("div");
      hint.className = "clip-hint";
      hint.innerHTML = 'Send from phone via GET: <code>' + esc(shareExample) + '</code>';
      body.appendChild(hint);

      // Select text immediately so older iOS 9 users can tap Copy in one step if needed
      try {
        ta.focus();
        ta.select();
        if (ta.setSelectionRange) ta.setSelectionRange(0, ta.value.length);
      } catch (e) {}
    });
  }

  // --- Playback ---
  function buildStreamUrl(item) {
    var base = item.stream_url || ("/stream/" + encodeURIComponent(item.id) + ".mp4");
    var sep = base.indexOf("?") === -1 ? "?" : "&";
    return base + sep + "mode=" + encodeURIComponent(state.streamMode);
  }

  function prepareVideo(idx, startPlaying) {
    if (idx < 0 || idx >= state.items.length) return;
    state.currentIndex = idx;
    var item = state.items[idx];
    var streamUrl = buildStreamUrl(item);

    el("video-empty").className = "hidden";
    state.lastHistoryId = "";
    video.pause();
    video.setAttribute("src", streamUrl);
    video.setAttribute("poster", item.thumbnail);
    try { video.load(); } catch (e) {}
    applyPlaybackRate();

    if (startPlaying) {
      clientLog("play id=" + item.id + " idx=" + idx + " mode=" + state.streamMode);
      state.lastHistoryId = item.id;
      recordWatchHistory(item, undefined, true);
      try {
        var p = video.play();
        if (p && typeof p.catch === "function") {
          p.catch(function (err) {
            clientLog("play rejected: " + (err && err.message ? err.message : err));
          });
        }
      } catch (e) {
        clientLog("play throw: " + e);
      }
    }

    updatePlayerPanel();
    updateControlStates();
    renderQueue();
  }

  function togglePlayPause() {
    if (state.currentIndex < 0 && state.items.length) {
      prepareVideo(0, true);
      return;
    }
    if (video.paused) {
      try {
        var p = video.play();
        if (p && typeof p.catch === "function") p.catch(function () {});
      } catch (e) {}
    } else {
      video.pause();
    }
    updateControlStates();
  }

  function getNextIndex(manual) {
    if (!state.items.length) return -1;
    if (!manual && state.repeat === "one") {
      return state.currentIndex;
    }
    var candidates = [];
    for (var i = 0; i < state.items.length; i++) {
      var m = getVideoMeta(state.items[i].id);
      if (state.queueFilter === "archived") {
        if (m.archived) candidates.push(i);
      } else if (state.queueFilter === "fav") {
        if (m.fav && !m.archived) candidates.push(i);
      } else if (state.queueFilter === "unplayed") {
        if (!m.played && !m.archived) candidates.push(i);
      } else {
        if (!m.archived) candidates.push(i);
      }
    }
    if (!candidates.length) {
      var fallback = state.currentIndex + 1;
      if (fallback < state.items.length) return fallback;
      return state.repeat === "all" ? 0 : -1;
    }
    if (state.shuffle && candidates.length > 1) {
      var pick = state.currentIndex;
      var guard = 0;
      while (pick === state.currentIndex && guard < 12) {
        pick = candidates[Math.floor(Math.random() * candidates.length)];
        guard++;
      }
      return pick;
    }
    for (var j = 0; j < candidates.length; j++) {
      if (candidates[j] > state.currentIndex) return candidates[j];
    }
    if (state.repeat === "all") return candidates[0];
    return -1;
  }

  function playNext(manual) {
    var next = getNextIndex(manual);
    if (next === -1) {
      showToast("End of playlist");
      updateControlStates();
      return;
    }
    prepareVideo(next, true);
  }

  function playPrev() {
    if (!state.items.length) return;
    if (video.currentTime > 4) {
      video.currentTime = 0;
      return;
    }
    var prev = state.currentIndex > 0 ? state.currentIndex - 1 : (state.repeat === "all" ? state.items.length - 1 : 0);
    prepareVideo(prev, true);
  }

  // --- UI Updates ---
  function updatePlayerPanel() {
    if (state.currentIndex < 0 || state.currentIndex >= state.items.length) {
      el("now-title").textContent = "Nothing Selected";
      el("now-channel").textContent = "";
      el("now-channel").href = "#";
      el("now-date").textContent = "";
      el("now-pos").textContent = "";
      el("yt-link").className = "ctrl-btn link-btn hidden";
      el("video-empty").className = "";
      return;
    }
    var item = state.items[state.currentIndex];
    el("now-title").textContent = item.title;
    var chName = item.channel || "";
    el("now-channel").textContent = chName ? (chName + " ↗") : "";
    el("now-channel").href = buildChannelHref(item);
    var pub = formatPublishedDate(item);
    el("now-date").textContent = pub ? ("Published " + pub) : "";
    el("now-pos").textContent = "Video " + (state.currentIndex + 1) + " of " + state.items.length;
    el("yt-link").href = item.youtube_url || "#";
    el("yt-link").className = "ctrl-btn link-btn";
    updateNowActionIcons();
  }

  function updateControlStates() {
    var hasItems = state.items.length > 0;
    el("btn-prev").disabled = !hasItems;
    el("btn-play").disabled = !hasItems;
    el("btn-next").disabled = !hasItems;
    el("btn-fullscreen").disabled = !hasItems;
    el("btn-play").innerHTML = (!video.paused && hasItems) ? "&#10074;&#10074; Pause" : "&#9654; Play";

    el("btn-autoplay").className = "ctrl-btn toggle" + (state.autoPlay ? " on" : "");
    el("btn-autoplay").textContent = "Auto-Play: " + (state.autoPlay ? "ON" : "OFF");

    el("btn-shuffle").className = "ctrl-btn toggle" + (state.shuffle ? " on" : "");

    el("btn-repeat").className = "ctrl-btn toggle" + (state.repeat !== "off" ? " on" : "");
    var repLabel = state.repeat === "one" ? "One" : (state.repeat === "all" ? "All" : "Off");
    el("btn-repeat").textContent = "Repeat: " + repLabel;

    var isRemux = state.streamMode === "remux";
    el("btn-mode").className = "ctrl-btn toggle" + (isRemux ? " on" : "");
    el("btn-mode").textContent = isRemux ? ("Mode: Remux (" + state.targetHeight + "p)") : "Mode: Direct (360p)";

    var speedIds = ["speed-075", "speed-100", "speed-125", "speed-150", "speed-200"];
    for (var s = 0; s < speedIds.length; s++) {
      var sb = el(speedIds[s]);
      if (sb) {
        var sr = parseFloat(sb.getAttribute("data-rate"));
        sb.className = "ctrl-btn speed-btn" + (sr === state.playbackRate ? " active" : "");
      }
    }
    updateNowActionIcons();
  }

  function buildQueueRow(item, idx, isCurr, onPlay) {
    var m = getVideoMeta(item.id);
    var row = document.createElement("div");
    row.className = "queue-item" + (isCurr ? " playing" : "") + (m.archived ? " is-archived" : "");
    var dur = formatDuration(item.duration);
    var chName = item.channel || "";
    var chHref = buildChannelHref(item);
    var pub = formatPublishedDate(item);

    row.innerHTML =
      '<div class="queue-thumb-wrap">' +
        '<img src="' + esc(item.thumbnail) + '" alt="">' +
        (dur ? ('<span class="queue-dur">' + esc(dur) + '</span>') : '') +
      '</div>' +
      '<div class="queue-item-title">' + esc((idx + 1) + ". " + item.title) + '</div>';

    var sub = document.createElement("div");
    sub.className = "queue-item-sub";
    if (chName) {
      var chLink = document.createElement("a");
      chLink.className = "queue-ch-link";
      chLink.href = chHref;
      chLink.target = "_blank";
      chLink.rel = "noopener";
      chLink.title = "Open all videos from " + chName + " in a new tab";
      chLink.textContent = chName;
      chLink.onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
      };
      sub.appendChild(chLink);
    }
    if (pub) {
      var dateSpan = document.createElement("span");
      dateSpan.className = "queue-pub-date";
      dateSpan.textContent = (chName ? " · " : "") + pub;
      sub.appendChild(dateSpan);
    }
    row.appendChild(sub);

    var actions = document.createElement("div");
    actions.className = "item-actions";

    var favBtn = document.createElement("button");
    favBtn.type = "button";
    favBtn.className = "item-act-btn" + (m.fav ? " fav-on" : "");
    favBtn.title = m.fav ? "Remove favorite" : "Favorite";
    favBtn.innerHTML = svgStar();
    favBtn.onclick = function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      updateVideoMeta(item.id, { fav: !getVideoMeta(item.id).fav }, item);
    };

    var playedBtn = document.createElement("button");
    playedBtn.type = "button";
    playedBtn.className = "item-act-btn" + (m.played ? " played-on" : "");
    playedBtn.title = m.played ? "Mark unplayed" : "Mark played";
    playedBtn.innerHTML = svgCheck();
    playedBtn.onclick = function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      updateVideoMeta(item.id, { played: !getVideoMeta(item.id).played }, item);
    };

    var archBtn = document.createElement("button");
    archBtn.type = "button";
    archBtn.className = "item-act-btn" + (m.archived ? " archived-on" : "");
    archBtn.title = m.archived ? "Unarchive" : "Archive";
    archBtn.innerHTML = svgArchive();
    archBtn.onclick = function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      updateVideoMeta(item.id, { archived: !getVideoMeta(item.id).archived }, item);
    };

    actions.appendChild(favBtn);
    actions.appendChild(playedBtn);
    actions.appendChild(archBtn);
    row.appendChild(actions);

    row.onclick = onPlay;
    return row;
  }

  function renderQueueTabsOnly() {
    el("tab-upcoming").className = "tab-btn" + (state.queueTab === "upcoming" ? " active" : "");
    el("tab-all").className = "tab-btn" + (state.queueTab === "all" ? " active" : "");
    el("tab-channel").className = "tab-btn" + (state.queueTab === "channel" ? " active" : "");
    var hBtn = el("history-btn");
    if (hBtn) hBtn.className = "top-btn" + (state.queueTab === "history" ? " active" : "");
    var fBtn = el("favs-btn");
    if (fBtn) fBtn.className = "top-btn fav-top-btn" + (state.queueTab === "favs" ? " active" : "");
    var cBtn = el("history-clear-btn");
    if (cBtn) cBtn.className = "filter-clear-btn" + ((state.queueTab === "history" && state.watchHistory.length) ? "" : " hidden");
  }

  function renderQueue() {
    var listEl = el("queue-list");
    listEl.innerHTML = "";
    renderQueueTabsOnly();
    updateFilterButtons();

    if (state.queueTab === "favs") {
      var favList = getGlobalFavItems();
      el("queue-title").textContent = "Favorites (" + favList.length + ")";
      el("queue-subtitle").textContent = "Saved across all channels & playlists";
      if (!favList.length) {
        listEl.innerHTML = '<div class="empty-list">No favorited videos yet. Tap the star icon on any video to save it here.</div>';
        return;
      }
      var currFavId = (state.currentIndex >= 0 && state.currentIndex < state.items.length) ? state.items[state.currentIndex].id : "";
      for (var fv = 0; fv < favList.length; fv++) {
        (function (item, idx) {
          var isCurr = currFavId && item.id === currFavId;
          var row = buildQueueRow(item, idx, isCurr, function () {
            state.playlist = { id: "favs", kind: "favs", title: "Favorites", url: "" };
            state.items = favList;
            prepareVideo(idx, true);
          });
          listEl.appendChild(row);
        })(favList[fv], fv);
      }
      return;
    }

    if (state.queueTab === "history") {
      if (!state.watchHistory.length) {
        el("queue-title").textContent = "Watch History";
        el("queue-subtitle").textContent = "Nothing watched yet";
        listEl.innerHTML = '<div class="empty-list">Videos you play will appear here so you can quickly review or replay them.</div>';
        return;
      }
      var hShown = 0;
      var currHistId = (state.currentIndex >= 0 && state.currentIndex < state.items.length) ? state.items[state.currentIndex].id : "";
      for (var h = 0; h < state.watchHistory.length; h++) {
        (function (item, idx) {
          if (!itemMatchesFilter(item)) return;
          hShown++;
          var isCurr = currHistId && item.id === currHistId;
          var row = buildQueueRow(item, idx, isCurr, function () {
            state.playlist = { id: "history", kind: "history", title: "Watch History", url: "" };
            state.items = state.watchHistory;
            prepareVideo(idx, true);
          });
          var hMeta = document.createElement("div");
          hMeta.className = "hist-meta";
          var metaText = formatWatchedAt(item.watched_at);
          if (item.play_count > 1) metaText += " · " + item.play_count + "x";
          if (item.completed) metaText += " · Completed";
          hMeta.textContent = metaText;
          var actionsDiv = row.getElementsByTagName("div");
          var lastActions = actionsDiv.length ? actionsDiv[actionsDiv.length - 1] : null;
          if (lastActions && lastActions.className === "item-actions") {
            var rmBtn = document.createElement("button");
            rmBtn.type = "button";
            rmBtn.className = "item-act-btn del-btn";
            rmBtn.title = "Remove from history";
            rmBtn.innerHTML = "&times;";
            rmBtn.onclick = function (ev) {
              if (ev && ev.stopPropagation) ev.stopPropagation();
              xhrJSON("DELETE", "/api/watch-history/" + encodeURIComponent(item.id), null, function (err) {
                if (err) { showToast("Remove failed", true); return; }
                var next = [];
                for (var k = 0; k < state.watchHistory.length; k++) {
                  if (state.watchHistory[k].id !== item.id) next.push(state.watchHistory[k]);
                }
                state.watchHistory = next;
                renderQueue();
              });
            };
            lastActions.appendChild(rmBtn);
            row.insertBefore(hMeta, lastActions);
          } else {
            row.appendChild(hMeta);
          }
          listEl.appendChild(row);
        })(state.watchHistory[h], h);
      }
      el("queue-title").textContent = "Watch History (" + hShown + ")";
      el("queue-subtitle").textContent = "Recently played videos";
      if (hShown === 0) {
        listEl.innerHTML = '<div class="empty-list">No history items match the selected filter.</div>';
      }
      return;
    }

    if (state.queueTab === "channel") {
      if (!state.channelItems.length) {
        el("queue-title").textContent = state.channelData ? state.channelData.title : "Channel";
        el("queue-subtitle").textContent = state.channelData ? "0 videos found" : "Enter a channel name above";
        listEl.innerHTML = '<div class="empty-list">Enter a channel name, @handle, or URL above and tap Load.</div>';
        return;
      }
      var chTitle = state.channelData ? state.channelData.title : "Channel";
      var chShown = 0;
      var currId = (state.currentIndex >= 0 && state.currentIndex < state.items.length) ? state.items[state.currentIndex].id : "";
      for (var c = 0; c < state.channelItems.length; c++) {
        (function (item, idx) {
          if (!itemMatchesFilter(item)) return;
          chShown++;
          var isCurr = currId && item.id === currId;
          var row = buildQueueRow(item, idx, isCurr, function () {
            if (state.playlist !== state.channelData) {
              state.playlist = state.channelData;
              state.items = state.channelItems;
            }
            prepareVideo(idx, true);
          });
          listEl.appendChild(row);
        })(state.channelItems[c], c);
      }
      el("queue-title").textContent = chTitle + " (" + chShown + ")";
      el("queue-subtitle").textContent = "All channel videos";
      if (chShown === 0) {
        listEl.innerHTML = '<div class="empty-list">No videos match the selected filter.</div>';
      }
      return;
    }

    if (!state.items.length) {
      el("queue-title").textContent = "Up Next";
      el("queue-subtitle").textContent = "No playlist loaded";
      listEl.innerHTML = '<div class="empty-list">Upcoming videos from your playlist will appear here.</div>';
      return;
    }

    var plTitle = state.playlist ? state.playlist.title : "Playlist";
    var startIdx = (state.queueTab === "upcoming" && state.currentIndex >= 0) ? (state.currentIndex + 1) : 0;
    var shown = 0;
    for (var i = startIdx; i < state.items.length; i++) {
      (function (item, idx) {
        if (!itemMatchesFilter(item)) return;
        shown++;
        var isCurr = idx === state.currentIndex;
        var row = buildQueueRow(item, idx, isCurr, function () {
          // Synchronous inside click handler for iOS 9/10 Safari autoplay policy
          prepareVideo(idx, true);
        });
        listEl.appendChild(row);
      })(state.items[i], i);
    }

    if (state.queueTab === "upcoming" && state.currentIndex >= 0) {
      el("queue-title").textContent = "Up Next (" + shown + ")";
    } else {
      el("queue-title").textContent = plTitle + " (" + shown + ")";
    }
    el("queue-subtitle").textContent = plTitle;

    if (shown === 0) {
      var doneBox = document.createElement("div");
      doneBox.className = "empty-list";
      if (state.queueFilter !== "all") {
        doneBox.textContent = "No videos match the selected filter.";
      } else {
        doneBox.textContent = state.repeat === "all"
          ? "Last video playing — Repeat All will loop back to #1."
          : "Last video in this playlist. Switch to All to pick earlier videos.";
      }
      listEl.appendChild(doneBox);
    }
  }

  // --- Wire Events ---
  function bindEvents() {
    el("load-btn").onclick = function () {
      loadInput(el("playlist-input").value, false);
    };
    el("fav-channel-select").onchange = function () {
      var sel = el("fav-channel-select");
      var q = sel.value;
      if (!q) return;
      var opt = sel.options[sel.selectedIndex];
      var name = (opt && opt.getAttribute("data-name")) ? opt.getAttribute("data-name") : (opt ? opt.textContent : q);
      el("playlist-input").value = name;
      loadChannel(q, false, true, name);
    };
    el("playlist-input").onkeydown = function (ev) {
      var code = ev.keyCode || ev.which;
      if (code === 13) {
        loadInput(el("playlist-input").value, false);
      }
    };
    el("save-btn").onclick = saveCurrentPlaylist;
    el("saved-btn").onclick = openSavedModal;
    el("history-btn").onclick = function () {
      if (state.queueTab === "history") {
        state.queueTab = "upcoming";
        renderQueue();
      } else {
        state.queueTab = "history";
        loadWatchHistory(true);
        renderQueue();
      }
    };
    el("favs-btn").onclick = function () {
      if (state.queueTab === "favs") {
        state.queueTab = "upcoming";
        renderQueue();
      } else {
        state.queueTab = "favs";
        loadVideoMeta(true);
        renderQueue();
      }
    };
    el("pull-btn").onclick = openPullModal;
    el("history-clear-btn").onclick = function () {
      if (!state.watchHistory.length) return;
      if (!window.confirm("Clear all watch history?")) return;
      xhrJSON("DELETE", "/api/watch-history", null, function (err) {
        if (err) { showToast("Clear failed", true); return; }
        state.watchHistory = [];
        renderQueue();
        showToast("Watch history cleared");
      });
    };
    el("refresh-btn").onclick = function () {
      if (state.queueTab === "channel" && (state.channelQuery || (state.channelData && state.channelData.url))) {
        loadChannel(state.channelQuery || state.channelData.url, true, state.playlist === state.channelData);
        return;
      }
      var u = (state.playlist && state.playlist.url) ? state.playlist.url : el("playlist-input").value;
      if (u) loadInput(u, true);
    };

    el("modal-close").onclick = closeModal;
    el("modal-overlay").onclick = function (ev) {
      if (ev.target === el("modal-overlay")) closeModal();
    };

    el("btn-prev").onclick = playPrev;
    el("btn-play").onclick = togglePlayPause;
    el("btn-next").onclick = function () { playNext(true); };

    el("btn-autoplay").onclick = function () {
      state.autoPlay = !state.autoPlay;
      storageSet("ytlite_autoplay", state.autoPlay ? "1" : "0");
      updateControlStates();
      showToast("Auto-Play " + (state.autoPlay ? "enabled" : "disabled"));
    };

    el("btn-shuffle").onclick = function () {
      state.shuffle = !state.shuffle;
      storageSet("ytlite_shuffle", state.shuffle ? "1" : "0");
      updateControlStates();
    };

    el("btn-repeat").onclick = function () {
      if (state.repeat === "off") state.repeat = "all";
      else if (state.repeat === "all") state.repeat = "one";
      else state.repeat = "off";
      storageSet("ytlite_repeat", state.repeat);
      updateControlStates();
    };

    el("btn-mode").onclick = function () {
      var wasPlaying = !video.paused;
      state.streamMode = (state.streamMode === "remux") ? "direct" : "remux";
      storageSet("ytlite_stream_mode", state.streamMode);
      updateControlStates();
      var label = state.streamMode === "remux"
        ? ("Remux (" + state.targetHeight + "p cached)")
        : "Direct (360p proxy, no disk cache)";
      showToast("Mode: " + label);
      if (state.currentIndex >= 0 && state.currentIndex < state.items.length) {
        prepareVideo(state.currentIndex, wasPlaying);
      }
    };

    el("btn-fullscreen").onclick = function () {
      if (state.currentIndex < 0 || !state.items.length) return;
      try {
        // Exit if already in fullscreen
        if (document.fullscreenElement && document.exitFullscreen) {
          document.exitFullscreen();
          return;
        }
        if (document.webkitFullscreenElement && document.webkitExitFullscreen) {
          document.webkitExitFullscreen();
          return;
        }
        if (video.webkitDisplayingFullscreen && video.webkitExitFullscreen) {
          video.webkitExitFullscreen();
          return;
        }
        // Enter fullscreen (iOS 9/10 Safari uses webkitEnterFullscreen on <video>)
        if (typeof video.webkitEnterFullscreen === "function") {
          video.webkitEnterFullscreen();
          return;
        }
        if (typeof video.requestFullscreen === "function") {
          video.requestFullscreen();
          return;
        }
        if (typeof video.webkitRequestFullscreen === "function") {
          video.webkitRequestFullscreen();
          return;
        }
        if (typeof video.msRequestFullscreen === "function") {
          video.msRequestFullscreen();
          return;
        }
        showToast("Tap the fullscreen icon inside the video player", false);
      } catch (e) {
        showToast("Tap Play first, then tap Fullscreen", true);
      }
    };

    el("tab-upcoming").onclick = function () {
      state.queueTab = "upcoming";
      renderQueue();
    };
    el("tab-all").onclick = function () {
      state.queueTab = "all";
      renderQueue();
    };
    el("tab-channel").onclick = function () {
      state.queueTab = "channel";
      if (!state.channelItems.length && state.currentIndex >= 0 && state.currentIndex < state.items.length) {
        var currItem = state.items[state.currentIndex];
        var chTarget = currItem.channel_id || currItem.channel || "";
        if (chTarget) {
          loadChannel(chTarget, false, false);
          return;
        }
      }
      renderQueue();
    };

    // Speed buttons
    var speedIds = ["speed-075", "speed-100", "speed-125", "speed-150", "speed-200"];
    for (var sp = 0; sp < speedIds.length; sp++) {
      (function (btn) {
        if (!btn) return;
        btn.onclick = function () {
          var rate = parseFloat(btn.getAttribute("data-rate")) || 1;
          state.playbackRate = rate;
          storageSet("ytlite_playback_rate", String(rate));
          applyPlaybackRate();
          updateControlStates();
          showToast("Speed: " + rate + "x");
        };
      })(el(speedIds[sp]));
    }

    // Current video meta action buttons
    el("now-fav").onclick = function () {
      if (state.currentIndex < 0 || state.currentIndex >= state.items.length) return;
      var cur = state.items[state.currentIndex];
      updateVideoMeta(cur.id, { fav: !getVideoMeta(cur.id).fav }, cur);
    };
    el("now-played").onclick = function () {
      if (state.currentIndex < 0 || state.currentIndex >= state.items.length) return;
      var cur = state.items[state.currentIndex];
      updateVideoMeta(cur.id, { played: !getVideoMeta(cur.id).played }, cur);
    };
    el("now-archive").onclick = function () {
      if (state.currentIndex < 0 || state.currentIndex >= state.items.length) return;
      var cur = state.items[state.currentIndex];
      updateVideoMeta(cur.id, { archived: !getVideoMeta(cur.id).archived }, cur);
    };

    // Icon-only queue filter buttons
    var filterMap = [
      ["filter-all", "all"],
      ["filter-unplayed", "unplayed"],
      ["filter-fav", "fav"],
      ["filter-archived", "archived"]
    ];
    for (var f = 0; f < filterMap.length; f++) {
      (function (btnId, filterName) {
        el(btnId).onclick = function () {
          state.queueFilter = filterName;
          storageSet("ytlite_queue_filter", filterName);
          loadVideoMeta(true);
          renderQueue();
        };
      })(filterMap[f][0], filterMap[f][1]);
    }

    // HTML5 Video events
    video.addEventListener("loadedmetadata", applyPlaybackRate);
    video.addEventListener("canplay", applyPlaybackRate);
    video.addEventListener("play", function () {
      applyPlaybackRate();
      if (state.currentIndex >= 0 && state.currentIndex < state.items.length) {
        var playingItem = state.items[state.currentIndex];
        if (state.lastHistoryId !== playingItem.id) {
          state.lastHistoryId = playingItem.id;
          recordWatchHistory(playingItem, undefined, true);
        }
      }
      updateControlStates();
    });
    video.addEventListener("pause", updateControlStates);
    video.addEventListener("webkitbeginfullscreen", function () {
      el("btn-fullscreen").innerHTML = "&#x26F6; Exit Fullscreen";
    });
    video.addEventListener("webkitendfullscreen", function () {
      el("btn-fullscreen").innerHTML = "&#x26F6; Fullscreen";
    });
    document.addEventListener("fullscreenchange", function () {
      el("btn-fullscreen").innerHTML = document.fullscreenElement ? "&#x26F6; Exit Fullscreen" : "&#x26F6; Fullscreen";
    });
    document.addEventListener("webkitfullscreenchange", function () {
      el("btn-fullscreen").innerHTML = document.webkitFullscreenElement ? "&#x26F6; Exit Fullscreen" : "&#x26F6; Fullscreen";
    });
    video.addEventListener("ended", function () {
      clientLog("ended idx=" + state.currentIndex + " autoplay=" + state.autoPlay);
      if (state.currentIndex >= 0 && state.currentIndex < state.items.length) {
        var finishedItem = state.items[state.currentIndex];
        recordWatchHistory(finishedItem, true, false);
        if (!getVideoMeta(finishedItem.id).played) {
          updateVideoMeta(finishedItem.id, { played: true }, finishedItem);
        }
      }
      if (state.autoPlay || state.repeat === "one") {
        playNext(false);
      } else {
        updateControlStates();
      }
    });
    video.addEventListener("error", function () {
      var code = video.error ? video.error.code : 0;
      var reason = "unknown";
      if (code === 1) reason = "aborted";
      else if (code === 2) reason = "network error";
      else if (code === 3) reason = "decode error";
      else if (code === 4) reason = "source/format error";
      clientLog("video error code=" + code + " idx=" + state.currentIndex + " src=" + video.currentSrc);
      showToast("Video error (" + reason + ", c=" + code + ")", true);
      updateControlStates();
    });
  }

  bindEvents();
  bootstrap();
})();
