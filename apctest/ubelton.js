/*
 * Ubelton JS/WASM API for browsers and Node.js.
 * Browser: load ubelton_wasm.js and ubelton.js, then Ubelton.create().
 * Node: require("./build-wasm/ubelton.js"), then Ubelton.create().
 * UbeltonWebMidi connects an APC over browser Web MIDI.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.UbeltonLib = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const INPUT_TYPES = [
    'PAD_PRESS', 'PAD_RELEASE', 'BUTTON_PRESS', 'BUTTON_RELEASE',
    'FADER_MOVE', 'UNKNOWN'
  ];
  const LED_BEHAVIOUR = {
    SOLID_10: 0, SOLID_25: 1, SOLID_50: 2, SOLID_65: 3, SOLID_75: 4,
    SOLID_90: 5, SOLID_100: 6, PULSE_1_16: 7, PULSE_1_8: 8, PULSE_1_4: 9,
    PULSE_1_2: 10, BLINK_1_24: 11, BLINK_1_16: 12, BLINK_1_8: 13,
    BLINK_1_4: 14, BLINK_1_2: 15
  };
  const BUTTON_LED = { OFF: 0, ON: 1, BLINK: 2 };
  const COLORS = {
    BLACK: 0, DARK_GREY: 1, GREY: 2, WHITE: 3, RED: 5, ORANGE: 9,
    YELLOW: 13, LIME: 17, GREEN: 21, SPRING: 29, CYAN: 37, SKY: 41,
    BLUE: 45, VIOLET: 49, MAGENTA: 53, PINK: 57, INFRARED: 60,
    AMBER: 96, DEEP_GREEN: 102
  };
  const BUTTON_NOTES = {
    TRACK_1: 0x64, TRACK_2: 0x65, TRACK_3: 0x66, TRACK_4: 0x67,
    TRACK_5: 0x68, TRACK_6: 0x69, TRACK_7: 0x6A, TRACK_8: 0x6B,
    SCENE_1: 0x70, SCENE_2: 0x71, SCENE_3: 0x72, SCENE_4: 0x73,
    SCENE_5: 0x74, SCENE_6: 0x75, SCENE_7: 0x76, SCENE_8: 0x77,
    SHIFT: 0x7A
  };

  class Ubelton {
    constructor(module) {
      this.module = module;
      this.COLORS = COLORS;
      this.LED_BEHAVIOUR = LED_BEHAVIOUR;
      this.BUTTON_LED = BUTTON_LED;
      this.BUTTON_NOTES = BUTTON_NOTES;
      this._scratch = module._malloc(4096);
      this._out = this._scratch + 2048;
      // Use fresh HEAPU8 every time: growing memory can detach old views.
      this._u8 = () => this.module.HEAPU8;
      this._i32 = () => this.module.HEAP32;
    }

    static async create(moduleOrFactory, options) {
      let mod = moduleOrFactory;
      if (!mod) {
        const root = typeof globalThis !== 'undefined' ? globalThis : null;
        if (typeof createUbeltonModule === 'function') mod = createUbeltonModule;
        else if (root && typeof root.createUbeltonModule === 'function') mod = root.createUbeltonModule;
        else if (typeof require === 'function') mod = require('./ubelton_wasm.js');
      }
      if (!mod) throw new Error('ubelton_wasm.js is not loaded (serve build-wasm/ or wasm/ over HTTP)');
      if (typeof mod === 'function') mod = await mod(options || {});
      return new Ubelton(mod);
    }

    _bytes(ptr, len) {
      return new Uint8Array(this._u8().subarray(ptr, ptr + len)).slice();
    }

    parseMidi(bytes) {
      if (!bytes || bytes.length < 3) return null;
      const len = Math.min(bytes.length, 1024);
      this._u8().set(bytes, this._scratch);
      const ok = this.module._ubelton_wasm_parse_midi(this._scratch, len, this._out);
      if (!ok) {
        return { type: INPUT_TYPES.length - 1, typeName: 'UNKNOWN', index: -1,
                 value: 0, channel: 0, raw: 0 };
      }
      const o = this._i32().subarray(this._out >> 2, (this._out >> 2) + 5);
      const ev = {
        type: o[0], typeName: INPUT_TYPES[o[0]] || 'UNKNOWN',
        index: o[1], value: o[2], channel: o[3], raw: o[4]
      };
      ev.isPad = ev.type === 0 || ev.type === 1;
      ev.isButton = ev.type === 2 || ev.type === 3;
      ev.isFader = ev.type === 4;
      ev.pressed = ev.type === 0 || ev.type === 2;
      return ev;
    }

    parseIntroResponse(bytes) {
      this._u8().set(bytes, this._scratch);
      if (!this.module._ubelton_wasm_parse_intro_response(this._scratch, bytes.length, this._out))
        return null;
      return Array.from(this._bytes(this._out, 9));
    }

    parseDeviceInquiry(bytes) {
      this._u8().set(bytes, this._scratch);
      if (!this.module._ubelton_wasm_parse_device_inquiry(this._scratch, bytes.length, this._out))
        return null;
      const b = this._bytes(this._out, 28);
      return {
        channel: b[0], manufacturer: b[1], product: b[2],
        version: Array.from(b.subarray(3, 7)), deviceId: b[7],
        serial: Array.from(b.subarray(8, 12)),
        manufacturing: Array.from(b.subarray(12, 28))
      };
    }

    padLed(pad, color, behaviour = LED_BEHAVIOUR.SOLID_100) {
      const n = this.module._ubelton_wasm_pad_led(pad, color, behaviour, this._out);
      return n > 0 ? this._bytes(this._out, n) : null;
    }

    padColor(pad, color) {
      const n = this.module._ubelton_wasm_pad_color(pad, color, this._out);
      return n > 0 ? this._bytes(this._out, n) : null;
    }

    padOff(pad) {
      const n = this.module._ubelton_wasm_pad_off(pad, this._out);
      return n > 0 ? this._bytes(this._out, n) : null;
    }

    buttonLed(note, state = BUTTON_LED.ON) {
      const n = this.module._ubelton_wasm_button_led(note, state, this._out);
      return n > 0 ? this._bytes(this._out, n) : null;
    }

    clearSteps() { return this.module._ubelton_wasm_clear_steps(); }

    clearStep(step) {
      const n = this.module._ubelton_wasm_clear_step(step, this._out);
      return n > 0 ? this._bytes(this._out, n) : null;
    }

    padRgbSysex(pad, r, g, b) {
      const n = this.module._ubelton_wasm_pad_rgb_sysex(pad, r, g, b, this._out);
      return n > 0 ? this._bytes(this._out, n) : null;
    }

    padRangeRgbSysex(startPad, endPad, r, g, b) {
      const n = this.module._ubelton_wasm_pad_range_rgb_sysex(
        startPad, endPad, r, g, b, this._out);
      return n > 0 ? this._bytes(this._out, n) : null;
    }

    rgbSysexZones(zones) {
      if (!zones || !zones.length) return null;
      const packed = new Uint8Array(zones.length * 5);
      zones.forEach((z, i) => {
        packed[i * 5] = z.startPad ?? z.start ?? 0;
        packed[i * 5 + 1] = z.endPad ?? z.end ?? packed[i * 5];
        packed[i * 5 + 2] = z.r ?? 0;
        packed[i * 5 + 3] = z.g ?? 0;
        packed[i * 5 + 4] = z.b ?? 0;
      });
      this._u8().set(packed, this._scratch);
      const n = this.module._ubelton_wasm_rgb_sysex_zones(this._scratch, zones.length, this._out);
      return n > 0 ? this._bytes(this._out, n) : null;
    }

    deviceInquiry() {
      const n = this.module._ubelton_wasm_device_inquiry(this._out);
      return n > 0 ? this._bytes(this._out, n) : null;
    }

    introduction(versionHigh = 0, versionLow = 1, bugfix = 0) {
      const n = this.module._ubelton_wasm_introduction(
        versionHigh, versionLow, bugfix, this._out);
      return n > 0 ? this._bytes(this._out, n) : null;
    }

    paletteNearest(r, g, b) {
      return this.module._ubelton_wasm_palette_nearest(r, g, b);
    }

    paletteGet(index) {
      this.module._ubelton_wasm_palette_get(index, this._out);
      const b = this._bytes(this._out, 3);
      return { r: b[0], g: b[1], b: b[2] };
    }

    createState() { return new UbeltonState(this); }
  }

  class UbeltonState {
    constructor(lib) {
      this.lib = lib;
      this.module = lib.module;
      this.ptr = this.module._ubelton_state_create();
      if (!this.ptr) throw new Error('ubelton_state_create failed');
      this.padCallback = null;
      this.buttonCallback = null;
      this.faderCallback = null;
    }

    destroy() {
      if (this.ptr) {
        this.module._ubelton_state_destroy(this.ptr);
        this.ptr = 0;
      }
    }

    setPadCallback(fn) { this.padCallback = fn; return this; }
    setButtonCallback(fn) { this.buttonCallback = fn; return this; }
    setFaderCallback(fn) { this.faderCallback = fn; return this; }

    processMidi(bytes) {
      if (!this.ptr || !bytes || bytes.length < 3) return null;
      const ev = this.lib.parseMidi(bytes);
      if (!ev) return null;
      // Keep bytes in scratch for the C state API, then dispatch JS callbacks.
      this.lib._u8().set(bytes, this.lib._scratch);
      this.module._ubelton_state_process_midi(this.ptr, this.lib._scratch, bytes.length);
      if (ev.isPad && this.padCallback)
        this.padCallback(ev.index, ev.pressed, ev.value, ev);
      else if (ev.isButton && this.buttonCallback)
        this.buttonCallback(ev.index, ev.pressed, ev);
      else if (ev.isFader && this.faderCallback)
        this.faderCallback(ev.index, ev.value, ev);
      return ev;
    }

    processIntroResponse(bytes) {
      if (!this.ptr) return false;
      const before = [];
      for (let i = 0; i < 9; i++) before.push(this.getFaderValue(i));
      this.lib._u8().set(bytes, this.lib._scratch);
      const ok = this.module._ubelton_state_process_intro_response(
        this.ptr, this.lib._scratch, bytes.length);
      if (ok && this.faderCallback) {
        for (let i = 0; i < 9; i++) {
          const now = this.getFaderValue(i);
          if (now !== before[i]) this.faderCallback(i, now, null);
        }
      }
      return !!ok;
    }

    isPadPressed(pad) { return !!this.module._ubelton_state_is_pad_pressed(this.ptr, pad); }
    getPadVelocity(pad) { return this.module._ubelton_state_get_pad_velocity(this.ptr, pad); }
    isButtonPressed(note) { return !!this.module._ubelton_state_is_button_pressed(this.ptr, note); }
    isShiftPressed() { return !!this.module._ubelton_state_is_shift_pressed(this.ptr); }
    getFaderValue(fader) { return this.module._ubelton_state_get_fader_value(this.ptr, fader); }

    setPadColor(pad, color) { this.module._ubelton_state_set_pad_color(this.ptr, pad, color); return this; }
    setPadLed(pad, color, behaviour) {
      this.module._ubelton_state_set_pad_led(this.ptr, pad, color, behaviour); return this;
    }
    setPadRgb(pad, r, g, b) {
      this.module._ubelton_state_set_pad_rgb(this.ptr, pad, r, g, b); return this;
    }
    getPadColor(pad) { return this.module._ubelton_state_get_pad_color(this.ptr, pad); }
    getPadBehavior(pad) { return this.module._ubelton_state_get_pad_behavior(this.ptr, pad); }
    getPadRgb(pad) {
      this.module._ubelton_state_get_pad_rgb(this.ptr, pad, this.lib._out, this.lib._out + 1, this.lib._out + 2);
      const b = this.lib._bytes(this.lib._out, 3);
      return { r: b[0], g: b[1], b: b[2] };
    }
    isPadLedDirty(pad) { return !!this.module._ubelton_state_is_pad_led_dirty(this.ptr, pad); }
    clearPadLedDirty(pad) { this.module._ubelton_state_clear_pad_led_dirty(this.ptr, pad); return this; }
    clearAllPads() { this.module._ubelton_state_clear_all_pads(this.ptr); return this; }

    setButtonLed(note, state) { this.module._ubelton_state_set_button_led(this.ptr, note, state); return this; }
    getButtonLed(note) { return this.module._ubelton_state_get_button_led(this.ptr, note); }
    isButtonLedDirty(note) { return !!this.module._ubelton_state_is_button_led_dirty(this.ptr, note); }
    clearButtonLedDirty(note) { this.module._ubelton_state_clear_button_led_dirty(this.ptr, note); return this; }

    setSyncInterval(ms) { this.module._ubelton_state_set_sync_interval(this.ptr, ms); return this; }
    needsSync() { return !!this.module._ubelton_state_needs_sync(this.ptr); }
    markSynced() { this.module._ubelton_state_mark_synced(this.ptr); return this; }

    /** Send all dirty pad/button LED messages via sendFn(Uint8Array). */
    flush(sendFn) {
      if (!this.ptr || !sendFn) return 0;
      let count = 0;
      for (let pad = 0; pad < 64; pad++) {
        if (!this.isPadLedDirty(pad)) continue;
        const msg = this.lib.padLed(pad, this.getPadColor(pad), this.getPadBehavior(pad));
        if (msg) { sendFn(msg); count++; }
        this.clearPadLedDirty(pad);
      }
      const notes = [];
      for (let n = 0x64; n <= 0x6B; n++) notes.push(n);
      for (let n = 0x70; n <= 0x77; n++) notes.push(n);
      for (const note of notes) {
        if (!this.isButtonLedDirty(note)) continue;
        const msg = this.lib.buttonLed(note, this.getButtonLed(note));
        if (msg) { sendFn(msg); count++; }
        this.clearButtonLedDirty(note);
      }
      return count;
    }
  }

  /** Browser Web MIDI helper: attach an APC mini mkII. */
  class UbeltonWebMidi {
    constructor(lib, access, input, output, state) {
      this.lib = lib;
      this.access = access;
      this.input = input;
      this.output = output;
      this.state = state;
      this._onMessage = (e) => {
        if (e.data) this.state.processMidi(Array.from(e.data));
      };
      this.input.onmidimessage = this._onMessage;
    }

    static findPair(access) {
      const ins = Array.from(access.inputs.values());
      const outs = Array.from(access.outputs.values());
      const named = (p) => /apc\s*mini/i.test(p.name || '');
      const outsApc = outs.filter(named);
      outsApc.sort((a, b) => (/control/i.test(b.name || '') ? 1 : 0) -
                            (/control/i.test(a.name || '') ? 1 : 0));
      for (const out of outsApc) {
        const inp = ins.find(p => p.name === out.name) ||
                    ins.find(p => named(p) && p.id === out.id) ||
                    ins.find(named);
        if (inp) return { input: inp, output: out };
      }
      return null;
    }

    static async connect(lib, access) {
      if (!access) {
        if (!navigator.requestMIDIAccess)
          throw new Error('WebMIDI unavailable');
        access = await navigator.requestMIDIAccess({ sysex: true });
      }
      const pair = UbeltonWebMidi.findPair(access);
      if (!pair) throw new Error('no APC mini mkII MIDI port found');
      if (typeof pair.output.open === 'function') {
        try { await pair.output.open(); } catch (_) {}
      }
      const state = lib.createState();
      return new UbeltonWebMidi(lib, access, pair.input, pair.output, state);
    }

    send(bytes) {
      if (bytes && this.output) this.output.send(new Uint8Array(bytes));
    }
    flush() { return this.state.flush((msg) => this.send(msg)); }
    introduction(vh = 0, vl = 1, bug = 0) {
      this.send(this.lib.introduction(vh, vl, bug));
    }
    close() {
      if (this.input) this.input.onmidimessage = null;
      this.state.destroy();
    }
  }

  const U = { Ubelton, UbeltonState, UbeltonWebMidi,
              INPUT_TYPES, LED_BEHAVIOUR, BUTTON_LED, COLORS, BUTTON_NOTES };
  U.create = (moduleOrFactory, options) => Ubelton.create(moduleOrFactory, options);
  return U;
});
