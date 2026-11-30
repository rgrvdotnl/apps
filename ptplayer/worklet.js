/* The engine: petcore compiled to wasm, running in the audio thread.
 *
 * The page fetches the module's glue and bytes and posts them here, because
 * an AudioWorklet cannot fetch and instantiate on its own. The instance is
 * made with the glue's instantiateWasm hook, so no file is ever fetched from
 * the audio thread. A song is written into the module's filesystem and then
 * loaded by petcore itself, which keeps the reader in C.
 *
 * Everything that touches the player goes through this port: the page asks
 * for the state and the cells of the window, and sends the transport and the
 * lane commands. Loading happens here too; it runs while the transport is
 * stopped, and the render call zeroes its buffers until a song is loaded.
 *
 * The Akai Fire is drawn from the same instance, so its pads move the player
 * the grid reads: the page passes its MIDI in and sends back what leaves here,
 * each message prefixed with its length.
 */
class PetcoreProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.module = null;
    this.ready = false;
    this.loaded = false;
    this.leftPtr = 0;
    this.rightPtr = 0;
    this.cap = 4096;
    this.statePtr = 0;
    this.cellsPtr = 0;
    this.textPtr = 0;
    this.fireInPtr = 0;
    this.fireOutPtr = 0;
    this.fireCap = 16384;
    this.midiPtr = 0;
    this.midiCap = 64;
    this.seq = 0;
    this.port.onmessage = (event) => this.receive(event.data);
    this.port.postMessage({ type: "needWasm" });
  }

  post(message) {
    this.port.postMessage(message);
  }

  async receive(message) {
    try {
      switch (message.type) {
        case "wasmData": return await this.init(message);
        case "load": return this.load(message);
        case "cmd": return this.command(message);
        case "query": return this.query(message);
        case "fireOpen": return this.fireOpen();
        case "fireClose": return this.fireClose();
        case "fireIn": return this.fireIn(message);
        default: return undefined;
      }
    } catch (err) {
      this.post({ type: "error", where: message.type,
                  error: String((err && err.message) || err) });
    }
  }

  async init(message) {
    const fake = { exports: {} };
    new Function("module", "exports", message.jsCode)(fake, fake.exports);
    const factory = fake.exports.default || fake.exports;
    const bytes = message.wasmBytes;

    this.module = await factory({
      instantiateWasm(imports, done) {
        WebAssembly.instantiate(bytes, imports).then(({ instance }) => {
          done(instance);
        });
        return {};
      },
    });

    const m = this.module;
    m._pweb_init(sampleRate | 0);
    m._pweb_set_level(80);
    this.leftPtr = m._malloc(this.cap * 4);
    this.rightPtr = m._malloc(this.cap * 4);
    this.statePtr = m._malloc(12 * 4);
    this.cellsPtr = m._malloc(16 * 16 * 5 * 4);
    this.textPtr = m._malloc(128);
    this.fireInPtr = m._malloc(64);
    this.fireOutPtr = m._malloc(this.fireCap);
    this.midiPtr = m._malloc(this.midiCap * 4);
    this.ready = true;
    this.post({ type: "ready", sampleRate });
  }

  /* MEMFS: FS.rmdir refuses a directory with entries in it. */
  removeTree(path) {
    const FS = this.module.FS;
    let entries;

    try {
      entries = FS.readdir(path);
    } catch (err) {
      return;
    }
    for (const name of entries) {
      if (name === "." || name === "..") continue;
      const child = path + "/" + name;
      const st = FS.stat(child);
      if ((st.mode & 0o170000) === 0o040000) this.removeTree(child);
      else FS.unlink(child);
    }
    if (path !== "/") FS.rmdir(path);
  }

  codeName(rc) {
    switch (rc) {
      case 0: return "ok";
      case -1: return "read error";
      case -2: return "not a song";
      case -3: return "unsupported version";
      case -4: return "truncated file";
      case -5: return "out of memory";
      default: return "error " + rc;
    }
  }

  load(message) {
    if (!this.ready) {
      this.post({ type: "loaded", ok: false, code: -100,
                  message: "the module is not ready" });
      return;
    }
    const m = this.module;
    const dir = "/songs/load" + (++this.seq);
    let rc;

    this.removeTree("/songs");
    m.FS.mkdirTree(dir);
    for (const file of message.files) {
      const full = dir + "/" + file.path;
      const cut = full.lastIndexOf("/");
      m.FS.mkdirTree(full.slice(0, cut));
      m.FS.writeFile(full, file.data);
    }

    rc = m.ccall("pweb_load", "number", ["string"], [dir]);
    if (rc !== 0) {
      this.post({ type: "loaded", ok: false, code: rc,
                  message: this.codeName(rc) });
      return;
    }
    this.loaded = true;
    this.post({ type: "loaded", ok: true });
    this.queryState();
    this.queryFire();
  }

  command(message) {
    const m = this.module;

    if (!this.ready) return;
    switch (message.name) {
      case "play": m._pweb_play(); break;
      case "stop": m._pweb_stop(); break;
      case "seek": m._pweb_seek(message.order | 0, message.row | 0); break;
      case "audition": {
        const ok = m._pweb_audition(message.pattern | 0,
                                    message.track | 0, message.row | 0);
        this.post({ type: "audition", ok: ok !== 0,
                    track: message.track | 0, row: message.row | 0 });
        break;
      }
      case "auditionRow": {
        const first = message.first | 0;
        let ok = 0;
        for (let t = 0; t < 4; t++) {
          if (m._pweb_audition(message.pattern | 0, first + t,
                               message.row | 0))
            ok += 1;
        }
        this.post({ type: "audition", ok: ok > 0,
                    first, row: message.row | 0 });
        break;
      }
      case "next": m._pweb_next(); break;
      case "prev": m._pweb_prev(); break;
      case "mode": m._pweb_set_song_mode(message.on ? 1 : 0); break;
      case "mute": m._pweb_track_mute(message.track | 0, message.on ? 1 : 0);
                   break;
      case "solo": m._pweb_track_solo(message.track | 0, message.on ? 1 : 0);
                   break;
      case "level": m._pweb_set_level(message.value | 0); break;
      case "edit": {
        /* The page has already worked out the new values, so this is a set and
         * not a gesture. The window is re-read afterwards, which is what the
         * grid paints from -- the player reads the same pattern, so the change
         * is heard on the row's next trigger. */
        const ok = m._pweb_edit_cell(message.pattern | 0, message.track | 0,
                                     message.row | 0, message.note | 0,
                                     message.instrument | 0);
        this.post({ type: "edited", ok: ok !== 0,
                    track: message.track | 0, row: message.row | 0 });
        if (ok) {
          this.queryCells({ pattern: message.pattern | 0,
                            first: message.first | 0,
                            rows: message.rows | 0 });
        }
        break;
      }
      default: return;
    }
    this.queryState();
  }

  query(message) {
    if (message.what === "state") this.queryState();
    else if (message.what === "cells") this.queryCells(message);
    else if (message.what === "names") this.queryNames();
    else if (message.what === "fire") this.queryFire();
  }

  queryState() {
    const m = this.module;

    if (!this.ready) {
      this.post({ type: "state", state: null });
      return;
    }
    m._pweb_state(this.statePtr);
    const base = this.statePtr >> 2;
    this.post({ type: "state",
                state: Array.from(m.HEAP32.subarray(base, base + 12)) });
  }

  queryCells(message) {
    const m = this.module;
    const pattern = message.pattern | 0;
    const first = message.first | 0;
    const rows = Math.max(0, Math.min(16, message.rows | 0));
    const out = [];

    if (!this.ready || !this.loaded || pattern < 0 || rows === 0) {
      this.post({ type: "cells", pattern, first, rows, cells: out });
      return;
    }
    /* Every track answers, so the page can index the result by lane. */
    for (let t = 0; t < 16; t++) {
      const ptr = this.cellsPtr + t * rows * 5 * 4;
      const n = m._pweb_cells(pattern, t, first, rows, ptr);
      const base = ptr >> 2;
      if (n > 0) {
        for (const value of m.HEAP32.subarray(base, base + n * 5))
          out.push(value);
      } else {
        for (let i = 0; i < rows; i++) out.push(0, 0, 0, 0, 0x7f);
      }
    }
    this.post({ type: "cells", pattern, first, rows, cells: out });
  }

  /* The song name and the sixteen lane names, one message. The lane names
   * are what the project carries; a song without one answers "". */
  queryNames() {
    const m = this.module;
    const names = { song: "", tracks: [] };

    if (this.ready && this.loaded) {
      m._pweb_text(0, 0, this.textPtr, 128);
      names.song = m.UTF8ToString(this.textPtr);
      for (let t = 0; t < 16; t++) {
        m._pweb_text(1, t, this.textPtr, 128);
        names.tracks.push(m.UTF8ToString(this.textPtr));
      }
    }
    this.post({ type: "names", names });
  }

  /* The panel is drawn by the same instance as the grid, so a pad or an arrow
   * moves the player itself. The page carries the bytes to the Fire over
   * WebMIDI; the messages leave here length-prefixed. */
  fireOpen() {
    if (!this.ready || !this.module._pweb_fire_open()) {
      this.post({ type: "fire", open: false });
      return;
    }
    this.post({ type: "fire", open: true });
    this.queryFire();
  }

  fireClose() {
    if (this.module) this.module._pweb_fire_close();
    this.post({ type: "fire", open: false });
  }

  fireIn(message) {
    const m = this.module;

    if (!this.ready || !m || !message.bytes) return;
    const src = new Uint8Array(message.bytes);
    if (src.length === 0 || src.length > 64) return;
    m.HEAPU8.set(src, this.fireInPtr);
    const kind = m._pweb_fire_feed(this.fireInPtr, src.length);
    if (kind !== 0) this.queryState();
    this.queryFire();
  }

  queryFire() {
    const m = this.module;
    const messages = [];

    if (this.ready && m) {
      const n = m._pweb_fire_draw(this.fireOutPtr, this.fireCap);
      const bytes = m.HEAPU8.subarray(this.fireOutPtr, this.fireOutPtr + n);
      let i = 0;
      while (i + 2 <= n) {
        const len = bytes[i] | (bytes[i + 1] << 8);
        i += 2;
        if (len <= 0 || i + len > n) break;
        messages.push(Array.from(bytes.subarray(i, i + len)));
        i += len;
      }
    }
    this.post({ type: "fireOut", messages });
  }

  process(inputs, outputs) {
    const out = outputs[0];

    if (!out || out.length < 2) return true;
    const frames = out[0].length;
    if (!this.ready) return true;

    if (frames > this.cap) {
      const m = this.module;
      m._free(this.leftPtr);
      m._free(this.rightPtr);
      this.cap = frames;
      this.leftPtr = m._malloc(this.cap * 4);
      this.rightPtr = m._malloc(this.cap * 4);
    }

    const m = this.module;
    m._pweb_render(this.leftPtr, this.rightPtr, frames);
    const heap = m.HEAPF32;
    out[0].set(heap.subarray(this.leftPtr >> 2, (this.leftPtr >> 2) + frames));
    out[1].set(heap.subarray(this.rightPtr >> 2, (this.rightPtr >> 2) + frames));

    /* The MIDI instruments' messages leave with the block that played them;
     * the page sends them on its own output. */
    const count = m._pweb_midi_out(this.midiPtr, this.midiCap);
    if (count > 0) {
      const events = [];
      const bytes = m.HEAPU8.subarray(this.midiPtr, this.midiPtr + count * 4);

      for (let i = 0; i < count; i++) {
        const len = bytes[i * 4];
        const event = [];
        for (let j = 0; j < len; j++) event.push(bytes[i * 4 + 1 + j]);
        events.push(event);
      }
      this.post({ type: "midiOut", events });
    }
    return true;
  }
}

registerProcessor("petcore-processor", PetcoreProcessor);
