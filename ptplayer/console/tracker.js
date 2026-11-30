/* The pattern view and the surface around it.
 *
 * Four tracks across and one row a line, with the transport, the track and
 * row arrows and the values along the bottom: the layout fire_view draws on
 * the Akai Fire and Tracker CE draws on its screen. The page owns the song
 * and answers the questions below; this file draws the scene and reports the
 * clicks. Both pages carry it: petcore plays the song here, petcore-borg
 * shows the unit's pattern over the SysEx wire.
 *
 * The caller supplies:
 *   mount       the scene element, or its id, to fill
 *   rows        lines to show (16)
 *   rowBase()   the song row line 0 stands on, which may be negative
 *   rowCount()  the pattern's length; lines outside it are left black
 *   cell(t, r)  the cell of local track t, line r, or null
 *   trackName(t) the label above local track t
 *   isMuted(t), isSoloed(t)
 *   onSeek(row), onAudition(t, row), onAuditionRow(row),
 *   onMute(t), onSolo(t)
 *               a click seeks while the transport runs and auditions the
 *               cell while it is stopped; a click on the row number auditions
 *               the whole row
 *   onPlay, onStop, onPrev, onNext, onMode
 *   onTransport() the space bar: play from the active row, or stop
 *   onPage(delta), onRows(delta)
 *   onCursorRow(delta), onCursorTrack(delta), onPreview()
 *               the wheel and the cursor keys move the highlight without
 *               previewing; PageUp and PageDown move sixteen rows through
 *               onRows; Enter auditions what it covers
 *   onEdit(track, row, field, action)
 *               optional; makes the page editable. Insert toggles EDIT mode,
 *               Escape leaves it, Tab switches field between "note" and
 *               "instrument", Ctrl+Up/Down report "up" and "down" for the
 *               field under the highlight, and Backspace reports "clear". The
 *               page decides what a step means -- how far it may move, what a
 *               place put there -- because only it has the song. A page with no
 *               onEdit is read-only and Insert does nothing.
 *   pageText(), rowsText()
 *   playing()   whether the transport runs, for the Play button
 *   status()    the footer's values: state, order, pattern, row, tempo, mode
 *   theme       "tomorrow-night-bright" (the default), "polyterm" or
 *               "regroove"
 *
 * paint() redraws the scene, paintChrome() the transport labels and the
 * footer, paintRow(r) one line. The playhead takes a song row, -1 for none;
 * the selection takes a local track and a song row, -1 for none. A track of
 * -1 with a row is the row number itself.
 */
