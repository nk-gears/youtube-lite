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
    pendingSeek: null,    // { id, time } to restore after Home Screen reload
    lastResumeSaveMs: 0,
    castMode: false,
    castSource: "pi",     // "pi" (Via Pi) | "youtube" (Play Direct via YouTube app)
    castDevices: [],
    castDeviceUuid: "",
    castStatus: null,
    castPollTimer: null,
    castLastPlayerState: "",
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
        opt.setAttribute("data-type", ch.type || "channel");
        sel.appendChild(opt);
      }
      if (currVal) sel.value = currVal;
      updateNowActionIcons();
    });
  }

  function findFavChannelEntry(item) {
    if (!item) return null;
    var chName = String(item.channel || "").toLowerCase();
    var chId = String(item.channel_id || "").toLowerCase();
    if (!chName && !chId) return null;
    for (var i = 0; i < state.favChannels.length; i++) {
      var fc = state.favChannels[i];
      var fcId = String(fc.id || "").toLowerCase();
      var fcName = String(fc.name || "").toLowerCase();
      var fcQuery = String(fc.query || "").toLowerCase();
      if (chId && (fcId === chId || fcQuery === chId)) return fc;
      if (chName && (fcName === chName || fcId === chName)) return fc;
    }
    return null;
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
    var cs = storageGet("ytlite_cast_source");
    if (cs === "youtube" || cs === "pi") state.castSource = cs;
    updateCastSourceUI();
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
    var favChBtn = el("now-fav-channel");
    favBtn.disabled = !hasItem;
    playedBtn.disabled = !hasItem;
    archBtn.disabled = !hasItem;
    if (!hasItem) {
      favBtn.className = "icon-btn";
      playedBtn.className = "icon-btn";
      archBtn.className = "icon-btn";
      if (favChBtn) {
        favChBtn.disabled = true;
        favChBtn.className = "icon-btn";
        favChBtn.title = "Favourite this channel";
      }
      return;
    }
    var curItem = state.items[state.currentIndex];
    var m = getVideoMeta(curItem.id);
    favBtn.className = "icon-btn" + (m.fav ? " fav-on" : "");
    playedBtn.className = "icon-btn" + (m.played ? " played-on" : "");
    archBtn.className = "icon-btn" + (m.archived ? " archived-on" : "");
    if (favChBtn) {
      var hasCh = !!(curItem.channel || curItem.channel_id);
      favChBtn.disabled = !hasCh;
      var savedCh = hasCh ? findFavChannelEntry(curItem) : null;
      favChBtn.className = "icon-btn" + (savedCh ? " fav-ch-on" : "");
      favChBtn.title = savedCh
        ? ('Remove "' + (savedCh.name || curItem.channel) + '" from Fav Channels')
        : "Favourite this channel";
    }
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

  function looksLikeRemoteFeed(raw) {
    var s = trim(raw);
    if (!/^https?:\/\//i.test(s)) return false;
    if (/^https?:\/\/(?:www\.|m\.|music\.)?youtube\.com(\/|$|\?)/i.test(s)) return false;
    if (/^https?:\/\/youtu\.be(\/|$|\?)/i.test(s)) return false;
    return true;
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
      showToast("Enter a playlist URL/ID, @handle, channel name, or JSON feed URL", true);
      return;
    }
    if (looksLikeRemoteFeed(s)) {
      loadRemoteFeed(s, forceRefresh, true, "");
    } else if (looksLikePlaylist(s)) {
      loadPlaylist(s, forceRefresh);
    } else {
      loadChannel(s, forceRefresh, true);
    }
  }

  function loadResumeState() {
    var raw = storageGet("ytlite_resume_state");
    if (!raw) return null;
    try {
      var obj = JSON.parse(raw);
      return (obj && typeof obj === "object") ? obj : null;
    } catch (e) {
      return null;
    }
  }

  function saveResumeState(overrideTime) {
    if (state.currentIndex < 0 || state.currentIndex >= state.items.length) return;
    var item = state.items[state.currentIndex];
    if (!item || !item.id) return;
    var pl = state.playlist || {};
    var sourceKind = pl.kind || "playlist";
    var sourceQuery = "";
    var sourceName = "";
    if (sourceKind === "channel") {
      sourceQuery = state.channelQuery || pl.url || "";
      sourceName = el("playlist-input").value || pl.title || sourceQuery;
    } else if (sourceKind === "remote") {
      sourceQuery = pl.url || "";
      sourceName = el("playlist-input").value || pl.title || sourceQuery;
    } else if (sourceKind === "playlist") {
      sourceQuery = pl.url || el("playlist-input").value || "";
      sourceName = pl.title || sourceQuery;
    } else {
      sourceQuery = sourceKind;
      sourceName = pl.title || "";
    }
    var curTime = (overrideTime !== undefined) ? overrideTime : (video.currentTime || 0);
    if (isNaN(curTime) || curTime < 0) curTime = 0;
    var payload = {
      sourceKind: sourceKind,
      sourceQuery: sourceQuery,
      sourceName: sourceName,
      videoId: item.id,
      index: state.currentIndex,
      time: Math.floor(curTime),
      tab: state.queueTab,
      updatedAt: new Date().getTime()
    };
    storageSet("ytlite_resume_state", JSON.stringify(payload));
  }

  function findItemIndexByResume(items, resumeObj) {
    if (!items || !items.length || !resumeObj) return 0;
    if (resumeObj.videoId) {
      for (var i = 0; i < items.length; i++) {
        if (items[i].id === resumeObj.videoId) return i;
      }
    }
    var idx = parseInt(resumeObj.index, 10);
    if (!isNaN(idx) && idx >= 0 && idx < items.length) return idx;
    return 0;
  }

  function applyPendingSeek() {
    var ps = state.pendingSeek;
    if (!ps) return;
    if (state.currentIndex < 0 || state.currentIndex >= state.items.length) return;
    var item = state.items[state.currentIndex];
    if (!item || item.id !== ps.id) {
      state.pendingSeek = null;
      return;
    }
    if (ps.time >= 5) {
      var target = ps.time;
      var dur = video.duration;
      if (dur && !isNaN(dur) && dur > 0 && target >= dur - 3) {
        state.pendingSeek = null;
        return;
      }
      try {
        video.currentTime = target;
        state.pendingSeek = null;
        showToast("Resumed at " + formatDuration(target) + " — tap Play");
      } catch (e) {}
    } else {
      state.pendingSeek = null;
    }
  }

  function bootstrap() {
    loadPrefs();
    loadSavedPlaylists();
    loadFavChannels();
    syncExistingCastSession();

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
        loadWatchHistory(false);
        loadVideoMeta();
        var urlChName = trim(getQueryParam("name")) || urlChannel;
        el("playlist-input").value = urlChName;
        state.queueTab = "channel";
        loadChannel(urlChannel, false, true, urlChName);
        return;
      }

      var resume = loadResumeState();
      if (resume && resume.sourceKind === "favs") {
        loadWatchHistory(false);
        state.queueTab = resume.tab || "favs";
        xhrJSON("GET", "/api/video-meta", null, function (mErr, mData) {
          if (!mErr && mData && mData.items) state.videoMeta = mData.items;
          var favs = getGlobalFavItems();
          if (favs.length) {
            state.playlist = { id: "favs", kind: "favs", title: "Favorites", url: "" };
            state.items = favs;
            var fi = findItemIndexByResume(favs, resume);
            prepareVideo(fi, false, resume.time);
          }
          renderQueue();
        });
        return;
      }

      if (resume && resume.sourceKind === "history") {
        loadVideoMeta();
        state.queueTab = resume.tab || "history";
        xhrJSON("GET", "/api/watch-history", null, function (hErr, hData) {
          if (!hErr && hData && hData.items) state.watchHistory = hData.items;
          if (state.watchHistory.length) {
            state.playlist = { id: "history", kind: "history", title: "Watch History", url: "" };
            state.items = state.watchHistory;
            var hi = findItemIndexByResume(state.watchHistory, resume);
            prepareVideo(hi, false, resume.time);
          }
          renderQueue();
        });
        return;
      }

      loadWatchHistory(false);
      loadVideoMeta();

      if (resume && resume.sourceKind === "remote" && resume.sourceQuery) {
        el("playlist-input").value = resume.sourceName || resume.sourceQuery;
        state.queueTab = resume.tab || "all";
        loadRemoteFeed(resume.sourceQuery, false, true, resume.sourceName, resume);
        return;
      }

      if (resume && resume.sourceKind === "channel" && resume.sourceQuery) {
        el("playlist-input").value = resume.sourceName || resume.sourceQuery;
        state.queueTab = resume.tab || "channel";
        loadChannel(resume.sourceQuery, false, true, resume.sourceName, resume);
        return;
      }

      if (resume && resume.sourceKind === "playlist" && resume.sourceQuery) {
        el("playlist-input").value = resume.sourceQuery;
        loadPlaylist(resume.sourceQuery, false, resume);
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
  function loadPlaylist(rawUrl, forceRefresh, resumeObj) {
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
      if (resumeObj && (resumeObj.tab === "upcoming" || resumeObj.tab === "all")) {
        state.queueTab = resumeObj.tab;
      } else if (state.queueTab === "channel") {
        state.queueTab = "upcoming";
      }
      el("playlist-input").value = data.url || urlStr;
      storageSet("ytlite_last_playlist", data.url || urlStr);

      if (!state.items.length) {
        el("queue-title").textContent = data.title || "Playlist";
        el("queue-subtitle").textContent = "0 playable videos";
        el("queue-list").innerHTML = '<div class="empty-list">No public videos found in this playlist.</div>';
        updatePlayerPanel();
        return;
      }

      var targetIdx = resumeObj ? findItemIndexByResume(state.items, resumeObj) : 0;
      var targetTime = resumeObj ? (parseInt(resumeObj.time, 10) || 0) : 0;
      state.currentIndex = targetIdx;
      prepareVideo(targetIdx, false, targetTime);
      renderQueue();
      if (!resumeObj) {
        showToast("Loaded " + state.items.length + " video(s)");
      }
    });
  }

  function loadChannel(rawQuery, forceRefresh, setAsActive, displayName, resumeObj) {
    var qStr = trim(rawQuery);
    if (!qStr) {
      showToast("Enter a channel name, @handle, or URL", true);
      return;
    }
    var shownLabel = trim(displayName || "");
    state.queueTab = (resumeObj && resumeObj.tab) ? resumeObj.tab : "channel";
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
          var targetIdx = resumeObj ? findItemIndexByResume(state.items, resumeObj) : 0;
          var targetTime = resumeObj ? (parseInt(resumeObj.time, 10) || 0) : 0;
          state.currentIndex = targetIdx;
          prepareVideo(targetIdx, false, targetTime);
        } else {
          updatePlayerPanel();
        }
      }
      renderQueue();
      if (!resumeObj) {
        showToast('Channel "' + (data.title || qStr) + '": ' + state.channelItems.length + " video(s)");
      }
    });
  }

  function loadRemoteFeed(rawUrl, forceRefresh, setAsActive, displayName, resumeObj) {
    var urlStr = trim(rawUrl);
    if (!urlStr) {
      showToast("Enter a remote JSON feed URL", true);
      return;
    }
    var shownLabel = trim(displayName || "");
    if (shownLabel) {
      el("playlist-input").value = shownLabel;
    }
    el("queue-title").textContent = shownLabel || "Custom Source";
    el("queue-subtitle").textContent = "Loading remote feed...";
    el("queue-list").innerHTML = '<div class="empty-list">Loading videos from remote source...</div>';

    var api = "/api/remote-feed?url=" + encodeURIComponent(urlStr) +
      (shownLabel ? ("&title=" + encodeURIComponent(shownLabel)) : "") +
      (forceRefresh ? "&refresh=1" : "");
    xhrJSON("GET", api, null, function (err, data) {
      if (err || !data) {
        el("queue-subtitle").textContent = "Feed load failed";
        el("queue-list").innerHTML = '<div class="empty-list">' + esc(err || "Failed to load remote feed.") + '</div>';
        showToast("Feed error: " + (err || "error"), true);
        return;
      }
      if (setAsActive) {
        state.playlist = data;
        state.items = data.items || [];
        state.currentIndex = -1;
        state.queueTab = (resumeObj && (resumeObj.tab === "upcoming" || resumeObj.tab === "all")) ? resumeObj.tab : "all";
        el("playlist-input").value = shownLabel || data.title || urlStr;
        storageSet("ytlite_last_playlist", urlStr);
        if (state.items.length) {
          var targetIdx = resumeObj ? findItemIndexByResume(state.items, resumeObj) : 0;
          var targetTime = resumeObj ? (parseInt(resumeObj.time, 10) || 0) : 0;
          state.currentIndex = targetIdx;
          prepareVideo(targetIdx, false, targetTime);
        } else {
          updatePlayerPanel();
        }
      }
      renderQueue();
      if (!resumeObj) {
        showToast('Loaded "' + (data.title || "Custom Source") + '": ' + (data.items ? data.items.length : 0) + " video(s)");
      }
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

  function openSaveVideoModal() {
    if (state.currentIndex < 0 || state.currentIndex >= state.items.length) {
      showToast("Select a video first", true);
      return;
    }
    var item = state.items[state.currentIndex];
    var titleParam = item.title ? ("&title=" + encodeURIComponent(item.title)) : "";
    var dl360 = "/download/" + encodeURIComponent(item.id) + ".mp4?quality=360" + titleParam;
    var dl720 = "/download/" + encodeURIComponent(item.id) + ".mp4?quality=720" + titleParam;
    var fullUrl = window.location.origin + dl360;

    el("modal-title").textContent = "Save Video / Offline";
    var body = el("modal-body");
    body.innerHTML = "";

    var nameDiv = document.createElement("div");
    nameDiv.className = "clip-meta";
    nameDiv.style.marginTop = "0";
    nameDiv.style.color = "#f1f3f7";
    nameDiv.style.fontWeight = "600";
    nameDiv.textContent = item.title || item.id;
    body.appendChild(nameDiv);

    var acts = document.createElement("div");
    acts.className = "clip-actions";

    var btn360 = document.createElement("a");
    btn360.className = "ctrl-btn primary link-btn";
    btn360.href = dl360;
    btn360.setAttribute("download", (item.id || "video") + ".mp4");
    btn360.target = "_blank";
    btn360.rel = "noopener";
    btn360.textContent = "Download 360p MP4";
    acts.appendChild(btn360);

    var btn720 = document.createElement("a");
    btn720.className = "ctrl-btn link-btn";
    btn720.href = dl720;
    btn720.setAttribute("download", (item.id || "video") + ".mp4");
    btn720.target = "_blank";
    btn720.rel = "noopener";
    btn720.textContent = "Download 720p MP4";
    acts.appendChild(btn720);

    body.appendChild(acts);

    var label = document.createElement("div");
    label.className = "clip-meta";
    label.textContent = "Direct MP4 URL (paste into VLC or Documents app for offline playback on iPad 4):";
    body.appendChild(label);

    var ta = document.createElement("textarea");
    ta.className = "clip-textarea";
    ta.style.minHeight = "70px";
    ta.readOnly = true;
    ta.value = fullUrl;
    body.appendChild(ta);

    var copyRow = document.createElement("div");
    copyRow.className = "clip-actions";
    copyRow.style.marginTop = "8px";
    var copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "ctrl-btn";
    copyBtn.textContent = "Copy 360p URL";
    copyBtn.onclick = function () {
      copyTextFromTextarea(ta);
    };
    copyRow.appendChild(copyBtn);
    body.appendChild(copyRow);

    var hint = document.createElement("div");
    hint.className = "clip-hint";
    hint.innerHTML =
      "<strong>iPad 4 (iOS 10.3.3) offline tip:</strong> Safari on iOS 10 does not support in-browser Service Worker offline video caching or direct saving to the stock Videos app. " +
      "Install <strong>VLC for Mobile</strong> or <strong>Documents</strong> (last compatible iOS 10 version), paste the URL above to download for 100% offline playback — or download on your Mac and sync via Finder/iTunes into the Videos app.";
    body.appendChild(hint);

    el("modal-overlay").className = "";
  }

  // --- Playback ---
  function buildStreamUrl(item) {
    var base = item.stream_url || ("/stream/" + encodeURIComponent(item.id) + ".mp4");
    var sep = base.indexOf("?") === -1 ? "?" : "&";
    return base + sep + "mode=" + encodeURIComponent(state.streamMode);
  }

  function prepareVideo(idx, startPlaying, resumeSec) {
    if (idx < 0 || idx >= state.items.length) return;
    state.currentIndex = idx;
    var item = state.items[idx];
    var streamUrl = buildStreamUrl(item);
    var seekSec = parseInt(resumeSec, 10) || 0;
    state.pendingSeek = (seekSec >= 5) ? { id: item.id, time: seekSec } : null;

    el("video-empty").className = "hidden";
    state.lastHistoryId = "";
    video.pause();
    video.setAttribute("src", streamUrl);
    video.setAttribute("poster", item.thumbnail);
    try { video.load(); } catch (e) {}
    applyPlaybackRate();
    saveResumeState(seekSec);

    if (startPlaying) {
      if (state.castMode) {
        video.pause();
        castPlayItem(item, seekSec);
        updatePlayerPanel();
        updateControlStates();
        renderQueue();
        return;
      }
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

  function castRefreshDevices(forceRefresh, onDone) {
    var sel = el("cast-device-select");
    if (sel) sel.innerHTML = '<option value="">Scanning LAN...</option>';
    xhrJSON("GET", "/api/cast/devices" + (forceRefresh ? "?refresh=1" : ""), null, function (err, data) {
      if (err || !data || data.available === false) {
        if (sel) sel.innerHTML = '<option value="">Cast unavailable</option>';
        showToast((data && data.error) ? data.error : (err || "Cast unavailable"), true);
        if (onDone) onDone([]);
        return;
      }
      state.castDevices = data.items || [];
      if (!sel) {
        if (onDone) onDone(state.castDevices);
        return;
      }
      sel.innerHTML = "";
      if (!state.castDevices.length) {
        sel.innerHTML = '<option value="">No Chromecasts found</option>';
        if (onDone) onDone([]);
        return;
      }
      var savedUuid = (state.castStatus && state.castStatus.active && state.castStatus.device_uuid)
        ? state.castStatus.device_uuid
        : (state.castDeviceUuid || storageGet("ytlite_cast_device") || "");
      var matched = "";
      for (var i = 0; i < state.castDevices.length; i++) {
        var d = state.castDevices[i];
        var opt = document.createElement("option");
        opt.value = d.uuid;
        opt.textContent = d.name + (d.model ? (" (" + d.model + ")") : "");
        sel.appendChild(opt);
        if (d.uuid === savedUuid || d.name === savedUuid) matched = d.uuid;
      }
      sel.value = matched || state.castDevices[0].uuid;
      state.castDeviceUuid = sel.value;
      storageSet("ytlite_cast_device", state.castDeviceUuid);
      if (onDone) onDone(state.castDevices);
    });
  }

  function castAttach(deviceRef, cb) {
    xhrJSON("POST", "/api/cast/attach", { device: deviceRef || "" }, function (err, st) {
      if (!err && st) {
        applyCastStatus(st);
      }
      if (cb) cb(err, st);
    });
  }

  function syncExistingCastSession() {
    xhrJSON("GET", "/api/cast/status", null, function (err, st) {
      if (err || !st || !st.active) return;
      var ps = st.player_state || "";
      if (ps === "PLAYING" || ps === "PAUSED" || ps === "BUFFERING") {
        state.castMode = true;
        if (st.device_uuid) {
          state.castDeviceUuid = st.device_uuid;
          storageSet("ytlite_cast_device", st.device_uuid);
        }
        var btn = el("btn-cast");
        if (btn) btn.className = "ctrl-btn toggle on";
        applyCastStatus(st);
        startCastPolling();
      }
    });
  }

  function updateCastSourceUI() {
    var piBtn = el("cast-src-pi");
    var ytBtn = el("cast-src-yt");
    var note = el("cast-src-note");
    var isYt = (state.castSource === "youtube");
    if (piBtn) piBtn.className = "ctrl-btn cast-src-btn" + (isYt ? "" : " on");
    if (ytBtn) ytBtn.className = "ctrl-btn cast-src-btn" + (isYt ? " on" : "");
    if (note) {
      note.textContent = isYt
        ? "Direct from YouTube app (may show ads)"
        : "Streams from Pi (ad-free)";
    }
  }

  function castPlayItem(item, startSec, overrideSource) {
    if (!item || !item.id) return;
    var dev = state.castDeviceUuid || (el("cast-device-select") ? el("cast-device-select").value : "");
    if (!dev) {
      showToast("Select a Chromecast device first", true);
      return;
    }
    var src = (overrideSource === "youtube" || overrideSource === "pi") ? overrideSource : state.castSource;
    el("cast-state-label").textContent = (src === "youtube") ? "YOUTUBE..." : "LOADING...";
    state.lastHistoryId = item.id;
    recordWatchHistory(item, undefined, true);
    xhrJSON("POST", "/api/cast/play", {
      device: dev,
      video_id: item.id,
      title: item.title || item.id,
      mode: state.streamMode,
      source: src,
      start_time: startSec || 0
    }, function (err, st) {
      if (err) {
        el("cast-state-label").textContent = "ERROR";
        showToast("Cast failed: " + err, true);
        return;
      }
      applyCastStatus(st);
      showToast((src === "youtube" ? "Playing directly on " : "Casting to ") + (st && st.device ? st.device : "TV"));
    });
  }

  function applyCastStatus(st) {
    if (!st) return;
    state.castStatus = st;
    var pState = st.player_state || (st.active ? "IDLE" : "OFF");
    el("cast-state-label").textContent = (st.active && st.source === "youtube") ? ("YT · " + pState) : pState;
    if (st.active && st.device_uuid && el("cast-device-select") && el("cast-device-select").value !== st.device_uuid) {
      var sel = el("cast-device-select");
      for (var si = 0; si < sel.options.length; si++) {
        if (sel.options[si].value === st.device_uuid) {
          sel.value = st.device_uuid;
          state.castDeviceUuid = st.device_uuid;
          break;
        }
      }
    }
    if (st.title) {
      el("cast-now-title").textContent = st.title;
    } else if (st.active && (pState === "PLAYING" || pState === "PAUSED" || pState === "BUFFERING") && st.app_name) {
      el("cast-now-title").textContent = "Playing on " + st.app_name;
    } else if (state.currentIndex >= 0 && state.currentIndex < state.items.length) {
      el("cast-now-title").textContent = state.items[state.currentIndex].title || "";
    }
    var isPlaying = (pState === "PLAYING" || pState === "BUFFERING");
    el("cast-playpause").innerHTML = isPlaying ? "&#10074;&#10074; Pause" : "&#9654; Play";
    var cur = Math.floor(st.current_time || 0);
    var dur = Math.floor(st.duration || 0);
    el("cast-cur-time").textContent = formatDuration(cur) || "0:00";
    el("cast-dur-time").textContent = formatDuration(dur) || "0:00";
    var seekEl = el("cast-seek");
    if (seekEl && dur > 0) {
      seekEl.max = String(dur);
      seekEl.value = String(Math.min(cur, dur));
    }
    var vol = (st.volume_level !== undefined && st.volume_level !== null) ? st.volume_level : 50;
    el("cast-volume").value = String(vol);
    el("cast-vol-label").textContent = st.volume_muted ? "Muted" : (vol + "%");
    el("cast-mute-btn").textContent = st.volume_muted ? "Unmute" : "Mute";

    // Auto-advance when Chromecast finishes playing
    if (state.castMode && state.castLastPlayerState === "PLAYING" && pState === "IDLE" && st.idle_reason === "FINISHED") {
      if (state.currentIndex >= 0 && state.currentIndex < state.items.length) {
        var fin = state.items[state.currentIndex];
        recordWatchHistory(fin, true, false);
        if (!getVideoMeta(fin.id).played) updateVideoMeta(fin.id, { played: true }, fin);
        saveResumeState(0);
      }
      if (state.autoPlay || state.repeat === "one") {
        playNext(false);
      }
    }
    state.castLastPlayerState = pState;
  }

  function startCastPolling() {
    stopCastPolling();
    state.castPollTimer = setInterval(function () {
      if (!state.castMode) return;
      xhrJSON("GET", "/api/cast/status", null, function (err, st) {
        if (!err && st) applyCastStatus(st);
      });
    }, 2000);
  }

  function stopCastPolling() {
    if (state.castPollTimer) {
      clearInterval(state.castPollTimer);
      state.castPollTimer = null;
    }
  }

  function openCastModal() {
    var ov = el("cast-modal-overlay");
    if (ov) ov.className = "";
    updateCastSourceUI();
    var st = state.castStatus;
    var tvActive = st && st.active && (st.player_state === "PLAYING" || st.player_state === "PAUSED" || st.player_state === "BUFFERING");
    if (!tvActive && state.currentIndex >= 0 && state.currentIndex < state.items.length) {
      el("cast-now-title").textContent = state.items[state.currentIndex].title || "";
    }
  }

  function closeCastModal() {
    var ov = el("cast-modal-overlay");
    if (ov) ov.className = "hidden";
  }

  function setCastMode(enabled) {
    state.castMode = !!enabled;
    var btn = el("btn-cast");
    if (btn) btn.className = "ctrl-btn toggle" + (state.castMode ? " on" : "");
    if (state.castMode) {
      video.pause();
      openCastModal();
      startCastPolling();
      // Immediately check for an active server session or attach non-destructively to the TV
      xhrJSON("GET", "/api/cast/status", null, function (err, st) {
        var alreadyActive = !err && st && st.active && (st.player_state === "PLAYING" || st.player_state === "PAUSED" || st.player_state === "BUFFERING");
        if (!err && st) applyCastStatus(st);
        castRefreshDevices(false, function (devices) {
          if (!alreadyActive && devices && devices.length) {
            castAttach(state.castDeviceUuid || devices[0].uuid);
          }
        });
      });
    } else {
      closeCastModal();
      stopCastPolling();
      xhrJSON("POST", "/api/cast/stop", { disconnect: false }, function () {});
      showToast("Cast Mode OFF");
    }
    updateControlStates();
  }

  function togglePlayPause() {
    if (state.castMode) {
      var ps = state.castStatus ? state.castStatus.player_state : "";
      if (ps === "PLAYING" || ps === "BUFFERING") {
        xhrJSON("POST", "/api/cast/pause", {}, function (err, st) { if (!err && st) applyCastStatus(st); });
      } else if (ps === "PAUSED") {
        xhrJSON("POST", "/api/cast/resume", {}, function (err, st) { if (!err && st) applyCastStatus(st); });
      } else if (state.currentIndex >= 0 && state.currentIndex < state.items.length) {
        castPlayItem(state.items[state.currentIndex], Math.floor(video.currentTime || 0));
      } else if (state.items.length) {
        prepareVideo(0, true);
      }
      return;
    }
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
    var svBtn = el("btn-save-video");
    if (svBtn) svBtn.disabled = !hasItems;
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
      var ftype = (opt && opt.getAttribute("data-type")) ? opt.getAttribute("data-type") : "channel";
      el("playlist-input").value = name;
      if (ftype === "remote" || looksLikeRemoteFeed(q)) {
        loadRemoteFeed(q, false, true, name);
      } else {
        loadChannel(q, false, true, name);
      }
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
      if (state.playlist && state.playlist.kind === "remote" && state.playlist.url) {
        loadRemoteFeed(state.playlist.url, true, true, el("playlist-input").value || state.playlist.title);
        return;
      }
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

    el("btn-save-video").onclick = openSaveVideoModal;
    el("btn-cast").onclick = function () {
      if (!state.castMode) {
        setCastMode(true);
      } else {
        openCastModal();
      }
    };
    el("cast-modal-close").onclick = closeCastModal;
    el("cast-modal-overlay").onclick = function (ev) {
      if (ev.target === el("cast-modal-overlay")) closeCastModal();
    };
    el("cast-prev").onclick = playPrev;
    el("cast-next").onclick = function () { playNext(true); };
    el("cast-device-select").onchange = function () {
      state.castDeviceUuid = el("cast-device-select").value;
      storageSet("ytlite_cast_device", state.castDeviceUuid);
      if (state.castMode && state.castDeviceUuid) {
        castAttach(state.castDeviceUuid);
      }
    };
    el("cast-refresh-btn").onclick = function () {
      castRefreshDevices(true);
    };
    el("cast-src-pi").onclick = function () {
      state.castSource = "pi";
      storageSet("ytlite_cast_source", "pi");
      updateCastSourceUI();
      if (state.castMode && state.currentIndex >= 0 && state.currentIndex < state.items.length) {
        var curPos = (state.castStatus && state.castStatus.active) ? Math.floor(state.castStatus.current_time || 0) : Math.floor(video.currentTime || 0);
        castPlayItem(state.items[state.currentIndex], curPos, "pi");
      }
    };
    el("cast-src-yt").onclick = function () {
      state.castSource = "youtube";
      storageSet("ytlite_cast_source", "youtube");
      updateCastSourceUI();
      if (state.castMode && state.currentIndex >= 0 && state.currentIndex < state.items.length) {
        var curPos = (state.castStatus && state.castStatus.active) ? Math.floor(state.castStatus.current_time || 0) : Math.floor(video.currentTime || 0);
        castPlayItem(state.items[state.currentIndex], curPos, "youtube");
      }
    };
    el("cast-stop-btn").onclick = function () {
      xhrJSON("POST", "/api/cast/stop", { disconnect: true }, function (err, st) {
        if (!err && st) applyCastStatus(st);
        setCastMode(false);
        showToast("Stopped casting");
      });
    };
    el("cast-playpause").onclick = togglePlayPause;
    el("cast-back15").onclick = function () {
      xhrJSON("POST", "/api/cast/seek", { delta: -15 }, function (err, st) { if (!err && st) applyCastStatus(st); });
    };
    el("cast-fwd15").onclick = function () {
      xhrJSON("POST", "/api/cast/seek", { delta: 15 }, function (err, st) { if (!err && st) applyCastStatus(st); });
    };
    el("cast-seek").onchange = function () {
      var val = parseFloat(el("cast-seek").value) || 0;
      xhrJSON("POST", "/api/cast/seek", { time: val }, function (err, st) { if (!err && st) applyCastStatus(st); });
    };
    el("cast-mute-btn").onclick = function () {
      var isMuted = state.castStatus ? !!state.castStatus.volume_muted : false;
      xhrJSON("POST", "/api/cast/volume", { muted: !isMuted }, function (err, st) { if (!err && st) applyCastStatus(st); });
    };
    el("cast-volume").onchange = function () {
      var vol = parseInt(el("cast-volume").value, 10) || 0;
      xhrJSON("POST", "/api/cast/volume", { level: vol }, function (err, st) { if (!err && st) applyCastStatus(st); });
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
    el("now-fav-channel").onclick = function () {
      if (state.currentIndex < 0 || state.currentIndex >= state.items.length) return;
      var cur = state.items[state.currentIndex];
      var chName = trim(cur.channel || cur.channel_id || "");
      var chQuery = trim(cur.channel_id || cur.channel || "");
      if (!chName || !chQuery) {
        showToast("Channel info unavailable for this video", true);
        return;
      }
      var existing = findFavChannelEntry(cur);
      if (existing) {
        xhrJSON("DELETE", "/api/fav-channels/" + encodeURIComponent(existing.id), null, function (err) {
          if (err) { showToast("Remove failed: " + err, true); return; }
          showToast('Removed "' + existing.name + '" from Fav Channels');
          loadFavChannels();
        });
        return;
      }
      xhrJSON("POST", "/api/fav-channels", {
        id: chQuery,
        name: chName,
        query: chQuery
      }, function (err) {
        if (err) { showToast("Failed to save channel: " + err, true); return; }
        showToast('Added "' + chName + '" to Fav Channels');
        loadFavChannels();
      });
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
    video.addEventListener("loadedmetadata", function () {
      applyPlaybackRate();
      applyPendingSeek();
    });
    video.addEventListener("canplay", function () {
      applyPlaybackRate();
      applyPendingSeek();
    });
    video.addEventListener("timeupdate", function () {
      var now = new Date().getTime();
      if (now - state.lastResumeSaveMs >= 3000) {
        state.lastResumeSaveMs = now;
        saveResumeState();
      }
    });
    video.addEventListener("seeked", function () {
      saveResumeState();
    });
    video.addEventListener("play", function () {
      applyPlaybackRate();
      if (state.currentIndex >= 0 && state.currentIndex < state.items.length) {
        var playingItem = state.items[state.currentIndex];
        if (state.lastHistoryId !== playingItem.id) {
          state.lastHistoryId = playingItem.id;
          recordWatchHistory(playingItem, undefined, true);
        }
      }
      saveResumeState();
      updateControlStates();
    });
    video.addEventListener("pause", function () {
      saveResumeState();
      updateControlStates();
    });
    window.addEventListener("pagehide", function () {
      saveResumeState();
    });
    window.addEventListener("beforeunload", function () {
      saveResumeState();
    });
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) saveResumeState();
    });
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
        saveResumeState(0);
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
