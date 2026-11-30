/* Petcore's control surface, local or remote.
 *
 * Local: petcore and its player are compiled to wasm (web/build.sh) and run
 * inside an AudioWorklet, so the song never leaves this machine and nothing is
 * installed. The page reads the chosen folder, writes the song into the
 * module's filesystem and works the player through worklet.js.
 *
 * Remote: the same surface speaks pet_remote over WebMIDI, so it can drive a
 * petcore-pico, a drumlogue unit or a petcore-daemon virtual port. remote.js
 * owns the wire; this file owns the state and the view either way.
 *
 * The state is asked for at a fixed rate because the render call, not the
 * page, is what moves the transport. The cells of the window are asked for
 * when the pattern or the window changes. The Debug view logs both, so a
 * page that stays quiet can say which end is.
 *
 * An Akai Fire plugged into the computer is driven from here over WebMIDI in
 * local mode; a remote device draws its own panel. The cursor, the window,
 * the dialogs and the theme come from the shared console page
 * (console/tracker_page.js).
 */
(() => {
  "use strict";

  /* "local" runs the module in this tab; "remote" drives a device. */
  let source = "local";
  let link = null;        /* PetRemote, created once remote.js has loaded */

  const TRACKS = 16;
  const ROWS = 16;          /* one page of the grid */
  const PAGE_TRACKS = 4;    /* one page of the pattern view */

  /* The layout pweb_state fills; web/petcore_web.c is the other half. */
  const S = {
    LOADED: 0, PLAYING: 1, SONG_MODE: 2, ORDER: 3, PATTERN: 4, ROW: 5,
    ROWS: 6, BPM10: 7, PLAYHEAD: 8, ORDERS: 9, MUTE: 10, SOLO: 11,
  };

  const $ = (id) => document.getElementById(id);

  const state = {
    loaded: false,
    playing: false,
    songMode: true,
    order: 0,
    pattern: -1,
    row: 0,
    rows: 0,
    bpm: 0,
    mute: 0,
    solo: 0,
    orders: 0,
    playhead: -1,
  };

  const view = {
    context: null,
    node: null,
    ready: false,
    rate: 0,
    loads: 0,
    folder: "",
    files: [],            /* {path, file}, path relative to the folder */
    songs: [],            /* {name, root} */
    songName: "",
    trackNames: [],
    rowStart: 0,
    cursorRow: 0,         /* the active row while stopped */
    cursorTrack: 0,       /* the highlighted column, -1 for the row number */
    cursorSet: false,
    trackPage: 0,         /* the four tracks on display */
    asked: -1,
    askedRow: -1,

    /* Remote mode. The song list and the name are kept apart from the local
     * folder, so switching source does not forget the other workspace. */
    remoteSongs: [],      /* {name, slot} by slot */
    remoteTotal: 0,
    remoteSlot: -1,
    remoteSlotFromSong: false,
    remotePage: -1,
    remoteSongName: "",
    remoteWorkspace: "",
    remoteName: "",
    remoteAsked: -1,
    remoteAskedRow: -1,
    remoteQueue: [],
    remoteBusy: false,
    remoteTimer: 0,
    pendingSlot: -1,
    pendingAnswered: false,
    pendingTimer: 0,
  };

  const cells = [];       /* cells[track][line] */

  for (let t = 0; t < TRACKS; t++) {
    const line = [];
    for (let r = 0; r < ROWS; r++)
      line.push({ note: 0, instrument: 0, effect: 0, param: 0, volume: 0x7f });
    cells.push(line);
  }

  /* -- the log ------------------------------------------------------------- */

  const MAX_LINES = 300;

  function eventLine(kind, text) {
    const host = $("events");
    if (host === null) return;
    const line = document.createElement("div");
    line.className = kind;
    line.textContent = text;
    host.append(line);
    while (host.childElementCount > MAX_LINES) host.removeChild(host.firstChild);
    host.scrollTop = host.scrollHeight;
    $("wire-count").textContent = host.childElementCount + " lines";
  }

  function live() {
    return source === "local"
        ? view.ready
        : (link !== null && link.connected());
  }

  function activeSongName() {
    if (source === "local") return view.songName;
    /* petcore-pico's HELLO extension names the workspace actually playing,
     * including the embedded fallback. a SONG load clears it and the slot
     * name takes over. */
    return view.remoteWorkspace || view.remoteSongName;
  }

  function updateDebug() {
    if ($("debugEngine") === null) return;
    $("debugEngine").textContent = source === "local"
        ? (view.ready ? "engine ready" : "not ready")
        : (link !== null && link.connected()
            ? "remote: " + link.outputName() : "remote: not connected");
    $("debugRate").textContent =
        source === "local" && view.rate > 0 ? String(view.rate) : "-";
    $("debugLoads").textContent = String(view.loads);
    $("debugSong").textContent = activeSongName() || "-";
    $("debugDot").classList.toggle("connected", live());
    $("debugPlaying").textContent = state.playing ? "playing" : "stopped";
    $("debugOrder").textContent = String(state.order);
    $("debugPattern").textContent = String(state.pattern);
    $("debugRow").textContent =
        state.playhead >= 0 ? String(state.playhead) : "-";
    $("debugBpm").textContent = state.bpm > 0 ? state.bpm.toFixed(1) : "-";
  }

  /* -- the engine ---------------------------------------------------------- */

  let wasmPromise = null;
  let readyResolve = null;

  /* The module is rebuilt with the page, so a reload must not run the copy
   * the browser kept. */
  function fetchWasm() {
    if (wasmPromise === null) {
      wasmPromise = Promise.all([
        fetch("petcore.js", { cache: "no-store" }).then((r) => {
          if (!r.ok) throw new Error("petcore.js: " + r.status);
          return r.text();
        }),
        fetch("petcore.wasm", { cache: "no-store" }).then((r) => {
          if (!r.ok) throw new Error("petcore.wasm: " + r.status);
          return r.arrayBuffer();
        }),
      ]);
    }
    return wasmPromise;
  }

  function waitReady() {
    if (view.ready) return Promise.resolve();
    return new Promise((resolve) => { readyResolve = resolve; });
  }

  async function ensureEngine() {
    if (view.context === null) {
      if (!("AudioContext" in window) || !("audioWorklet" in AudioContext.prototype)) {
        eventLine("sys", "this browser has no AudioWorklet");
        throw new Error("no AudioWorklet");
      }
      view.context = new AudioContext({ sampleRate: 48000 });
      /* The worklet changes with it, so it is fetched, not taken from cache. */
      await view.context.audioWorklet.addModule("worklet.js?v=" + Date.now());
      view.node = new AudioWorkletNode(view.context, "petcore-processor", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      view.node.port.onmessage = onEngine;
      view.node.connect(view.context.destination);
      eventLine("sys", "engine starting");
    }
    if (view.context.state !== "running") await view.context.resume();
    return waitReady();
  }

  async function onEngine(event) {
    const m = event.data;
    const localOnly = new Set([
      "loaded", "state", "cells", "edited", "names", "audition",
      "fire", "fireOut", "midiOut",
    ]);

    /* The module keeps running when the page is on a remote device; its
     * answers must not paint over the device's state. */
    if (source !== "local" && localOnly.has(m.type)) return;

    switch (m.type) {
      case "needWasm":
        try {
          const [jsCode, wasmBytes] = await fetchWasm();
          view.node.port.postMessage({ type: "wasmData", jsCode, wasmBytes });
        } catch (err) {
          eventLine("sys", "module fetch failed: " + err.message);
        }
        break;
      case "ready":
        view.ready = true;
        view.rate = m.sampleRate;
        setLive(true);
        eventLine("in", "engine ready at " + m.sampleRate + " Hz");
        if (readyResolve !== null) {
          const resolve = readyResolve;
          readyResolve = null;
          resolve();
        }
        break;
      case "loaded":
        view.loads += 1;
        if (!m.ok) {
          eventLine("sys", "load failed: " + (m.message || m.code));
          break;
        }
        eventLine("in", "song loaded");
        page.openLoad(false);
        query({ what: "names" });
        query({ what: "state" });
        break;
      case "state":
        applyState(m.state);
        break;
      case "cells":
        applyCells(m);
        break;
      case "edited":
        if (!m.ok) eventLine("sys", "edit refused at T" + (m.track + 1) +
                            ":" + m.row);
        break;
      case "names":
        view.songName = m.names.song || view.songName;
        view.trackNames = m.names.tracks;
        page.paintKeys();
        renderState();
        break;
      case "fire":
        if (m.open) eventLine("in", "panel ready");
        break;
      case "fireOut":
        petFire.send(m.messages);
        break;
      case "midiOut":
        sendMidi(m.events);
        break;
      case "audition":
        if (m.ok)
          eventLine("out", "preview " +
                    (m.track !== undefined ? "T" + (m.track + 1) : "row") +
                    ":" + m.row);
        else
          eventLine("sys", "preview " +
                    (m.track !== undefined ? "T" + (m.track + 1) : "row") +
                    ":" + m.row + ": no sound");
        break;
      case "error":
        eventLine("sys", "engine error in " + m.where + ": " + m.error);
        break;
      default:
        break;
    }
  }

  function query(message) {
    if (view.node === null || !view.ready) return;
    view.node.port.postMessage({ type: "query", ...message });
  }

  function command(name, extra = {}) {
    if (source !== "local") return;
    if (view.node === null || !view.ready) {
      eventLine("sys", name + " not sent: engine not ready");
      return;
    }
    view.node.port.postMessage({ type: "cmd", name, ...extra });
    eventLine("out", describe(name, extra));
  }

  function describe(name, extra) {
    if (name === "seek") return "seek " + extra.order + ":" + extra.row;
    if (name === "audition")
      return "audition T" + (extra.track + 1) + ":" + extra.row;
    if (name === "auditionRow")
      return "audition row " + extra.row;
    if (name === "edit")
      return "edit T" + (extra.track + 1) + ":" + extra.row +
          " note " + extra.note + " inst " + extra.instrument;
    if (name === "mute" || name === "solo")
      return name + " T" + (extra.track + 1) + (extra.on ? " on" : " off");
    return name;
  }

  function setLive() {
    const on = live();
    let text;

    if (source === "local")
      text = view.ready ? "engine ready" : "not ready";
    else
      text = link !== null && link.connected()
          ? (link.outputName() || "connected") : "not connected";
    $("indicator").classList.toggle("connected", on);
    $("indicatorText").textContent = text;
    updateDebug();
  }

  /* -- the workspace ------------------------------------------------------- */

  async function collectDir(handle, prefix, out) {
    for await (const [name, entry] of handle.entries()) {
      const path = prefix === "" ? name : prefix + "/" + name;
      if (entry.kind === "directory") await collectDir(entry, path, out);
      else out.push({ path, file: await entry.getFile() });
    }
  }

  async function pickFolder() {
    try {
      if (typeof window.showDirectoryPicker === "function") {
        const handle = await window.showDirectoryPicker();
        const files = [];
        await collectDir(handle, "", files);
        offerFolder(handle.name, files);
      } else {
        $("picker").click();
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      eventLine("sys", "folder: " + err);
    }
  }

  function offerFolder(name, files) {
    view.folder = name;
    view.files = files;
    findSongs();
    refreshSongSelect();
    $("folder").textContent = name || "none";
    eventLine("sys", "folder " + name + ": " + files.length + " files, " +
                    view.songs.length + " song" +
                    (view.songs.length === 1 ? "" : "s"));
  }

  /* A song is a folder with a patterns directory in it. The folder picked
   * may be a song itself, or the workspace that holds them. The root is
   * stored without its trailing slash; "" is the picked folder itself. */
  function findSongs() {
    const roots = new Set();
    for (const f of view.files) {
      const m = f.path.match(/^(.*)patterns\/pattern_[^/]*\.mtp$/);
      if (m) roots.add(m[1].replace(/\/$/, ""));
    }
    view.songs = Array.from(roots).sort().map((root) => ({
      root,
      name: root === "" ? view.folder : root,
    }));
  }

  function songFiles(root) {
    if (root === "") return view.files;
    const prefix = root + "/";
    return view.files.filter((f) => f.path.startsWith(prefix));
  }

  function relativePath(path, root) {
    if (root === "") return path;
    return path.slice(root.length + 1);
  }

  function refreshSongSelect() {
    const select = $("songs");
    const was = select.value;
    const local = source === "local";
    const songs = local ? view.songs : view.remoteSongs;
    const total = local ? view.songs.length : view.remoteTotal;

    select.textContent = "";
    if (total === 0) {
      const none = document.createElement("option");
      none.value = "";
      none.textContent = local
          ? (view.folder === ""
              ? "Open a folder to list the songs" : "(no songs in this folder)")
          : "(no songs on the device)";
      select.append(none);
      $("songCount").textContent = "0";
      return;
    }
    for (let i = 0; i < total; i++) {
      const option = document.createElement("option");
      option.value = String(i);
      option.textContent = songs[i] ? songs[i].name : "song " + (i + 1);
      select.append(option);
    }
    if (was !== "" && Number(was) < total) {
      select.value = was;
    } else if (!local && view.remoteSlot >= 0 && view.remoteSlot < total) {
      select.value = String(view.remoteSlot);
    }
    $("songCount").textContent = String(total);
  }

  async function loadSong() {
    if (source === "remote") {
      loadRemoteSong();
      return;
    }

    const raw = $("songs").value;
    if (raw === "") return;
    const song = view.songs[Number(raw)];
    if (!song) return;

    $("load").disabled = true;
    try {
      await ensureEngine();
      const files = songFiles(song.root);
      if (files.length === 0) {
        eventLine("sys", "no files under " + song.name);
        return;
      }
      eventLine("sys", "reading " + files.length + " files from " + song.name);
      const payload = [];
      const transfer = [];
      for (const f of files) {
        const data = new Uint8Array(await f.file.arrayBuffer());
        payload.push({ path: relativePath(f.path, song.root), data });
        transfer.push(data.buffer);
      }
      view.songName = song.name;
      view.node.port.postMessage({ type: "load", files: payload }, transfer);
    } catch (err) {
      eventLine("sys", "load: " + err.message);
    } finally {
      $("load").disabled = false;
    }
  }

  /* -- the model ----------------------------------------------------------- */

  function applyState(s) {
    if (!s) return;
    const wasPlaying = state.playing;
    state.loaded = s[S.LOADED] !== 0;
    state.playing = s[S.PLAYING] !== 0;
    state.songMode = s[S.SONG_MODE] !== 0;
    state.order = s[S.ORDER];
    state.pattern = s[S.PATTERN];
    state.row = s[S.ROW];
    state.rows = s[S.ROWS];
    state.bpm = s[S.BPM10] / 10;
    state.playhead = s[S.PLAYHEAD];
    state.orders = s[S.ORDERS];
    state.mute = s[S.MUTE];
    state.solo = s[S.SOLO];
    if (state.loaded && (!view.cursorSet || (wasPlaying && !state.playing))) {
      view.cursorRow = state.row;
      view.cursorSet = true;
    }
    renderState();
    if (state.loaded &&
        (view.asked !== state.pattern || view.askedRow !== view.rowStart))
      requestCells();
  }

  function requestCells() {
    if (source === "local") requestLocalCells();
    else requestRemoteCells();
  }

  function requestLocalCells() {
    if (!view.ready || !state.loaded || state.pattern < 0) return;
    query({ what: "cells", pattern: state.pattern, first: view.rowStart,
            rows: ROWS });
    view.asked = state.pattern;
    view.askedRow = view.rowStart;
  }

  /* The device answers one track at a time. The window is read track by
   * track, one request on the wire at a time, and the answers fill the same
   * cells[track][line] window the local module fills. */
  function requestRemoteCells() {
    if (source !== "remote" || link === null || !link.connected() ||
        !state.loaded || state.pattern < 0) return;
    if (view.remoteAsked === state.pattern &&
        view.remoteAskedRow === view.rowStart) return;

    view.remoteAsked = state.pattern;
    view.remoteAskedRow = view.rowStart;
    view.remoteQueue = [];
    for (let t = 0; t < TRACKS; t++) view.remoteQueue.push(t);
    view.remoteBusy = false;

    for (const line of cells) {
      for (const cell of line) {
        cell.note = 0;
        cell.instrument = 0;
        cell.effect = 0;
        cell.param = 0;
        cell.volume = 0x7f;
      }
    }
    page.paintGrid();
    pumpRemoteCells();
  }

  function pumpRemoteCells() {
    if (view.remoteBusy || view.remoteQueue.length === 0) return;
    if (link === null || !link.connected()) return;

    const track = view.remoteQueue.shift();
    const first = Math.max(0, view.rowStart);

    view.remoteBusy = true;
    clearTimeout(view.remoteTimer);
    view.remoteTimer = setTimeout(() => {
      /* A lost answer must not leave the other tracks unread; the next one
       * is asked for, and the missing line stays empty until the next sync. */
      view.remoteBusy = false;
      pumpRemoteCells();
    }, 1500);
    link.send(PetRemote.REQ.CELLS,
              [track, first & 0x7f, (first >> 7) & 0x7f]);
  }

  function applyCells(m) {
    if (m.pattern !== state.pattern || m.first !== view.rowStart) return;
    const rows = Math.min(m.rows, ROWS);
    const stride = rows * 5;
    if (m.cells.length !== TRACKS * stride) return;

    for (let t = 0; t < TRACKS; t++) {
      for (let r = 0; r < rows; r++) {
        const base = t * stride + r * 5;
        const c = cells[t][r];
        c.note = m.cells[base];
        c.instrument = m.cells[base + 1];
        c.effect = m.cells[base + 2];
        c.param = m.cells[base + 3];
        c.volume = m.cells[base + 4];
      }
      for (let r = rows; r < ROWS; r++) {
        const c = cells[t][r];
        c.note = 0; c.instrument = 0; c.effect = 0; c.param = 0;
        c.volume = 0x7f;
      }
    }
    page.paintGrid();
  }

  /* -- the remote device --------------------------------------------------- */

  const NO_PLAYHEAD = 0x3fff;

  function pair(d, i) {
    return d[i] | (d[i + 1] << 7);
  }

  function remoteSongName(slot) {
    const song = view.remoteSongs[slot];
    return song ? song.name : (slot >= 0 ? "slot " + slot : "");
  }

  function remoteSend(cmd, payload = []) {
    if (link === null || !link.connected()) {
      eventLine("sys", "remote: no device connected");
      return false;
    }
    return link.send(cmd, payload);
  }

  function applyRemoteState(d) {
    const wasPlaying = state.playing;
    const slot = d[25];
    const playhead = pair(d, 26);
    const pageNo = d[18];

    if (d.length < 28) return;

    state.loaded = d[4] !== 0;
    state.playing = d[5] !== 0;
    state.songMode = d[6] !== 0;
    state.order = d[7];
    state.pattern = pair(d, 8);
    state.row = pair(d, 12);
    state.rows = pair(d, 14);
    state.bpm = pair(d, 16) / 10;
    state.mute = d[19] | (d[20] << 7) | (d[21] << 14);
    state.solo = d[22] | (d[23] << 7) | (d[24] << 14);
    state.playhead = playhead === NO_PLAYHEAD ? -1 : playhead;
    let repage = false;
    if (pageNo >= 0 && pageNo < TRACKS / PAGE_TRACKS &&
        pageNo !== view.remotePage) {
      view.remotePage = pageNo;
      view.trackPage = pageNo;
      repage = true;
    }

    /* petcore-pico used to report slot 0 as a placeholder in STATE even when
     * its SONG answer named another slot. Keep the answered slot until the
     * device itself reports a real one. */
    let slotForUi = slot;
    if (view.remoteSlotFromSong && slot === 0 && view.remoteSlot !== 0) {
      slotForUi = view.remoteSlot;
    } else {
      view.remoteSlotFromSong = false;
    }
    if (slotForUi !== view.remoteSlot) {
      view.remoteSlot = slotForUi;
      view.remoteSongName = remoteSongName(slotForUi);
      refreshSongSelect();
      if (view.remoteTotal > 0 && slotForUi >= 0 &&
          slotForUi < view.remoteTotal)
        $("songs").value = String(slotForUi);
    }

    if (state.loaded && (!view.cursorSet || (wasPlaying && !state.playing))) {
      view.cursorRow = state.row;
      view.cursorSet = true;
    }

    setLive();
    renderState();
    if (repage) page.paintGrid();

    if (view.pendingSlot >= 0 && state.loaded &&
        state.order === 0 && state.row === 0 &&
        (view.pendingAnswered || slot === view.pendingSlot))
      finishRemoteLoad();
  }

  function applyRemoteCells(d) {
    const track = d[4];
    const first = pair(d, 5);
    const count = d[7];
    const wanted = Math.max(0, view.rowStart);

    if (d.length < 8) return;

    clearTimeout(view.remoteTimer);
    view.remoteBusy = false;

    if (track < TRACKS && first === wanted) {
      for (let i = 0; i < count && i < ROWS; i++) {
        const row = first + i;
        const at = row - view.rowStart;
        if (at < 0 || at >= ROWS) continue;
        const c = cells[track][at];
        const base = 8 + i * 6;
        if (base + 5 >= d.length) break;
        c.note = d[base];
        c.instrument = d[base + 1];
        c.effect = d[base + 2];
        c.param = pair(d, base + 3);
        c.volume = d[base + 5];
      }
      page.paintGrid();
    }
    pumpRemoteCells();
  }

  function applyRemoteSongs(d) {
    if (d.length < 9) return;
    const first = pair(d, 4);
    const total = pair(d, 6);
    let p = 9;

    view.remoteTotal = total;
    if (view.remoteSongs.length < total) view.remoteSongs.length = total;
    for (let i = 0; i < d[8]; i++) {
      const len = d[p++];
      let name = "";
      for (let c = 0; c < len; c++) name += String.fromCharCode(d[p++]);
      view.remoteSongs[first + i] = { name, slot: first + i };
    }
    if (view.remoteSlot >= 0)
      view.remoteSongName = remoteSongName(view.remoteSlot);
    refreshSongSelect();
    renderState();
    if (d[8] > 0 && first + d[8] < total) {
      const next = first + d[8];
      remoteSend(PetRemote.REQ.SONGS,
                 [next & 0x7f, (next >> 7) & 0x7f]);
    }
  }

  function finishRemoteLoad() {
    if (view.pendingSlot < 0) return;
    clearTimeout(view.pendingTimer);
    view.pendingSlot = -1;
    view.pendingAnswered = false;
    view.loads += 1;
    $("load").disabled = false;
    page.openLoad(false);
    eventLine("in", "song loaded");
    renderState();
  }

  function loadRemoteSong() {
    const raw = $("songs").value;
    if (raw === "") return;
    if (link === null || !link.connected()) {
      eventLine("sys", "remote: connect a device first");
      return;
    }
    const slot = Number(raw);
    if (!Number.isInteger(slot) || slot < 0) return;

    view.pendingSlot = slot;
    view.pendingAnswered = false;
    $("load").disabled = true;
    remoteSend(PetRemote.REQ.SONG, [slot & 0x7f]);
    eventLine("sys", "loading slot " + slot);
    clearTimeout(view.pendingTimer);
    view.pendingTimer = setTimeout(() => {
      if (view.pendingSlot < 0) return;
      view.pendingSlot = -1;
      view.pendingAnswered = false;
      $("load").disabled = false;
      eventLine("sys", "load timed out: no loaded state from the device");
    }, 15000);
  }

  function onRemoteFrame(cmd, d) {
    if (source !== "remote") return;

    switch (cmd) {
      case 0x41: {                     /* HELLO */
        state.orders = pair(d, 6);
        state.songTotal = pair(d, 8);
        view.remoteWorkspace = "";
        if (d.length > 11) {
          let name = "";
          for (let i = 11; i < d.length - 1; i++)
            name += String.fromCharCode(d[i]);
          view.remoteWorkspace = name;
        }
        setLive();
        renderState();
        break;
      }
      case 0x42:                       /* STATE */
        applyRemoteState(d);
        break;
      case 0x43:                       /* CELLS */
        applyRemoteCells(d);
        break;
      case 0x45: {                     /* LANESET */
        if (d[4] < TRACKS) {
          const bit = 1 << d[4];
          state.mute = d[5] ? (state.mute | bit) : (state.mute & ~bit);
          state.solo = d[6] ? (state.solo | bit) : (state.solo & ~bit);
          page.paintKeys();
        }
        break;
      }
      case 0x47:                       /* SONGS */
        applyRemoteSongs(d);
        break;
      case 0x48: {                     /* SONG */
        const slot = d[4];
        view.remoteSlot = slot;
        view.remoteSlotFromSong = true;
        view.remoteWorkspace = "";
        view.remoteSongName = remoteSongName(slot);
        if (view.pendingSlot === slot) view.pendingAnswered = true;
        refreshSongSelect();
        if (view.remoteTotal > 0 && slot >= 0 && slot < view.remoteTotal)
          $("songs").value = String(slot);
        renderState();
        break;
      }
      case 0x49: {                     /* FIRE */
        if (petFire === null || !petFire.open || d.length < 6) break;
        const body = d.subarray(4, d.length - 1);
        const message = [];
        if (body[0] === 0) {
          message.push(0xf0, ...body.subarray(1), 0xf7);
        } else if (body[0] === 1 && body.length >= 2 &&
                   body.length >= 2 + body[1] * 2) {
          for (let i = 0; i < body[1]; i++)
            message.push(body[2 + i * 2] | (body[3 + i * 2] << 7));
        }
        if (message.length > 0) petFire.send([message]);
        break;
      }
      default:
        break;
    }
  }

  function refreshRemotePorts(ports, selected) {
    const select = $("remotePorts");
    if (select === null) return;
    select.textContent = "";

    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = ports.length === 0
        ? "No MIDI output found" : "Select a MIDI output";
    select.append(placeholder);

    for (const port of ports) {
      const option = document.createElement("option");
      option.value = port.id;
      option.textContent = port.name || port.id;
      select.append(option);
    }
    if (selected !== "" && ports.some((p) => p.id === selected))
      select.value = selected;
  }

  function remoteStatus(on, name) {
    if ($("remoteStatus") !== null)
      $("remoteStatus").textContent = on ? (name || "connected")
                                         : "not connected";
    view.remoteName = on ? (name || "") : "";
    setLive();
  }

  function resetRemoteRequests() {
    view.remoteAsked = -1;
    view.remoteAskedRow = -1;
    view.remoteQueue = [];
    view.remoteBusy = false;
    clearTimeout(view.remoteTimer);
  }

  function clearRemoteSongs() {
    view.remoteSongs = [];
    view.remoteTotal = 0;
    view.remoteSlot = -1;
    view.remoteSlotFromSong = false;
    view.remotePage = -1;
    view.remoteSongName = "";
    view.remoteWorkspace = "";
  }

  async function connectRemote() {
    if (link === null) return;
    try {
      await link.connect();
      if (!link.connected()) {
        eventLine("sys", "no output with a paired MIDI input");
        return;
      }
      resetRemoteRequests();
      clearRemoteSongs();
      refreshSongSelect();
      link.requestAll();
      if (petFire.open) fireAttachRemote();
      eventLine("sys", "remote: " + link.outputName());
    } catch (err) {
      eventLine("sys", "MIDI access refused: " + err);
    }
  }

  /* -- the source ---------------------------------------------------------- */

  function clearView() {
    state.loaded = false;
    state.playing = false;
    state.songMode = true;
    state.order = 0;
    state.pattern = -1;
    state.row = 0;
    state.rows = 0;
    state.bpm = 0;
    state.mute = 0;
    state.solo = 0;
    state.orders = 0;
    state.playhead = -1;
    view.cursorSet = false;
    view.cursorRow = 0;
    view.rowStart = 0;
    view.trackPage = 0;
    view.asked = -1;
    view.askedRow = -1;
    view.remoteSlot = -1;
    view.remoteSlotFromSong = false;
    view.remotePage = -1;
    view.remoteSongName = "";
    view.remoteWorkspace = "";
    clearTimeout(view.pendingTimer);
    view.pendingSlot = -1;
    view.pendingAnswered = false;
    $("load").disabled = false;
    resetRemoteRequests();
    for (const line of cells) {
      for (const cell of line) {
        cell.note = 0;
        cell.instrument = 0;
        cell.effect = 0;
        cell.param = 0;
        cell.volume = 0x7f;
      }
    }
    page.paintGrid();
  }

  function updateSourceUI() {
    const local = source === "local";

    $("source-local").classList.toggle("active", local);
    $("source-remote").classList.toggle("active", !local);
    $("pane-local").hidden = !local;
    $("pane-remote").hidden = local;
    $("pane-local").toggleAttribute("inert", !local);
    $("pane-remote").toggleAttribute("inert", local);
    $("pane-local").setAttribute("aria-hidden", String(!local));
    $("pane-remote").setAttribute("aria-hidden", String(local));
    setLive();
  }

  function setSource(next) {
    if (next === source) return;

    if (source === "local") {
      if (view.ready) command("stop");
      if (petFire.open) fireDetachLocal();
    }
    if (source === "remote" && link !== null) {
      if (link.connected())
        link.send(PetRemote.REQ.TRANSPORT, [0]);
      if (petFire.open) fireDetachRemote();
      link.disconnect();
    }

    source = next;
    if (source === "remote") clearRemoteSongs();
    clearView();
    $("songs").value = "";
    refreshSongSelect();
    updateSourceUI();

    if (petFire.open) {
      if (source === "remote") {
        fireAttachRemote();
      } else {
        (view.ready ? Promise.resolve() : ensureEngine())
            .then(() => { if (source === "local") fireAttachLocal(); })
            .catch((err) => eventLine("sys", "Fire: " + err.message));
      }
    }

    if (source === "local" && view.ready) {
      query({ what: "state" });
      query({ what: "names" });
    } else if (source === "remote" && link !== null && link.connected()) {
      link.requestAll();
    }
    renderState();
  }

  /* -- the page ------------------------------------------------------------ */

  const page = TrackerPage.create({
    mount: "tracker",
    rows: ROWS,
    tracks: TRACKS,
    pageTracks: PAGE_TRACKS,
    state,
    view,
    cursorRow: {
      get: () => view.cursorRow,
      set: (row) => { view.cursorRow = row; },
    },
    trackPage: {
      get: () => view.trackPage,
      set: (number) => {
        view.trackPage = number;
        if (source === "remote")
          remoteSend(PetRemote.REQ.TRACK, [number & 0x7f]);
      },
    },
    cellAt: (track, row) => {
      const line = cells[track];
      const at = row - view.rowStart;

      return line && at >= 0 && at < ROWS && line[at] ? line[at] : null;
    },
    trackName: (track) =>
        view.trackNames[track] || "Track " + (track + 1),
    statusRow: () => state.rows > 0 ? state.row + " / " + state.rows : "-",

    /* The page computes the new cell and this writes it. The cache is changed
     * here so the grid answers the key at once; the engine's re-read of the
     * window replaces it with what the song now holds. A change that leaves a
     * note sounds that note, which is what makes editing audible. */
    edit: (track, row, note, instrument) => {
      if (source !== "local") {
        eventLine("sys", "remote: editing is not sent; the device is read-only");
        return;
      }
      const at = row - view.rowStart;
      const c = at >= 0 && at < ROWS && cells[track] ? cells[track][at] : null;
      if (c) {
        c.note = note;
        c.instrument = instrument;
      }
      command("edit", { pattern: state.pattern, track, row, note, instrument,
                        first: view.rowStart, rows: ROWS });
      if (note >= 1 && note <= 120)
        command("audition", { pattern: state.pattern, track, row });
    },
    noteRange: { low: 1, high: 120 },
    instrumentRange: { low: 1, high: 48 },

    transport: {
      seek: (row) => {
        if (source === "local") {
          command("seek", { order: state.order, row });
          return;
        }
        remoteSend(PetRemote.REQ.TRANSPORT,
                   [5, state.order & 0x7f, row & 0x7f, (row >> 7) & 0x7f]);
      },
      audition: (track, row) => {
        if (source === "local") {
          if (track < 0) {
            command("auditionRow", { pattern: state.pattern,
                                     first: view.trackPage * PAGE_TRACKS, row });
          } else {
            command("audition", { pattern: state.pattern, track, row });
          }
          return;
        }
        if (track < 0) {
          remoteSend(PetRemote.REQ.TRANSPORT,
                     [7, (view.trackPage * PAGE_TRACKS) & 0x7f,
                      row & 0x7f, (row >> 7) & 0x7f]);
        } else {
          remoteSend(PetRemote.REQ.TRANSPORT,
                     [6, track & 0x7f, row & 0x7f, (row >> 7) & 0x7f]);
        }
      },
      start: () => source === "local"
          ? command("play") : remoteSend(PetRemote.REQ.TRANSPORT, [1]),
      stop: () => source === "local"
          ? command("stop") : remoteSend(PetRemote.REQ.TRANSPORT, [0]),
      next: () => source === "local"
          ? command("next") : remoteSend(PetRemote.REQ.TRANSPORT, [2]),
      prev: () => source === "local"
          ? command("prev") : remoteSend(PetRemote.REQ.TRANSPORT, [3]),
      mode: () => source === "local"
          ? command("mode", { on: !state.songMode })
          : remoteSend(PetRemote.REQ.TRANSPORT, [4]),
      mute: (track, on) => source === "local"
          ? command("mute", { track, on })
          : remoteSend(PetRemote.REQ.LANESET,
                       [track & 0x7f, 0, on ? 1 : 0]),
      solo: (track, on) => source === "local"
          ? command("solo", { track, on })
          : remoteSend(PetRemote.REQ.LANESET,
                       [track & 0x7f, 1, on ? 1 : 0]),
    },
    ready: async () => {
      if (source === "local") return ensureEngine();
      if (link === null || !link.connected())
        throw new Error("remote device not connected");
    },
    event: (text) => eventLine("sys", text),
    afterCenter: requestCells,
    theme: { storageKey: "petcore_console_theme" },
    loadFocus: () => {
      if (source === "local") {
        ($("songs").value === "" && view.songs.length === 0
            ? $("open") : $("songs")).focus();
      } else {
        (link === null || !link.connected()
            ? $("remoteConnect") : $("songs")).focus();
      }
    },
  });

  function renderState() {
    $("loaded").textContent = state.loaded
        ? (activeSongName() || "song") : "-";
    page.render();
    updateDebug();

    if (state.loaded &&
        (view.asked !== state.pattern || view.askedRow !== view.rowStart))
      requestCells();
  }

  /* -- the MIDI output ----------------------------------------------------- */

  /* The song's MIDI instruments play through an output the user picks here.
   * The worklet renders ahead of the speakers, so each block's messages are
   * sent after the output latency, where the notes are heard. */
  const midi = {
    access: null,
    output: null,
    outputs: [],
  };

  function midiStatus() {
    const label = $("midiStatus");
    if (label !== null)
      label.textContent = midi.output !== null ? midi.output.name : "none";
  }

  function refreshMidiOuts() {
    const select = $("midiOuts");
    if (select === null) return;
    midi.outputs = midi.access
        ? Array.from(midi.access.outputs.values()) : [];
    select.textContent = "";
    const none = document.createElement("option");
    none.value = "-1";
    none.textContent = "No output";
    select.append(none);
    midi.outputs.forEach((port, i) => {
      const option = document.createElement("option");
      option.value = String(i);
      option.textContent = port.name || "output " + (i + 1);
      select.append(option);
    });
    midi.output = null;
    midiStatus();
  }

  async function connectMidiOut() {
    if (!navigator.requestMIDIAccess) {
      eventLine("sys", "this browser has no WebMIDI");
      return;
    }
    try {
      midi.access = await navigator.requestMIDIAccess();
    } catch (err) {
      eventLine("sys", "MIDI access refused: " + err);
      return;
    }
    refreshMidiOuts();
    eventLine("sys", "MIDI outputs: " + midi.outputs.length);
  }

  function selectMidiOut(value) {
    const index = Number(value);
    midi.output = index >= 0 && index < midi.outputs.length
        ? midi.outputs[index] : null;
    if (midi.output !== null && typeof midi.output.open === "function")
      midi.output.open().catch(() => {});
    midiStatus();
  }

  function midiDelay() {
    const context = view.context;
    if (context === null) return 0;
    return Math.max(0,
        ((context.baseLatency || 0) + (context.outputLatency || 0)) * 1000 - 4);
  }

  function sendMidi(events) {
    const output = midi.output;
    if (output === null || !events || events.length === 0) return;
    const send = () => {
      for (const event of events) {
        try {
          output.send(new Uint8Array(event));
        } catch (err) {
          eventLine("sys", "MIDI out: " + err.message);
          return;
        }
      }
    };
    const delay = midiDelay();
    if (delay > 4) setTimeout(send, delay);
    else send();
  }

  /* -- the Akai Fire ------------------------------------------------------- */

  /* The link is fire.js, shared with petcore-borg's page; the engine here is
   * the module in this tab. The panel shares the player: a pad seeks the
   * engine and its arrows queue orders, so the grid follows. The engine
   * answers with complete messages, length-prefixed, and they are sent as
   * they are. The draw is asked for twenty times a second, because the
   * module only draws when it is called. */
  let fireTimer = null;

  /* The panel is drawn by whichever engine is active: the worklet locally,
   * or the remote device through FIRE frames. A source switch moves the panel
   * without dropping it. */
  function fireAttachLocal() {
    if (petFire === null || !petFire.open || source !== "local" ||
        view.node === null) return;
    view.node.port.postMessage({ type: "fireOpen" });
    if (fireTimer === null)
      fireTimer = setInterval(() => query({ what: "fire" }), 50);
  }

  function fireDetachLocal() {
    if (fireTimer !== null) {
      clearInterval(fireTimer);
      fireTimer = null;
    }
    if (view.node !== null) view.node.port.postMessage({ type: "fireClose" });
  }

  function fireAttachRemote() {
    if (petFire === null || !petFire.open || source !== "remote" ||
        link === null || !link.connected()) return;
    remoteSend(PetRemote.REQ.FIRE, [1]);
  }

  function fireDetachRemote() {
    if (link !== null && link.connected())
      link.send(PetRemote.REQ.FIRE, [0]);
  }

  function fireSendRemote(bytes) {
    if (link === null || !link.connected()) return;
    const payload = [2, bytes.length];
    for (const b of bytes) payload.push(b & 0x7f, (b >> 7) & 1);
    link.send(PetRemote.REQ.FIRE, payload);
  }

  const petFire = PetFire.create({
    panel: true,
    ready: async () => {
      if (source === "local") return ensureEngine();
      if (link === null || !link.connected())
        throw new Error("connect the remote device first");
    },
    onConnect: () => {
      if (source === "local") fireAttachLocal();
      else fireAttachRemote();
    },
    onClose: () => {
      if (source === "local") fireDetachLocal();
      else fireDetachRemote();
    },
    onInput: (bytes) => {
      if (source === "local") {
        if (view.node !== null)
          view.node.port.postMessage({ type: "fireIn", bytes: Array.from(bytes) });
      } else {
        fireSendRemote(bytes);
      }
    },
    status: TrackerPage.fireStatus,
    event: (text) => eventLine("sys", text),
  });

  /* -- the remote link ----------------------------------------------------- */

  if (typeof PetRemote !== "undefined") {
    link = PetRemote.create({
      log: (kind, text) => eventLine(kind, text),
      onFrame: (cmd, d) => onRemoteFrame(cmd, d),
      onPorts: (ports, selected) => refreshRemotePorts(ports, selected),
      onStatus: (on, name) => remoteStatus(on, name),
    });
  } else {
    eventLine("sys", "remote.js not loaded; remote mode is unavailable");
  }

  /* Fire's own pagehide handler releases the panel first (and sends FIRE OFF
   * when it is remote); this then closes the link's ports. */
  window.addEventListener("pagehide", () => {
    if (link !== null) link.disconnect();
  });

  /* -- the controls -------------------------------------------------------- */

  function wire() {
    $("open").addEventListener("click", pickFolder);
    $("picker").addEventListener("change", (e) => {
      const list = Array.from(e.target.files || []);
      if (list.length === 0) return;
      const first = list[0].webkitRelativePath.split("/")[0];
      const files = list.map((f) => ({
        path: f.webkitRelativePath.split("/").slice(1).join("/"),
        file: f,
      }));
      offerFolder(first, files);
    });

    $("load").addEventListener("click", loadSong);
    $("source-local").addEventListener("click", () => setSource("local"));
    $("source-remote").addEventListener("click", () => setSource("remote"));
    $("remoteConnect").addEventListener("click", connectRemote);
    $("remotePorts").addEventListener("change", (e) => {
      if (link === null) return;
      clearRemoteSongs();
      link.select(e.target.value);
      resetRemoteRequests();
      refreshSongSelect();
    });

    $("midiConnect").addEventListener("click", connectMidiOut);
    $("midiOuts").addEventListener("change",
        (e) => selectMidiOut(e.target.value));

    page.bindTheme($("theme"));

    $("debugSync").addEventListener("click", () => {
      if (source === "local") {
        query({ what: "state" });
        query({ what: "names" });
        requestCells();
      } else if (link !== null && link.connected()) {
        resetRemoteRequests();
        link.requestAll();
      }
    });
    $("debugClear").addEventListener("click", () => {
      $("events").textContent = "";
      $("wire-count").textContent = "0 lines";
    });

    /* The connection indicator opens the source dialog, the same switch the
     * navigation's Load item uses. */
    $("indicator").addEventListener("click", () => page.openLoad(true));
    $("indicator").addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      page.openLoad(true);
    });

    /* The local render call moves the transport, so the module's state is
     * read at a rate. A device answers a STATE request; it is asked less
     * often because it also answers after every change made on it. */
    setInterval(() => {
      if (source === "local") query({ what: "state" });
    }, 33);
    setInterval(() => {
      if (source === "remote" && link !== null && link.connected())
        link.send(PetRemote.REQ.STATE);
    }, 500);
  }

  page.wireDialogs();
  wire();
  page.build();
  refreshSongSelect();
  updateSourceUI();
  renderState();
  midiStatus();

  /* The dist is a single offline pack; the source tree is not served. */
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("service-worker.js").catch((err) =>
        eventLine("sys", "service worker: " + err.message));
    });
  }
})();