(() => {
  "use strict";

  const NOTE_NAMES = ["C-", "C#", "D-", "D#", "E-", "F-",
                      "F#", "G-", "G#", "A-", "A#", "B-"];
  const COLUMNS = 4;
  const EMPTY_VOLUME = 0x7f;
  const THEMES = ["polyterm", "tomorrow-night-bright", "regroove"];
  const DEFAULT_THEME = "tomorrow-night-bright";

  /* The theme is a config option. It is set as data-theme on the document,
   * where tracker.css picks its token set. */
  function themeName(name) {
    return THEMES.includes(name) ? name : DEFAULT_THEME;
  }

  function useTheme(name) {
    const theme = themeName(name);
    document.documentElement.dataset.theme = theme;
    return theme;
  }

  /* The cell encodes the note the way the Fire's grid does: MIDI + 1, with
   * 121, 122 and 123 for the cut, the off and the fade. */
  function noteName(note) {
    if (note === 121) return "CUT";
    if (note === 122) return "OFF";
    if (note === 123) return "FADE";
    if (note < 1 || note > 120) return "";
    const midi = note - 1;
    return NOTE_NAMES[midi % 12] + (Math.floor(midi / 12) - 1);
  }

  function digits(value, width) {
    return String(value).padStart(width, "0");
  }

  /* The Tracker draws the parameter and the volume in hex. */
  function hex2(value) {
    return ((value | 0) & 0xff).toString(16).toUpperCase().padStart(2, "0");
  }

  /* The button fills the scene, so the transport and the footer stay on
   * screen, and brings it back. Escape leaves too. */
  function wireFullscreen(button, target) {
    function sync() {
      const on = document.fullscreenElement === target;
      button.textContent = on ? "✕" : "⛶";
      button.title = on ? "Leave the full screen" : "Fill the screen";
      button.setAttribute("aria-label", button.title);
    }

    button.addEventListener("click", () => {
      if (document.fullscreenElement === target) {
        if (document.exitFullscreen) document.exitFullscreen();
      } else if (target.requestFullscreen) {
        target.requestFullscreen().catch(() => {});
      }
    });
    document.addEventListener("fullscreenchange", sync);
    sync();
  }

  function create(options) {
    useTheme(options.theme);
    const mount = typeof options.mount === "string"
        ? document.getElementById(options.mount) : options.mount;
    const rows = options.rows || 16;
    const lines = [];
    const nums = [];
    const fields = [];      /* fields[track][line] is the four spans */
    const buttons = [];     /* buttons[track][line] is the cell */
    const keys = [];
    const ui = {};          /* the scene's switches and values */
    let playheadRow = -1;
    let selectionTrack = -1;
    let selectionRow = -1;
    /* EDIT mode: Insert toggles it, Escape leaves it, and Tab picks which of
     * the two fields a Ctrl+Up/Down writes. The page decides whether an edit is
     * possible at all; a page with no onEdit leaves Insert doing nothing. */
    let editing = false;
    let editField = "note";

    function call(fn, ...args) {
      if (typeof fn === "function") fn(...args);
    }

    /* Lines above row 01 and past the pattern's end stay black. */
    function rowValid(row) {
      return row >= 0 && (!options.rowCount || row < options.rowCount());
    }

    /* Whether this page can take an edit at all. A page that supplies no
     * handler is read-only, and Insert says so by doing nothing rather than
     * opening an editor that cannot write. */
    function canEdit() {
      return typeof options.onEdit === "function";
    }

    /* The cell an edit gesture addresses: the highlight, as a local track and a
     * song row. A track of -1 (the row number) or a row of -1 (the transport
     * is running, so the highlight is the playhead) is no cell to write. */
    function editTarget() {
      if (!editing || !canEdit()) return null;
      if (selectionTrack < 0 || selectionRow < 0) return null;
      return { track: selectionTrack, row: selectionRow };
    }

    /* One edit: let the page write it, then redraw the line it changed. The
     * page owns the song, so the redraw reads through options.cell, and a page
     * that answers asynchronously repaints again when its answer lands. */
    function applyEdit(target, field, action) {
      call(options.onEdit, target.track, target.row, field, action);
      const base = options.rowBase ? options.rowBase() : 0;
      const line = target.row - base;
      if (line >= 0 && line < rows) paintRow(line);
      applySelection();
    }

    function setEditing(on) {
      if (editing === on) return;
      editing = on;
      if (!editing) editField = "note";
      applySelection();
      paintChrome();
    }

    function setEditField(field) {
      if (editField === field) return;
      editField = field;
      applySelection();
    }

    /* The cursor keys move the highlight, PageUp and PageDown move a page,
     * Space starts or stops the transport, and Enter auditions the highlight.
     * The page keeps the highlight, so a key only reports the step. Typing in
     * a field belongs to the field.
     *
     * EDIT mode takes Insert (toggle), Escape (leave), Tab (switch between the
     * note and the instrument) and Ctrl+Up/Down (write the field). Those four
     * are read before the plain keys and before Ctrl is rejected, because in
     * edit mode Ctrl+Up is a write and not a row move. */
    function wireKeys() {
      const scene = mount.closest ? mount.closest(".scene") : null;
      document.addEventListener("keydown", (e) => {
        if (scene && !scene.classList.contains("active")) return;
        const target = e.target;
        if (target && (target.tagName === "INPUT" ||
                       target.tagName === "TEXTAREA" ||
                       target.tagName === "SELECT" ||
                       target.isContentEditable))
          return;

        if (e.key === "Insert") {
          if (!canEdit()) return;
          e.preventDefault();
          setEditing(!editing);
          return;
        }
        if (e.key === "Escape" && editing) {
          e.preventDefault();
          setEditing(false);
          return;
        }
        if (editing && canEdit()) {
          const cell = editTarget();
          if (e.key === "Tab") {
            e.preventDefault();
            setEditField(editField === "note" ? "instrument" : "note");
            return;
          }
          if (cell && (e.ctrlKey || e.metaKey) &&
              (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            applyEdit(cell, editField, e.key === "ArrowUp" ? "up" : "down");
            return;
          }
          if (cell && (e.key === "Backspace" || e.key === "Delete")) {
            e.preventDefault();
            applyEdit(cell, editField, "clear");
            return;
          }
        }

        if (e.ctrlKey || e.metaKey || e.altKey) return;
        if (e.key === "ArrowUp" || e.key === "ArrowDown") {
          e.preventDefault();
          call(options.onCursorRow, e.key === "ArrowUp" ? -1 : 1);
        } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          call(options.onCursorTrack, e.key === "ArrowLeft" ? -1 : 1);
        } else if (e.key === "PageUp" || e.key === "PageDown") {
          e.preventDefault();
          call(options.onRows, e.key === "PageUp" ? -1 : 1);
        } else if (e.key === " " || e.key === "Spacebar") {
          e.preventDefault();
          if (target && target.blur) target.blur();
          call(options.onTransport);
        } else if (e.key === "Enter") {
          /* Enter belongs to a focused control, except a cell, which is the
           * highlight Enter auditions. */
          if (target && (target.tagName === "BUTTON" ||
                         target.tagName === "A") &&
              !target.classList.contains("tk-cell"))
            return;
          e.preventDefault();
          if (target && target.blur) target.blur();
          call(options.onPreview);
        }
      });
    }

    /* The wheel walks the rows; it never clicks, so it never previews. A
     * notch is a row, and a touchpad's small moves are gathered into one. */
    function wireWheel(box) {
      let shed = 0;
      box.addEventListener("wheel", (e) => {
        if (e.ctrlKey) return;
        e.preventDefault();
        const dy = e.deltaMode === 1 ? e.deltaY * 33
            : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY;
        shed += dy;
        if (Math.abs(shed) < 50) return;
        const step = shed > 0 ? 1 : -1;
        shed = 0;
        call(options.onCursorRow, step);
      }, { passive: false });
    }

    function button(id, text, title) {
      const el = document.createElement("button");
      el.type = "button";
      el.id = id;
      el.textContent = text;
      if (title) el.title = title;
      return el;
    }

    function statusBox(label, id) {
      const box = document.createElement("div");
      box.className = "status-item";
      box.append(label + " ");
      const value = document.createElement("span");
      value.id = id;
      box.append(value);
      return { box, value };
    }

    function field(el, text, lit) {
      el.textContent = text;
      el.classList.toggle("lit", lit);
    }

    function effectText(cell) {
      if (!cell || !(cell.effect > 32)) return "---";
      return String.fromCharCode(cell.effect) + hex2(cell.param);
    }

    /* The transport, the two sets of arrows and the six values along the
     * bottom. Everything the scene draws is here; the page only answers. */
    function buildChrome() {
      const bar = document.createElement("div");
      bar.className = "tracker-bar";

      ui.play = button("play", "Play", "Play, or pause while running");
      ui.play.addEventListener("click", () => call(options.onPlay));
      const stop = button("stop", "Stop");
      stop.addEventListener("click", () => call(options.onStop));
      const prev = button("prev", "◀ Order", "Queue the previous order");
      prev.addEventListener("click", () => call(options.onPrev));
      const next = button("next", "Order ▶", "Queue the next order");
      next.addEventListener("click", () => call(options.onNext));
      const mode = button("mode", "Mode",
          "Song order, or loop the pattern on display");
      mode.addEventListener("click", () => call(options.onMode));
      const full = button("fullscreen", "⛶", "Fill the screen");
      full.className = "icon-btn";
      full.setAttribute("aria-label", "Fill the screen");
      bar.append(ui.play, stop, prev, next, mode, full);
      mount.append(bar);

      const ctl = document.createElement("div");
      ctl.className = "row-ctl";
      const pagePrev = button("page-prev", "◀ Tracks",
                              "Previous four tracks");
      pagePrev.addEventListener("click", () => call(options.onPage, -1));
      const pageNext = button("page-next", "Tracks ▶",
                              "Next four tracks");
      pageNext.addEventListener("click", () => call(options.onPage, 1));
      ui.pageRange = document.createElement("span");
      ui.pageRange.className = "row-range";
      ui.pageRange.id = "pageRange";
      const rowsPrev = button("rows-prev", "◀ Rows",
                              "Previous sixteen rows");
      rowsPrev.addEventListener("click", () => call(options.onRows, -1));
      const rowsNext = button("rows-next", "Rows ▶",
                              "Next sixteen rows");
      rowsNext.addEventListener("click", () => call(options.onRows, 1));
      ui.rowRange = document.createElement("span");
      ui.rowRange.className = "row-range";
      ui.rowRange.id = "rowRange";
      ctl.append(pagePrev, ui.pageRange, pageNext,
                 rowsPrev, ui.rowRange, rowsNext);
      mount.append(ctl);

      const scene = mount.closest ? mount.closest(".tracker-scene") : null;
      wireFullscreen(full, scene || mount);
    }

    function buildFoot() {
      const foot = document.createElement("div");
      foot.className = "status tracker-foot";
      ui.state = statusBox("State", "state");
      ui.order = statusBox("Order", "order");
      ui.pattern = statusBox("Pattern", "pattern");
      ui.row = statusBox("Row", "row");
      ui.bpm = statusBox("Tempo", "bpm");
      ui.mode = statusBox("Mode", "songMode");
      foot.append(ui.state.box, ui.order.box, ui.pattern.box,
                  ui.row.box, ui.bpm.box, ui.mode.box);
      mount.append(foot);
    }

    function build() {
      mount.textContent = "";
      buildChrome();
      wireKeys();

      const box = document.createElement("div");
      box.className = "tracker";
      wireWheel(box);
      const inner = document.createElement("div");
      inner.className = "tracker-inner";
      for (let t = 0; t < COLUMNS; t++) {
        fields.push([]);
        buttons.push([]);
      }

      const head = document.createElement("div");
      head.className = "tracker-head";
      const corner = document.createElement("span");
      corner.className = "tracker-num";
      head.append(corner);
      for (let t = 0; t < COLUMNS; t++) {
        const key = document.createElement("div");
        key.className = "tracker-key";
        const name = document.createElement("span");
        name.className = "name";
        key.append(name);

        const mute = document.createElement("button");
        mute.type = "button";
        mute.className = "mini mute";
        mute.textContent = "M";
        mute.title = "Mute this track";
        mute.addEventListener("click", () => {
          if (options.onMute) options.onMute(t);
        });

        const solo = document.createElement("button");
        solo.type = "button";
        solo.className = "mini solo";
        solo.textContent = "S";
        solo.title = "Solo this track";
        solo.addEventListener("click", () => {
          if (options.onSolo) options.onSolo(t);
        });

        key.append(mute, solo);
        head.append(key);
        keys.push(key);
      }
      inner.append(head);

      for (let r = 0; r < rows; r++) {
        const line = document.createElement("div");
        line.className = "tracker-line";
        const num = document.createElement("span");
        num.className = "tracker-num";
        num.title = "Audition this row";
        num.addEventListener("click", () => {
          const row = options.rowBase ? options.rowBase() + r : r;
          if (!rowValid(row)) return;
          const running = options.playing && options.playing();
          setSelection(-1, row);
          if (running && options.onSeek) options.onSeek(row);
          else if (options.onAuditionRow) options.onAuditionRow(row);
          else if (options.onSeek) options.onSeek(row);
        });
        line.append(num);

        for (let t = 0; t < COLUMNS; t++) {
          const cell = document.createElement("button");
          cell.type = "button";
          cell.className = "tk-cell";
          const spans = [];
          for (const kind of ["note", "inst", "vol", "fx"]) {
            const span = document.createElement("span");
            span.className = kind;
            cell.append(span);
            spans.push(span);
          }
          cell.addEventListener("click", () => {
            const row = options.rowBase ? options.rowBase() + r : r;
            if (!rowValid(row)) return;
            const running = options.playing && options.playing();
            setSelection(t, row);
            if (running && options.onSeek) options.onSeek(row);
            else if (options.onAudition) options.onAudition(t, row);
            else if (options.onSeek) options.onSeek(row);
          });
          line.append(cell);
          fields[t].push(spans);
          buttons[t].push(cell);
        }
        inner.append(line);
        lines.push(line);
        nums.push(num);
      }
      box.append(inner);
      mount.append(box);
      buildFoot();
    }

    function applyPlayhead() {
      const base = options.rowBase ? options.rowBase() : 0;
      for (let r = 0; r < rows; r++) {
        const row = base + r;
        lines[r].classList.toggle("now", row === playheadRow && rowValid(row));
      }
    }

    function applySelection() {
      const base = options.rowBase ? options.rowBase() : 0;
      for (let r = 0; r < rows; r++) {
        const row = base + r;
        const here = selectionRow >= 0 && row === selectionRow && rowValid(row);
        lines[r].classList.toggle("cur", here);
        nums[r].classList.toggle("sel", here && selectionTrack === -1);
        for (let t = 0; t < COLUMNS; t++) {
          const sel = here && t === selectionTrack;
          buttons[t][r].classList.toggle("sel", sel);
          /* In edit mode the field a write lands in is marked, so the note and
           * the instrument are told apart before the key is pressed. */
          const on = sel && editing;
          buttons[t][r].classList.toggle("edit-note",
                                         on && editField === "note");
          buttons[t][r].classList.toggle("edit-inst",
                                         on && editField === "instrument");
        }
      }
    }

    function paintRow(r) {
      const line = lines[r];
      if (!line) return;
      const row = options.rowBase ? options.rowBase() + r : r;
      const valid = rowValid(row);
      line.classList.toggle("beat", valid && row % 4 === 0);
      line.classList.toggle("off", !valid);
      nums[r].textContent = valid ? digits(row + 1, 2) : "";

      for (let t = 0; t < COLUMNS; t++) {
        const spans = fields[t][r];
        const button = buttons[t][r];
        button.disabled = !valid;
        if (!valid) {
          field(spans[0], "", false);
          field(spans[1], "", false);
          field(spans[2], "", false);
          field(spans[3], "", false);
          button.title = "";
          continue;
        }

        const cell = options.cell ? options.cell(t, r) : null;
        const note = cell ? cell.note : 0;
        const instrument = cell ? cell.instrument : 0;
        const volume = cell ? cell.volume : EMPTY_VOLUME;
        const effect = cell ? cell.effect : 0;
        const fx = effectText(cell);

        field(spans[0], note !== 0 ? noteName(note) : "---", note !== 0);
        field(spans[1], instrument !== 0 ? digits(instrument, 2) : "--",
              instrument !== 0);
        field(spans[2],
              volume !== EMPTY_VOLUME ? "V " + hex2(volume) : "---",
              volume !== EMPTY_VOLUME);
        field(spans[3], fx, effect > 32);

        let title = (options.trackName ? options.trackName(t)
                                       : "track " + (t + 1)) +
            " row " + (row + 1);
        if (note !== 0) title += " · " + noteName(note);
        if (instrument !== 0) title += " · instrument " + instrument;
        if (volume !== EMPTY_VOLUME) title += " · volume " + volume;
        if (effect > 32) title += " · effect " + fx;
        button.title = title;
      }
    }

    function paintKeys() {
      for (let t = 0; t < COLUMNS; t++) {
        const key = keys[t];
        const name = options.trackName ? options.trackName(t) : "";
        const label = key.querySelector(".name");
        label.textContent = name;
        label.title = name;
        const muted = options.isMuted ? !!options.isMuted(t) : false;
        const soloed = options.isSoloed ? !!options.isSoloed(t) : false;
        key.classList.toggle("muted", muted);
        key.classList.toggle("soloed", soloed);
        key.querySelector(".mute").classList.toggle("on", muted);
        key.querySelector(".solo").classList.toggle("on", soloed);
      }
    }

    function paintChrome() {
      const status = options.status ? options.status() : {};
      const dash = (value) => value === undefined || value === null
          ? "-" : value;
      ui.play.textContent =
          options.playing && options.playing() ? "Pause" : "Play";
      if (options.pageText) ui.pageRange.textContent = options.pageText();
      if (options.rowsText) ui.rowRange.textContent = options.rowsText();
      /* EDIT is a mode of the surface, not of the transport, so it is said in
       * the state box rather than beside the tempo: it is what the keys are
       * doing, which is what that box answers. */
      ui.state.value.textContent = editing ? "edit" : dash(status.state);
      ui.order.value.textContent = dash(status.order);
      ui.pattern.value.textContent = dash(status.pattern);
      ui.row.value.textContent = dash(status.row);
      ui.bpm.value.textContent = dash(status.tempo);
      ui.mode.value.textContent = dash(status.mode);
    }

    function paint() {
      paintKeys();
      for (let r = 0; r < rows; r++) paintRow(r);
      paintChrome();
      applyPlayhead();
      applySelection();
    }

    function setPlayhead(row) {
      if (row === playheadRow) return;
      playheadRow = row;
      applyPlayhead();
    }

    function setSelection(track, row) {
      if (row < 0 || track < -1 || track >= COLUMNS) {
        track = -1;
        row = -1;
      }
      if (track === selectionTrack && row === selectionRow) return;
      selectionTrack = track;
      selectionRow = row;
      applySelection();
    }

    build();
    return { paint, paintChrome, paintKeys, paintRow, setPlayhead,
             setSelection, setTheme: (name) => useTheme(name),
             isEditing: () => editing, setEditing };
  }

  window.RegrooveTracker = { create };
})();
