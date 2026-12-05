/* FT PLAYER — Firetracker's remote surface.
 *
 * The player runs on FTPico. This page is the small surface petcore/web
 * carries for a device: the tracker console from tracker-console, the same
 * pet_remote wire over WebMIDI, and no local engine. The board's /Modules is
 * the song list; Load stages a module into its flash.
 *
 * The theme is fixed to Regroove: the page is part of the same instrument as
 * the Fire's panel, not a general-purpose Petcore player.
 */
(() => {
  "use strict";

  const TRACKS = 16;
  const ROWS = 16;
  const PAGE_TRACKS = 4;
  const NO_PLAYHEAD = 0x3fff;

  const $ = (id) => document.getElementById(id);

  let link = null;
  let sawAnswer = false;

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
    slot: -1,
  };

  const view = {
    cursorRow: 0,
    cursorTrack: -1,
    cursorSet: false,
    rowStart: 0,
    trackPage: 0,
    asked: -1,
    askedRow: -1,
    remoteQueue: [],
    remoteBusy: false,
    remoteTimer: 0,
    remoteSongs: [],
    remoteTotal: 0,
    remoteSlot: -1,
    remoteSlotFromSong: false,
    remotePage: -1,
    remoteSongName: "",
    remoteWorkspace: "",
    remoteName: "",
    pendingSlot: -1,
    pendingAnswered: false,
    pendingTimer: 0,
    loads: 0,
    seekRow: -1,       /* a local seek waiting for the device's state */
    seekUntil: 0,
  };

  const cells = [];
  for (let t = 0; t < TRACKS; t++) {
    const line = [];
    for (let r = 0; r < ROWS; r++)
      line.push({ note: 0, instrument: 0, effect: 0, param: 0, volume: 0x7f });
    cells.push(line);
  }

  function pair(d, i) {
    return d[i] | (d[i + 1] << 7);
  }

  function bit(value, index) {
    return (value >> index) & 1;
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
    while (host.childElementCount > MAX_LINES)
      host.removeChild(host.firstChild);
    host.scrollTop = host.scrollHeight;
    $("wire-count").textContent = host.childElementCount + " lines";
  }

  function setLive() {
    const live = link !== null && link.connected();
    $("indicator").classList.toggle("connected", live);
    $("indicatorText").textContent = live
        ? (view.remoteName || "connected") : "no device";
    $("debugDot").classList.toggle("connected", live);
    $("debugEngine").textContent = live
        ? "remote: " + link.outputName() : "remote: not connected";
  }

  function activeSongName() {
    /* The slot's file is the name the user picked. The workspace is only the
     * fallback before the module list has arrived (or a late HELLO). */
    return view.remoteSongName || view.remoteWorkspace;
  }

  function updateDebug() {
    $("debugLoads").textContent = String(view.loads);
    $("debugSong").textContent = activeSongName() || "-";
    $("debugPlaying").textContent = state.playing ? "playing" : "stopped";
    $("debugOrder").textContent = String(state.order);
    $("debugPattern").textContent = String(state.pattern);
    $("debugRow").textContent =
        state.playhead >= 0 ? String(state.playhead) : "-";
    $("debugBpm").textContent = state.bpm > 0 ? state.bpm.toFixed(1) : "-";
  }

  /* -- the tracker window -------------------------------------------------- */

  function clearCells() {
    for (const line of cells) {
      for (const cell of line) {
        cell.note = 0;
        cell.instrument = 0;
        cell.effect = 0;
        cell.param = 0;
        cell.volume = 0x7f;
      }
    }
  }

  function remoteSend(cmd, payload = []) {
    if (link === null || !link.connected()) {
      eventLine("sys", "remote: no device connected");
      return false;
    }
    return link.send(cmd, payload);
  }

  function resetRemoteRequests() {
    view.asked = -1;
    view.askedRow = -1;
    view.remoteQueue = [];
    view.remoteBusy = false;
    clearTimeout(view.remoteTimer);
  }

  function requestCells() {
    if (link === null || !link.connected() || !state.loaded) return;
    if (view.asked === state.pattern && view.askedRow === view.rowStart) return;

    view.asked = state.pattern;
    view.askedRow = view.rowStart;
    view.remoteQueue = [];
    for (let t = 0; t < TRACKS; t++) view.remoteQueue.push(t);
    view.remoteBusy = false;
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
      view.remoteBusy = false;
      pumpRemoteCells();
    }, 600);

    remoteSend(PetRemote.REQ.CELLS,
               [track & 0x7f, first & 0x7f, (first >> 7) & 0x7f]);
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

  function applyRemoteState(d) {
    const wasPattern = state.pattern;
    const wasLoaded = state.loaded;
    const wasSlot = state.slot;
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
    state.slot = slot;
    /* A new module starts at order 0 / row 0; the view has to go there too,
     * even if the cursor had been parked somewhere in the previous one. */
    if (!wasLoaded || slot !== wasSlot || view.pendingSlot >= 0)
      view.cursorSet = false;

    let repage = false;
    if (pageNo >= 0 && pageNo < TRACKS / PAGE_TRACKS &&
        pageNo !== view.remotePage) {
      view.remotePage = pageNo;
      view.trackPage = pageNo;
      repage = true;
    }

    if (view.remoteSlotFromSong && slot === 0 && view.remoteSlot !== 0) {
      /* Keep the slot the SONG answer named until the device reports one. */
    } else {
      view.remoteSlotFromSong = false;
      if (slot !== view.remoteSlot) {
        const listed = view.remoteSongs[slot];
        view.remoteSlot = slot;
        view.remoteSongName = listed ? listed.name : "";
        refreshSongSelect();
        if (view.remoteTotal > 0 && slot >= 0 && slot < view.remoteTotal)
          $("songs").value = String(slot);
      }
    }

    if (state.loaded) {
      const now = Date.now();
      /* A local seek is on the wire. Do not let an older STATE answer drag the
       * highlight back; once the device reports the row we asked for, the
       * guard is done. With no local seek, follow the device: the Fire's scrub
       * knob changes its row and the page must show the same line. */
      let localPending = view.seekRow >= 0 && now < view.seekUntil;
      if (localPending && state.row === view.seekRow) {
        view.seekRow = -1;
        localPending = false;
      }
      if (!localPending) {
        view.seekRow = -1;
        if (!state.playing) view.cursorRow = state.row;
        else if (!view.cursorSet) view.cursorRow = state.row;
      }
      view.cursorSet = true;
    }

    if (state.pattern !== wasPattern) {
      resetRemoteRequests();
      clearCells();
    }

    setLive();
    renderState();
    if (repage) page.paintGrid();

    if (view.pendingSlot >= 0 && state.loaded &&
        state.order === 0 && state.row === 0 &&
        (view.pendingAnswered || slot === view.pendingSlot))
      finishRemoteLoad();
  }

  /* -- songs --------------------------------------------------------------- */

  function remoteSongName(slot) {
    const song = view.remoteSongs[slot];
    return song ? song.name : (slot >= 0 ? "slot " + slot : "");
  }

  function refreshSongSelect() {
    const select = $("songs");
    if (select === null) return;
    const total = view.remoteTotal;

    select.textContent = "";
    if (total <= 0) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = link !== null && link.connected()
          ? "No modules in /Modules" : "Connect to list /Modules";
      select.append(option);
      $("songCount").textContent = "-";
      return;
    }

    for (let i = 0; i < total; i++) {
      const song = view.remoteSongs[i];
      const option = document.createElement("option");
      option.value = String(i);
      option.textContent = song ? song.name : "slot " + i;
      select.append(option);
    }
    if (view.remoteSlot >= 0 && view.remoteSlot < total)
      select.value = String(view.remoteSlot);
    else if (select.value === "" && total > 0)
      select.value = "0";
    $("songCount").textContent = String(total);
  }

  function applyRemoteSongs(d) {
    if (d.length < 9) return;
    const first = pair(d, 4);
    const total = pair(d, 6);

    view.remoteTotal = total;
    if (view.remoteSongs.length < total) view.remoteSongs.length = total;
    let p = 9;
    for (let i = 0; i < d[8]; i++) {
      const len = d[p++];
      let name = "";
      for (let c = 0; c < len; c++) name += String.fromCharCode(d[p++]);
      view.remoteSongs[first + i] = { name, slot: first + i };
    }
    if (view.remoteSlot >= 0 && view.remoteSongs[view.remoteSlot])
      view.remoteSongName = view.remoteSongs[view.remoteSlot].name;
    refreshSongSelect();
    renderState();
    if (d[8] > 0 && first + d[8] < total) {
      const next = first + d[8];
      remoteSend(PetRemote.REQ.SONGS, [next & 0x7f, (next >> 7) & 0x7f]);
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
    eventLine("in", "module loaded");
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
    renderState();
    /* As on petcore: pressing Load closes the dialog at once. The board's
     * OLED carries the LOADING percentage; the page does not hold the list
     * open to say that the action started. */
    page.openLoad(false);
    clearTimeout(view.pendingTimer);
    view.pendingTimer = setTimeout(() => {
      if (view.pendingSlot < 0) return;
      view.pendingSlot = -1;
      view.pendingAnswered = false;
      $("load").disabled = false;
      eventLine("sys", "load timed out: no loaded state from the device");
      renderState();
    }, 15000);
  }

  /* -- the remote wire ----------------------------------------------------- */

  function onRemoteFrame(cmd, d) {
    sawAnswer = true;
    switch (cmd) {
      case 0x41: {                     /* HELLO */
        state.orders = pair(d, 6);
        view.remoteTotal = pair(d, 8);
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
      case 0x42:
        applyRemoteState(d);
        break;
      case 0x43:
        applyRemoteCells(d);
        break;
      case 0x45:                       /* LANESET */
        if (d[4] < TRACKS) {
          const bitValue = 1 << d[4];
          state.mute = d[5] ? (state.mute | bitValue)
                            : (state.mute & ~bitValue);
          state.solo = d[6] ? (state.solo | bitValue)
                            : (state.solo & ~bitValue);
          page.paintKeys();
        }
        break;
      case 0x47:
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
    $("remoteStatus").textContent = on ? (name || "connected")
                                       : "not connected";
    $("remoteConnect").textContent = on ? "Disconnect" : "Connect";
    view.remoteName = on ? (name || "") : "";
    setLive();
  }

  function clearRemoteSongs() {
    view.remoteSongs = [];
    view.remoteTotal = 0;
    view.remoteSlot = -1;
    view.remoteSlotFromSong = false;
    view.remotePage = -1;
    view.remoteSongName = "";
    view.remoteWorkspace = "";
    refreshSongSelect();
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
      clearCells();
      refreshSongSelect();
      sawAnswer = false;
      /* Start a fresh session: release a Fire the previous page left
       * attached before asking for the new state, so its frame stream cannot
       * fill the device's answer ring. */
      if (petFire.open) fireAttachRemote();
      else remoteSend(PetRemote.REQ.FIRE, [0]);
      link.requestAll();
      eventLine("sys", "remote: out=" + link.outputName() +
                        " in=" + link.inputName());
      setTimeout(() => {
        if (!sawAnswer)
          eventLine("sys", "no answer from " + link.outputName() +
                            "; press Disconnect, then Connect");
      }, 1500);
      page.openLoad(true);
    } catch (err) {
      eventLine("sys", "MIDI access refused: " + err);
    }
  }

  /* A reload should not leave a browser MIDI input open. This both releases
   * the ports the page owns and gives the user the same action without a
   * reload; the Connect button becomes Disconnect while the link is up. */
  async function disconnectRemote() {
    if (link === null) return;
    fireDetachRemote();
    await link.disconnect();
    resetRemoteRequests();
    clearRemoteSongs();
    clearCells();
    view.cursorSet = false;
    state.loaded = false;
    state.playing = false;
    state.pattern = -1;
    state.rows = 0;
    state.playhead = -1;
    state.slot = -1;
    page.paintGrid();
    renderState();
    page.openLoad(true);
  }

  async function toggleRemote() {
    if (link !== null && link.connected()) await disconnectRemote();
    else await connectRemote();
  }

  function renderState() {
    $("loaded").textContent = view.pendingSlot >= 0
        ? "loading " + remoteSongName(view.pendingSlot)
        : (state.loaded ? (activeSongName() || "module") : "-");
    page.render();
    updateDebug();
    if (state.loaded &&
        (view.asked !== state.pattern || view.askedRow !== view.rowStart))
      requestCells();
  }

  /* -- the Akai Fire ------------------------------------------------------- */

  function fireAttachRemote() {
    if (petFire === null || !petFire.open) return;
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
      if (link === null || !link.connected())
        throw new Error("connect FTPico first");
    },
    onConnect: fireAttachRemote,
    onClose: fireDetachRemote,
    onInput: (bytes) => fireSendRemote(bytes),
    status: TrackerPage.fireStatus,
    event: (text) => eventLine("sys", text),
  });

  /* -- the link ------------------------------------------------------------ */

  if (typeof PetRemote !== "undefined") {
    link = PetRemote.create({
      log: (kind, text) => eventLine(kind, text),
      onFrame: (cmd, d) => onRemoteFrame(cmd, d),
      onPorts: (ports, selected) => refreshRemotePorts(ports, selected),
      onStatus: (on, name) => remoteStatus(on, name),
    });
  } else {
    eventLine("sys", "remote.js not loaded");
  }

  for (const event of ["pagehide", "beforeunload"])
    window.addEventListener(event, () => {
      fireDetachRemote();
      if (link !== null) link.disconnect();
    });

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
        if (link !== null && link.connected())
          remoteSend(PetRemote.REQ.TRACK, [number & 0x7f]);
      },
    },
    cellAt: (track, row) => {
      const line = cells[track];
      const at = row - view.rowStart;

      return line && at >= 0 && at < ROWS && line[at] ? line[at] : null;
    },
    trackName: (track) => "Track " + (track + 1),
    statusRow: () => state.rows > 0 ? state.row + " / " + state.rows : "-",

    transport: {
      seek: (row) => {
        view.seekRow = row;
        view.seekUntil = Date.now() + 800;
        remoteSend(PetRemote.REQ.TRANSPORT,
            [5, state.order & 0x7f, row & 0x7f, (row >> 7) & 0x7f]);
      },
      audition: (track, row) => {
        if (track < 0) {
          remoteSend(PetRemote.REQ.TRANSPORT,
              [7, (view.trackPage * PAGE_TRACKS) & 0x7f,
               row & 0x7f, (row >> 7) & 0x7f]);
        } else {
          remoteSend(PetRemote.REQ.TRANSPORT,
              [6, track & 0x7f, row & 0x7f, (row >> 7) & 0x7f]);
        }
      },
      start: () => remoteSend(PetRemote.REQ.TRANSPORT, [1]),
      stop: () => remoteSend(PetRemote.REQ.TRANSPORT, [0]),
      next: () => remoteSend(PetRemote.REQ.TRANSPORT, [2]),
      prev: () => remoteSend(PetRemote.REQ.TRANSPORT, [3]),
      mode: () => remoteSend(PetRemote.REQ.TRANSPORT, [4]),
      mute: (track, on) =>
          remoteSend(PetRemote.REQ.LANESET, [track & 0x7f, 0, on ? 1 : 0]),
      solo: (track, on) =>
          remoteSend(PetRemote.REQ.LANESET, [track & 0x7f, 1, on ? 1 : 0]),
    },
    ready: async () => {
      if (link === null || !link.connected())
        throw new Error("connect FTPico first");
    },
    event: (text) => eventLine("sys", text),
    afterCenter: requestCells,
    theme: { fallback: "regroove", themes: ["regroove"] },
    loadFocus: () => {
      (link === null || !link.connected()
          ? $("remoteConnect") : $("songs")).focus();
    },
  });

  /* -- the controls -------------------------------------------------------- */

  function wire() {
    $("remoteConnect").addEventListener("click", toggleRemote);
    $("remotePorts").addEventListener("change", (e) => {
      if (link === null) return;
      resetRemoteRequests();
      clearRemoteSongs();
      clearCells();
      link.select(e.target.value);
      refreshSongSelect();
      renderState();
    });
    $("load").addEventListener("click", loadRemoteSong);
    $("configConnect").addEventListener("click", () => page.openLoad(true));

    $("debugSync").addEventListener("click", () => {
      if (link === null || !link.connected()) return;
      resetRemoteRequests();
      link.requestAll();
    });
    $("debugClear").addEventListener("click", () => {
      $("events").textContent = "";
      $("wire-count").textContent = "0 lines";
    });

    $("indicator").addEventListener("click", () => page.openLoad(true));
    $("indicator").addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      page.openLoad(true);
    });

    setInterval(() => {
      if (link !== null && link.connected())
        link.send(PetRemote.REQ.STATE);
    }, 500);
  }

  page.wireDialogs();
  wire();
  page.build();
  refreshSongSelect();
  renderState();
})();
