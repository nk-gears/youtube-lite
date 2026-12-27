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
    updateControlStates();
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
        el("playlist-input").value = urlChannel;
        state.queueTab = "channel";
        loadChannel(urlChannel, false, true);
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

  function loadChannel(rawQuery, forceRefresh, setAsActive) {
    var qStr = trim(rawQuery);
    if (!qStr) {
      showToast("Enter a channel name, @handle, or URL", true);
      return;
    }
    state.queueTab = "channel";
    state.channelQuery = qStr;
    el("queue-title").textContent = "Channel";
    el("queue-subtitle").textContent = "Searching channel...";
    el("queue-list").innerHTML = '<div class="empty-list">Loading videos for "' + esc(qStr) + '"...</div>';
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
        el("playlist-input").value = data.url || qStr;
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
    video.pause();
    video.setAttribute("src", streamUrl);
    video.setAttribute("poster", item.thumbnail);
    try { video.load(); } catch (e) {}

    if (startPlaying) {
      clientLog("play id=" + item.id + " idx=" + idx + " mode=" + state.streamMode);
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
    if (state.shuffle && state.items.length > 1) {
      var next = state.currentIndex;
      while (next === state.currentIndex) {
        next = Math.floor(Math.random() * state.items.length);
      }
      return next;
    }
    var n = state.currentIndex + 1;
    if (n < state.items.length) return n;
    if (state.repeat === "all") return 0;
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
      el("now-pos").textContent = "";
      el("yt-link").className = "ctrl-btn link-btn hidden";
      el("video-empty").className = "";
      return;
    }
    var item = state.items[state.currentIndex];
    el("now-title").textContent = item.title;
    var chName = item.channel || "";
    var chQuery = item.channel_id || chName;
    el("now-channel").textContent = chName ? (chName + " ↗") : "";
    el("now-channel").href = chQuery ? ("/?channel=" + encodeURIComponent(chQuery)) : "#";
    el("now-pos").textContent = "Video " + (state.currentIndex + 1) + " of " + state.items.length;
    el("yt-link").href = item.youtube_url || "#";
    el("yt-link").className = "ctrl-btn link-btn";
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
  }

  function renderQueueTabsOnly() {
    el("tab-upcoming").className = "tab-btn" + (state.queueTab === "upcoming" ? " active" : "");
    el("tab-all").className = "tab-btn" + (state.queueTab === "all" ? " active" : "");
    el("tab-channel").className = "tab-btn" + (state.queueTab === "channel" ? " active" : "");
  }

  function renderQueue() {
    var listEl = el("queue-list");
    listEl.innerHTML = "";
    renderQueueTabsOnly();

    if (state.queueTab === "channel") {
      if (!state.channelItems.length) {
        el("queue-title").textContent = state.channelData ? state.channelData.title : "Channel";
        el("queue-subtitle").textContent = state.channelData ? "0 videos found" : "Enter a channel name above";
        listEl.innerHTML = '<div class="empty-list">Enter a channel name, @handle, or URL above and tap Load.</div>';
        return;
      }
      var chTitle = state.channelData ? state.channelData.title : "Channel";
      el("queue-title").textContent = chTitle + " (" + state.channelItems.length + ")";
      el("queue-subtitle").textContent = "All channel videos";
      var currId = (state.currentIndex >= 0 && state.currentIndex < state.items.length) ? state.items[state.currentIndex].id : "";
      for (var c = 0; c < state.channelItems.length; c++) {
        (function (item, idx) {
          var isCurr = currId && item.id === currId;
          var row = document.createElement("div");
          row.className = "queue-item" + (isCurr ? " playing" : "");
          var dur = formatDuration(item.duration);
          row.innerHTML =
            '<div class="queue-thumb-wrap">' +
              '<img src="' + esc(item.thumbnail) + '" alt="">' +
              (dur ? ('<span class="queue-dur">' + esc(dur) + '</span>') : '') +
            '</div>' +
            '<div class="queue-item-title">' + esc((idx + 1) + ". " + item.title) + '</div>' +
            '<div class="queue-item-sub">' + esc(item.channel || "") + '</div>';
          row.onclick = function () {
            if (state.playlist !== state.channelData) {
              state.playlist = state.channelData;
              state.items = state.channelItems;
            }
            prepareVideo(idx, true);
          };
          listEl.appendChild(row);
        })(state.channelItems[c], c);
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
    var startIdx = 0;
    if (state.queueTab === "upcoming" && state.currentIndex >= 0) {
      // Show current video first? No: show strictly upcoming items (currentIndex + 1 ... end)
      startIdx = state.currentIndex + 1;
      el("queue-title").textContent = "Up Next (" + Math.max(0, state.items.length - startIdx) + ")";
    } else {
      el("queue-title").textContent = plTitle + " (" + state.items.length + ")";
    }
    el("queue-subtitle").textContent = plTitle;

    if (state.queueTab === "upcoming" && startIdx >= state.items.length) {
      var doneBox = document.createElement("div");
      doneBox.className = "empty-list";
      doneBox.textContent = state.repeat === "all"
        ? "Last video playing — Repeat All will loop back to #1."
        : "Last video in this playlist. Switch to All to pick earlier videos.";
      listEl.appendChild(doneBox);
      return;
    }

    for (var i = startIdx; i < state.items.length; i++) {
      (function (item, idx) {
        var isCurr = idx === state.currentIndex;
        var row = document.createElement("div");
        row.className = "queue-item" + (isCurr ? " playing" : "");
        var dur = formatDuration(item.duration);
        row.innerHTML =
          '<div class="queue-thumb-wrap">' +
            '<img src="' + esc(item.thumbnail) + '" alt="">' +
            (dur ? ('<span class="queue-dur">' + esc(dur) + '</span>') : '') +
          '</div>' +
          '<div class="queue-item-title">' + esc((idx + 1) + ". " + item.title) + '</div>' +
          '<div class="queue-item-sub">' + esc(item.channel || "") + '</div>';

        // Synchronous inside click handler for iOS 9/10 Safari autoplay policy
        row.onclick = function () {
          prepareVideo(idx, true);
        };
        listEl.appendChild(row);
      })(state.items[i], i);
    }
  }

  // --- Wire Events ---
  function bindEvents() {
    el("load-btn").onclick = function () {
      loadInput(el("playlist-input").value, false);
    };
    el("playlist-input").onkeydown = function (ev) {
      var code = ev.keyCode || ev.which;
      if (code === 13) {
        loadInput(el("playlist-input").value, false);
      }
    };
    el("save-btn").onclick = saveCurrentPlaylist;
    el("saved-btn").onclick = openSavedModal;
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

    // HTML5 Video events
    video.addEventListener("play", updateControlStates);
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
