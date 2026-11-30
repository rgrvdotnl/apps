/* The page around the pattern view.
 *
 * The cursor, the window it keeps in the middle, the four-track page, the
 * dialogs and the theme are the same on every page that carries the tracker
 * surface. This file keeps them in one place; the page supplies where the
 * song is and how to talk to it.
 *
 * create(options) needs:
 *   mount, rows, tracks, pageTracks
 *   state       loaded, playing, songMode, order, pattern, rows, bpm,
 *               playhead, mute, solo
 *   view        rowStart and cursorTrack
 *   cellAt(track, row)   the cell of a song row, or null
 *   edit(track, row, note, instrument)   optional; writes one cell from the
 *               view's encoding (0 empty, 1..120 MIDI+1, 121/122/123). With it
 *               the page is editable -- Insert enters EDIT, see tracker.js.
 *   noteRange, instrumentRange   optional; the lowest and highest value a step
 *               may reach. Defaults 1..120 and 1..128.
 *   trackName(track)
 *   statusRow()          the row the footer shows
 *   transport   seek(row), audition(track, row), start(), stop(), next(),
 *               prev(), mode(), mute(track, on), solo(track, on) and,
 *               optionally, page(page)
 *   cursorRow {get, set}   optional; state.cursorRow by default
 *   trackPage {get, set}   optional; view.trackPage by default
 *   ready()                optional; resolves when the transport can be used
 *   event(text)            optional; a log for a rejected ready()
 *   afterCenter()          optional; called when the window moved
 *   paint(tracker)         optional; redraws the grid
 *   seekOnPlay             default true
 *   playPauses             default false; the play button pauses a running
 *                          transport with start() instead of stop()
 *   loadFocus()            optional; the element the load dialog focuses
 *   theme                  the text settings for savedTheme() and bindTheme()
 *
 * The cursor is a song row, not a line: the tracker view takes it through
 * rowBase. audition() takes -1 as the track for the whole row.
 */
(() => {
  "use strict";

  const THEMES = ["polyterm", "tomorrow-night-bright", "regroove"];
  const DEFAULT_THEME = "polyterm";
  const NO_VIEW = { paint() {}, paintChrome() {}, paintKeys() {}, paintRow() {},
                    setPlayhead() {}, setSelection() {}, setTheme() {} };

  const $ = (id) => document.getElementById(id);

  function bit(value, index) {
    return (value >> index) & 1;
  }

  function fireStatus(text, live) {
    const label = $("fireStatus");
    if (label !== null) label.textContent = text;
    const button = $("fireConnect");
    if (button !== null) button.textContent = live ? "Disconnect" : "Connect";
  }

  /* The theme is remembered in storage on the pages that live in a tab, and
   * read from the URL on the page the daemon serves. */
  function savedTheme(spec) {
    const themes = (spec && spec.themes) || THEMES;
    const fallback = (spec && spec.fallback) || DEFAULT_THEME;
    let name = null;

    if (spec && spec.url) {
      name = new URLSearchParams(location.search).get("theme");
      if (themes.includes(name)) return name;
    }
    if (spec && spec.storageKey) {
      try {
        name = localStorage.getItem(spec.storageKey);
        if (themes.includes(name)) return name;
      } catch (err) {
        /* Storage can be unavailable; the default still applies. */
      }
    }
    return fallback;
  }

  function bindTheme(select, tracker, spec) {
    if (select === null) return;
    select.value = savedTheme(spec);
    select.addEventListener("change", () => {
      tracker.setTheme(select.value);
      if (!spec || !spec.storageKey) return;
      try {
        localStorage.setItem(spec.storageKey, select.value);
      } catch (err) {
        /* The theme applies; it is just not remembered. */
      }
    });
  }

  /* The cells of a song and pattern are read once, one track at a time. One
   * request is on the wire at a time: each answer asks for the next, which
   * also paces a slow port. The state machine lives here; the page supplies
   * the request and the cells. */
  function cellReader(options) {
    const state = options.state;
    const view = options.view;
    const rows = options.rows || 16;
    const tracks = options.tracks || 16;

    function available() {
      return typeof options.available === "function" ? options.available() : true;
    }

    function key() {
      return state.slot + ":" + state.pattern;
    }

    function pump() {
      if (!available() || view.asked !== key()) return;
      if (state.rows <= 0 || view.fetchFirst >= state.rows) return;
      const track = view.fetchTrack;
      const first = view.fetchFirst;

      view.pending = track + ":" + first;
      clearTimeout(view.retry);
      /* No answer means the request was lost, not that the row is empty. */
      view.retry = setTimeout(pump, 600);
      options.request(track, first);
    }

    function start() {
      /* The rows come with the state; before it there is nothing to ask for,
       * and the key must stay unread for the state's answer to start the read. */
      if (state.rows <= 0) return;
      view.asked = key();
      view.fetchFirst = 0;
      view.fetchTrack = 0;
      view.pending = null;
      clearTimeout(view.retry);
      pump();
    }

    /* An answer is what moves the read on; a late one is dropped. */
    function answer(track, first) {
      if (view.pending !== track + ":" + first) return;
      view.pending = null;
      clearTimeout(view.retry);
      if (++view.fetchTrack >= tracks) {
        view.fetchTrack = 0;
        view.fetchFirst += rows;
      }
      pump();
    }

    /* Drop what is held: another port or another song is read afresh, and a
     * row with no answer is painted black rather than carrying an older
     * value. */
    function forget() {
      if (typeof options.clear === "function") options.clear();
      view.asked = -1;
      view.pending = null;
      clearTimeout(view.retry);
    }

    return { key, start, answer, forget };
  }

  function create(options) {
    const state = options.state;
    const view = options.view;
    const rows = options.rows || 16;
    const tracks = options.tracks || 16;
    const pageTracks = options.pageTracks || 4;
    const middle = Math.floor((rows - 1) / 2);
    const cursor = options.cursorRow || {
      get: () => state.cursorRow,
      set: (value) => { state.cursorRow = value; },
    };
    const pageOf = options.trackPage || {
      get: () => view.trackPage,
      set: (page) => { view.trackPage = page; },
    };
    const transport = options.transport || {};
    let tracker = NO_VIEW;

    function call(name, ...args) {
      if (typeof transport[name] === "function")
        return transport[name](...args);
      return undefined;
    }

    function ready() {
      return typeof options.ready === "function"
          ? options.ready() : Promise.resolve();
    }

    function event(text) {
      if (typeof options.event === "function") options.event(text);
    }

    function trackAt(t) {
      return pageOf.get() * pageTracks + t;
    }

    function paintGrid() {
      if (typeof options.paint === "function") options.paint(tracker);
      else tracker.paint();
    }

    function clampCursor() {
      let row = cursor.get();

      if (row < 0) row = 0;
      if (state.rows > 0 && row > state.rows - 1) row = state.rows - 1;
      cursor.set(row);
    }

    /* The active line always sits where Tracker CE puts it, seven lines down.
     * The window moves with it, so lines above row 01 and past the pattern's
     * end are drawn black instead of carrying a row. */
    function centerOn(row) {
      const top = row - middle;

      if (top === view.rowStart) return;
      view.rowStart = top;
      paintGrid();
      if (typeof options.afterCenter === "function") options.afterCenter();
    }

    function paintCursor() {
      if (state.playing) {
        tracker.setSelection(-1, -1);
        return;
      }
      tracker.setSelection(view.cursorTrack, cursor.get());
    }

    function place(row, track) {
      cursor.set(row);
      view.cursorTrack = track;
      clampCursor();
    }

    function moveRow(delta) {
      const was = cursor.get();

      if (state.playing || !state.loaded) return;
      cursor.set(was + delta);
      clampCursor();
      if (cursor.get() === was) return;
      call("seek", cursor.get());
      centerOn(cursor.get());
      paintCursor();
    }

    function moveTrack(delta) {
      if (state.playing) return;
      if (delta < 0) {
        if (view.cursorTrack > 0) view.cursorTrack -= 1;
        else if (view.cursorTrack === 0) view.cursorTrack = -1;
        else if (pageOf.get() > 0) {
          setPage(pageOf.get() - 1);
          view.cursorTrack = pageTracks - 1;
        }
      } else {
        if (view.cursorTrack === -1) view.cursorTrack = 0;
        else if (view.cursorTrack < pageTracks - 1) view.cursorTrack += 1;
        else if ((pageOf.get() + 1) * pageTracks < tracks) {
          setPage(pageOf.get() + 1);
          view.cursorTrack = 0;
        }
      }
      paintCursor();
    }

    function shiftRows(delta) {
      moveRow(delta * rows);
    }

    /* The engine has no page of its own on some pages; the page picks the four
     * tracks the pattern view shows and tells the unit when it has one. */
    function setPage(page) {
      if (page < 0 || page * pageTracks >= tracks) return;
      pageOf.set(page);
      call("page", page);
      paintGrid();
    }

    function seekCursor() {
      call("seek", cursor.get());
    }

    function preview() {
      if (state.playing || !state.loaded) return;
      ready().then(() => {
        seekCursor();
        const track = view.cursorTrack < 0
            ? -1 : trackAt(view.cursorTrack);
        return call("audition", track, cursor.get());
      }).catch((err) => event("preview: " + err.message));
    }

    /* -- editing --------------------------------------------------------- */

    /* What a Ctrl+Up on an empty cell places: C-3, the middle of a tracker's
     * three octaves. The cells carry MIDI + 1, so C-3 is 49. */
    const EDIT_NOTE = 49;

    function pitch(note) {
      return note >= 1 && note <= 120;
    }

    function clamp(value, low, high) {
      return value < low ? low : value > high ? high : value;
    }

    /* The one place an edit gesture becomes new cell values.
     *
     * Both pages show the same two fields, so the rules live here and the page
     * only supplies the song through cellAt and the write through edit. A page
     * that answers asynchronously paints again when its answer lands; a page
     * that answers at once (updating its own cache) is what the redraw shows.
     *
     * Ctrl+Up on an empty note places the default rather than doing nothing --
     * that is how a note is entered -- and Ctrl+Down on one does nothing,
     * because there is no note below nothing. The edges hold instead of
     * wrapping. */
    function editCell(localTrack, row, field, action) {
      if (state.playing || !state.loaded) return false;
      if (typeof options.edit !== "function") return false;
      if (localTrack < 0 || localTrack >= pageTracks) return false;

      const track = trackAt(localTrack);
      const cell = typeof options.cellAt === "function"
          ? options.cellAt(track, row) : null;
      const note = cell ? cell.note : 0;
      const instrument = cell ? cell.instrument : 0;
      let nextNote = note;
      let nextInstrument = instrument;

      if (field === "note") {
        const range = options.noteRange || { low: 1, high: 120 };

        if (action === "clear") {
          nextNote = 0;
        } else if (action === "up") {
          nextNote = pitch(note)
              ? clamp(note + 1, range.low, range.high)
              : clamp(EDIT_NOTE, range.low, range.high);
        } else if (action === "down") {
          if (!pitch(note)) return false;
          nextNote = clamp(note - 1, range.low, range.high);
        } else {
          return false;
        }
      } else {
        const range = options.instrumentRange || { low: 1, high: 128 };
        const at = instrument >= range.low ? instrument : range.low;

        if (action === "clear") {
          nextInstrument = 0;
        } else if (action === "up") {
          nextInstrument = clamp(at + 1, range.low, range.high);
        } else if (action === "down") {
          nextInstrument = clamp(at - 1, range.low, range.high);
        } else {
          return false;
        }
      }

      if (nextNote === note && nextInstrument === instrument) return false;
      options.edit(track, row, nextNote, nextInstrument);
      return true;
    }

    /* The active line is the playhead while the transport runs and the cursor
     * while it is stopped, and it stays in the middle of the window. */
    function syncWindow() {
      if (state.playing && state.playhead >= 0)
        cursor.set(state.playhead);
      clampCursor();
      centerOn(cursor.get());
      paintCursor();
    }

    function status() {
      return {
        state: state.playing ? "play" : "stop",
        order: String(state.order),
        pattern: state.pattern >= 0 ? String(state.pattern) : "-",
        row: typeof options.statusRow === "function" ? options.statusRow() : "-",
        tempo: state.bpm > 0 ? state.bpm.toFixed(1) : "-",
        mode: state.songMode ? "song" : "pattern",
      };
    }

    function build() {
      tracker = typeof RegrooveTracker !== "undefined"
          ? RegrooveTracker.create({
              mount: options.mount,
              theme: savedTheme(options.theme),
              rows,
              rowBase: () => view.rowStart,
              rowCount: () => state.rows,
              playing: () => state.playing,
              trackName: (t) => {
                const track = trackAt(t);
                return typeof options.trackName === "function"
                    ? options.trackName(track) : "Track " + (track + 1);
              },
              cell: (t, r) => typeof options.cellAt === "function"
                  ? options.cellAt(trackAt(t), view.rowStart + r) : null,
              isMuted: (t) => bit(state.mute, trackAt(t)) !== 0,
              isSoloed: (t) => bit(state.solo, trackAt(t)) !== 0,
              pageText: () => {
                const first = pageOf.get() * pageTracks;
                const last = Math.min(first + pageTracks, tracks);
                return "tracks " + (first + 1) + " to " + last;
              },
              rowsText: () => {
                if (state.rows <= 0) return "rows -";
                const first = Math.max(0, view.rowStart);
                const last = Math.min(state.rows, view.rowStart + rows);
                return "rows " + (first + 1) + " to " + last +
                    " of " + state.rows;
              },
              status,
              onPlay: async () => {
                if (state.playing) {
                  call(options.playPauses ? "start" : "stop");
                  return;
                }
                try {
                  await ready();
                } catch (err) {
                  event("play: " + err.message);
                  return;
                }
                call("start");
              },
              onStop: () => call("stop"),
              onTransport: async () => {
                if (state.playing) {
                  call("stop");
                  return;
                }
                if (!state.loaded) return;
                try {
                  await ready();
                } catch (err) {
                  event("play: " + err.message);
                  return;
                }
                if (options.seekOnPlay !== false) seekCursor();
                call("start");
              },
              onPrev: () => call("prev"),
              onNext: () => call("next"),
              onMode: () => call("mode"),
              onPage: (delta) => setPage(pageOf.get() + delta),
              onRows: (delta) => shiftRows(delta),
              onCursorRow: (delta) => moveRow(delta),
              onCursorTrack: (delta) => moveTrack(delta),
              onPreview: () => preview(),
              onEdit: typeof options.edit === "function"
                  ? (t, row, field, action) =>
                      editCell(t, row, field, action)
                  : undefined,
              onSeek: (row) => {
                place(row, -1);
                call("seek", row);
                centerOn(cursor.get());
                paintCursor();
              },
              onAudition: async (t, row) => {
                place(row, t);
                centerOn(cursor.get());
                paintCursor();
                try {
                  await ready();
                } catch (err) {
                  event("preview: " + err.message);
                  return;
                }
                call("seek", row);
                call("audition", trackAt(t), row);
              },
              onAuditionRow: async (row) => {
                place(row, -1);
                centerOn(cursor.get());
                paintCursor();
                try {
                  await ready();
                } catch (err) {
                  event("preview: " + err.message);
                  return;
                }
                call("seek", row);
                call("audition", -1, row);
              },
              onMute: (t) => {
                const track = trackAt(t);
                call("mute", track, bit(state.mute, track) === 0);
              },
              onSolo: (t) => {
                const track = trackAt(t);
                call("solo", track, bit(state.solo, track) === 0);
              },
            })
          : NO_VIEW;
      paintGrid();
    }

    /* -- the views --------------------------------------------------------- */

    function showScene(name) {
      for (const scene of document.querySelectorAll(".scene")) {
        scene.classList.toggle("active", scene.id === "scene-" + name);
      }
      for (const item of document.querySelectorAll(".nav-item[data-scene]")) {
        item.classList.toggle("active", item.dataset.scene === name);
      }
      openMenu(false);
    }

    /* A dialog from the navigation: its overlay and its panel together. */
    function openDialog(modalId, open) {
      const modal = $(modalId);

      modal.classList.toggle("active", open);
      $(modalId.replace("-modal", "-overlay")).classList.toggle("active", open);
      modal.setAttribute("aria-hidden", String(!open));
      modal.toggleAttribute("inert", !open);
    }

    function openLoad(open) {
      openDialog("load-modal", open);
      if (!open) return;
      if (typeof options.loadFocus === "function") {
        options.loadFocus();
        return;
      }
      const songs = $("songs");
      if (songs !== null && songs.value !== "") songs.focus();
      else if ($("open") !== null) $("open").focus();
    }

    function openAbout(open) {
      openDialog("about-modal", open);
    }

    function openMenu(open) {
      const menu = $("menu");

      menu.classList.toggle("open", open);
      $("menu-overlay").classList.toggle("active", open);
      $("menu-btn").setAttribute("aria-expanded", String(open));
      menu.setAttribute("aria-hidden", String(!open));
      menu.toggleAttribute("inert", !open);
    }

    /* The menu, the navigation scenes and the two dialogs every page has. */
    function wireDialogs() {
      $("menu-btn").addEventListener("click", () =>
        openMenu(!$("menu").classList.contains("open")));
      $("menu-close").addEventListener("click", () => openMenu(false));
      $("menu-overlay").addEventListener("click", () => openMenu(false));
      for (const item of document.querySelectorAll(".nav-item[data-scene]")) {
        item.addEventListener("click", () => showScene(item.dataset.scene));
      }
      $("load-open").addEventListener("click", () => {
        openMenu(false);
        openLoad(true);
      });
      $("load-close").addEventListener("click", () => openLoad(false));
      $("load-overlay").addEventListener("click", () => openLoad(false));
      $("about-open").addEventListener("click", () => {
        openMenu(false);
        openAbout(true);
      });
      $("about-close").addEventListener("click", () => openAbout(false));
      $("about-overlay").addEventListener("click", () => openAbout(false));
      addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        openMenu(false);
        openLoad(false);
        openAbout(false);
      });
      openMenu(false);
      openLoad(false);
      openAbout(false);
    }

    return {
      build, paintGrid, paintRow: (r) => tracker.paintRow(r),
      paintChrome: () => tracker.paintChrome(),
      paintKeys: () => tracker.paintKeys(),
      paintPlayhead: () => tracker.setPlayhead(
          state.playhead >= 0 ? state.playhead : -1),
      render: () => {
        tracker.paintChrome();
        tracker.paintKeys();
        tracker.setPlayhead(state.playhead >= 0 ? state.playhead : -1);
        syncWindow();
      },
      clampCursor, centerOn, paintCursor, moveRow, moveTrack, shiftRows,
      setPage, syncWindow, seekCursor, preview,
      bindTheme: (select) => bindTheme(select, tracker, options.theme),
      showScene, openDialog, openLoad, openAbout, openMenu, wireDialogs,
    };
  }

  window.TrackerPage = {
    create, cellReader, savedTheme, bindTheme, fireStatus, THEMES, DEFAULT_THEME,
  };
})();
