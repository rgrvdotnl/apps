/* Core SDK2 SysEx client for KORG logue devices (NTS-1 mkII, NTS-3, ...).
 * No DOM and no I/O: a transport supplies MIDI, and this module supplies the
 * protocol, slot scan, upload and placement.
 *
 *   { ports() -> { outputs: [{ id, name, send(bytes) }],
 *                  inputs:  [{ id, name, onmidimessage }] },
 *     onchange(cb) -> unsubscribe }
 */

/* ------------------------------------------------------------------ SysEx */

export const KORG = 0x42;

/* Module ids from the SDK's k_unit_module_* enum; slot counts from the
 * platform READMEs. */
export const MODULES = {
  osc:       { id: 4, slots: 16 },
  modfx:     { id: 1, slots: 16 },
  delfx:     { id: 2, slots: 8  },
  revfx:     { id: 3, slots: 8  },
  genericfx: { id: 7, slots: 50 },
};
export const MODULE_BY_ID = {};
for (const [name, m] of Object.entries(MODULES)) MODULE_BY_ID[m.id] = name;

/* Platform half of the target field (k_unit_target_*). */
export const PLATFORMS = {
  1: 'prologue', 2: 'minilogue xd', 3: 'NTS-1 mkI', 4: 'drumlogue',
  5: 'NTS-1 mkII', 6: 'NTS-3', 7: 'microKORG2',
};

/* Message ids, from the NTS-1 mkII MIDI implementation */
export const MSG = {
  GLOBAL_DATA_DUMP_REQUEST: 0x0E,
  USER_MODULE_INFO_REQUEST: 0x18,
  USER_SLOT_STATUS_REQUEST: 0x19,
  CLEAR_USER_SLOT:          0x1B,
  USER_MODULE_INFO:         0x48,
  USER_SLOT_STATUS:         0x49,
  USER_SLOT_DATA:           0x4A,
  GLOBAL_DATA_DUMP:         0x51,
};
export const STATUS = {
  0x23: 'operation completed',
  0x24: 'operation error',
  0x26: 'data format error',
  0x27: 'user data size error',
  0x28: 'user data CRC error',
  0x29: 'unit is built for a different platform',
  0x2A: 'unit was built against a different API version',
  0x2B: 'unit is too large to load',
  0x2C: 'unknown module',
  0x2D: 'unknown slot',
  0x2E: 'bad unit format',
  0x2F: 'device internal error',
};

/* One UserSlotData message is 4096 bytes including framing, so a packet carries
 * 3573 host bytes (7-bit packing expands 3573 to 4084). */
export const MAX_HOST_DATA_SIZE = 3573;

/* Fixed part of unit_header: six uint32 words, a 20-byte name, two reserved
 * words and the parameter count. Parameters follow at 0x38. */
export const UNIT_HEADER_SIZE = 0x38;
/* One parameter descriptor: four int16, type and fraction bytes, then a 22-byte
 * name. The declared header size must leave room for the declared count. */
export const UNIT_PARAM_SIZE = 32;

/* Port names of the two NTS devices; a hint for which to ask first, never a
 * substitute for the SDK2 probe. */
export const DEVICE_HINTS = [
  { label: 'NTS-1 mkII', pattern: /NTS-1 digital kit mkII/i },
  { label: 'NTS-3', pattern: /NTS-3 kaoss pad kit/i },
];

export function deviceHint(name) {
  const text = String(name || '');
  return DEVICE_HINTS.find((hint) => hint.pattern.test(text)) || null;
}

/* ----------------------------------------------------------------- errors */

/* Every failure carries a machine-readable `code`. */
export class LogueError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'LogueError';
    this.code = code;
    if (details) Object.assign(this, details);
  }
}

/* ---------------------------------------------------------------- helpers */

export function hex(value, digits) {
  return '0x' + value.toString(16).padStart(digits, '0');
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/* Host 8-bit data to KORG's 7-bit MIDI packing: groups of seven bytes, each
 * preceded by the byte holding their high bits. */
export function hostToMidi(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i += 7) {
    const n = Math.min(7, bytes.length - i);
    let msb = 0;
    const body = new Array(n);
    for (let b = 0; b < n; b++) {
      const v = bytes[i + b];
      if (v & 0x80) msb |= 1 << b;
      body[b] = v & 0x7F;
    }
    out.push(msb, ...body);
  }
  return out;
}

export function midiToHost(data) {
  const out = [];
  for (let i = 0; i < data.length; i += 8) {
    const msb = data[i];
    for (let b = 0; b < 7 && i + 1 + b < data.length; b++) {
      out.push((data[i + 1 + b] & 0x7F) | (((msb >> b) & 1) << 7));
    }
  }
  return out;
}

export function ascii(bytes) {
  let s = '';
  for (const b of bytes) { if (b === 0) break; if (b >= 0x20 && b < 0x7F) s += String.fromCharCode(b); }
  return s;
}

/* A browser names a port "<device>:<jack>"; the device groups its jacks by the
 * part before the colon. A transport with other names can set `group`. */
export function deviceName(port) {
  const name = String((port && port.name) || '');
  /* A transport that names ports differently sets its own grouping. */
  if (port && port.group) return String(port.group);
  return name.split(':')[0].trim() || name;
}

/* Uint8Array over a Buffer, typed array, DataView, ArrayBuffer or plain array. */
export function toBytes(input) {
  if (!input) return new Uint8Array(0);
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return Uint8Array.from(input);
}

export function statusText(code) {
  return STATUS[code] || hex(code, 2);
}

/* ------------------------------------------- NTS-1 mkII Global settings */

/* Stock KORG NTS-1 mkII MIDI Implementation v1.00, TABLE 1: the 32-byte GLOB
 * block travels in a Global Data Dump (SysEx 0x51) as 37 packed 7-bit bytes.
 * Offsets 4..18 are the 15 settings below; the rest is kept as read. */
const GLOBAL_BLOCK_SIZE = 32;
const GLOBAL_WIRE_SIZE = 37;
const GLOBAL_FIELD_FIRST = 4;
const ON_OFF = ['Off', 'On'];

export const GLOBAL_SETTINGS = [
  { id: 0, key: 'audio-route', name: 'Audio input route',
    aliases: ['audio-input-route', 'input-route', 'route'],
    options: ['OSC mod', 'Before Filter', 'Before EG', 'Before Mod',
              'Before Delay', 'Before Reverb', 'Before Master', 'After Master'] },
  { id: 1, key: 'cut-route', name: 'Cut route when used by OSC',
    aliases: ['cut-audio-route'], options: ON_OFF, boolean: true },
  { id: 2, key: 'gain', name: 'Audio input gain',
    aliases: ['input-gain'], kind: 'gain',
    options: [-85, -36, -24, -18, -12, -9, -6, -3, -2, -1, 0, 1, 2, 3, 6, 9]
      .map((v) => (v > 0 ? '+' : '') + v + ' dB') },
  { id: 3, key: 'format', name: 'Audio input format',
    aliases: ['input-format'], options: ['Stereo', 'Mono'] },
  { id: 4, key: 'out-polarity', name: 'Sync OUT polarity',
    aliases: ['sync-out-polarity'], options: ['Positive', 'Negative'] },
  { id: 5, key: 'in-polarity', name: 'Sync IN polarity',
    aliases: ['sync-in-polarity'], options: ['Positive', 'Negative'] },
  { id: 6, key: 'bpm-range', name: 'BPM range',
    aliases: ['tempo-range'], options: ['56-240', '10-600'] },
  { id: 7, key: 'midi-clock', name: 'MIDI clock',
    aliases: ['clock'], options: ['Internal', 'Auto'] },
  { id: 8, key: 'midi-rx', name: 'MIDI RX short messages',
    aliases: ['rx', 'midi-receive'], options: ON_OFF, boolean: true },
  { id: 9, key: 'nrpn', name: 'NRPN', options: ON_OFF, boolean: true },
  { id: 10, key: 'midi-route', name: 'MIDI route',
    aliases: ['midi-ports'], options: ['USB + MIDI', 'USB'] },
  { id: 11, key: 'midi-channel', name: 'MIDI channel',
    aliases: ['channel'], kind: 'channel',
    options: Array.from({ length: 16 }, (_, i) => String(i + 1)) },
  { id: 12, key: 'sync-steps', name: 'Steps per SYNC pulse',
    aliases: ['steps-per-sync'], options: ['2', '1'] },
  { id: 13, key: 'legato', name: 'EG legato',
    aliases: ['eg-legato'], options: ON_OFF, boolean: true },
  { id: 14, key: 'auto-power-off', name: 'Auto power off',
    aliases: ['power-off'], options: ON_OFF, boolean: true },
];

export const GLOBAL_FIELD_COUNT = GLOBAL_SETTINGS.length;

function token(text) {
  return String(text).trim().toLowerCase()
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s*\+\s*/g, '+')
    .replace(/[_\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/[^a-z0-9+.-]/g, '');
}

export function findGlobalSetting(name) {
  const wanted = token(name);
  const setting = GLOBAL_SETTINGS.find((item) =>
    token(item.key) === wanted ||
    token(item.name) === wanted ||
    (item.aliases || []).some((alias) => token(alias) === wanted));
  if (!setting) {
    throw new LogueError('bad-global',
      'No such global setting "' + name + '". Settings: ' +
      GLOBAL_SETTINGS.map((item) => item.key).join(', ') + '.');
  }
  return setting;
}

export function formatGlobalValue(setting, stored) {
  return setting.options[stored] === undefined ? null : setting.options[stored];
}

/* Parse a command-line value to the stored option index. */
export function parseGlobalValue(setting, text) {
  const raw = String(text).trim();
  const wants = setting.key + ' wants ';
  if (setting.boolean) {
    const value = token(raw);
    if (['on', 'true', 'yes', '1', 'enable', 'enabled'].includes(value)) return 1;
    if (['off', 'false', 'no', '0', 'disable', 'disabled'].includes(value)) return 0;
    throw new LogueError('bad-global-value', wants + 'on or off, not "' + raw + '".');
  }
  if (setting.kind === 'channel') {
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1 || value > 16) {
      throw new LogueError('bad-global-value', wants + 'a MIDI channel 1..16, not "' + raw + '".');
    }
    return value - 1;
  }
  if (setting.kind === 'gain') {
    const value = Number(raw.replace(/\s*db$/i, '').replace(/^\+/, ''));
    const index = setting.options.findIndex((option) =>
      Number(option.replace(/\s*db$/i, '').replace(/^\+/, '')) === value);
    if (!Number.isFinite(value) || index < 0) {
      throw new LogueError('bad-global-value',
        wants + 'one of ' + setting.options.join(', ') + ', not "' + raw + '".');
    }
    return index;
  }
  const wanted = token(raw);
  let index = setting.options.findIndex((option) => token(option) === wanted);
  if (index < 0 && /^\d+$/.test(wanted)) {
    index = Number(wanted);
    if (index < 0 || index >= setting.options.length) index = -1;
  }
  if (index < 0) {
    throw new LogueError('bad-global-value',
      wants + 'one of ' + setting.options.join(', ') + ', not "' + raw + '".');
  }
  return index;
}

/* A unit file is an ELF with the header in .unit_header; a device reports the
 * header struct alone. Try the struct first, then the section. */
export function readUnitHeader(bytes) {
  const direct = parseUnitHeader(bytes, 0);
  if (direct) return direct;
  const section = sectionOffset(bytes, '.unit_header');
  return section === -1 ? null : parseUnitHeader(bytes, section);
}

export function parseUnitHeader(bytes, offset) {
  if (offset < 0 || bytes.length - offset < UNIT_HEADER_SIZE) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, bytes.length - offset);
  const headerSize = view.getUint32(0, true);
  const target = view.getUint32(4, true) & 0xFFFF;
  const platformId = target >> 8;
  const moduleId = target & 0xFF;
  /* The declared size and module/platform must be plausible. */
  if (headerSize < UNIT_HEADER_SIZE || headerSize % 4 !== 0 || headerSize > bytes.length - offset) return null;
  if (!MODULE_BY_ID[moduleId] || !PLATFORMS[platformId]) return null;
  /* The descriptors must fit the declared header size. */
  const numParams = view.getUint32(0x34, true);
  if (numParams > (headerSize - UNIT_HEADER_SIZE) / UNIT_PARAM_SIZE) return null;
  return {
    headerSize, target, moduleId, platformId,
    api: view.getUint32(8, true),
    devId: view.getUint32(12, true),
    unitId: view.getUint32(16, true),
    version: view.getUint32(20, true),
    name: ascii(bytes.subarray(offset + 0x18, offset + 0x18 + 20)),
    numParams,
  };
}

/* Offset of a named section in a little-endian ELF32, or -1. */
export function sectionOffset(bytes, wanted) {
  if (bytes.length < 0x34) return -1;
  if (bytes[0] !== 0x7F || bytes[1] !== 0x45 || bytes[2] !== 0x4C || bytes[3] !== 0x46) return -1;
  if (bytes[4] !== 1 || bytes[5] !== 1) return -1;             // ELF32, little-endian
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const table = view.getUint32(0x20, true);
  const entrySize = view.getUint16(0x2E, true);
  const count = view.getUint16(0x30, true);
  const names = view.getUint16(0x32, true);
  if (!entrySize || table + count * entrySize > bytes.length || names >= count) return -1;

  const strings = table + names * entrySize;
  const stringsAt = view.getUint32(strings + 16, true);
  const stringsEnd = stringsAt + view.getUint32(strings + 20, true);
  if (stringsEnd > bytes.length) return -1;

  for (let i = 0; i < count; i++) {
    const entry = table + i * entrySize;
    const nameAt = stringsAt + view.getUint32(entry, true);
    if (nameAt >= stringsEnd) continue;
    let name = '';
    for (let c = nameAt; c < stringsEnd && bytes[c] !== 0; c++) name += String.fromCharCode(bytes[c]);
    if (name === wanted) return view.getUint32(entry + 16, true);
  }
  return -1;
}

export function describe(header) {
  const platform = PLATFORMS[header.platformId] || hex(header.platformId, 2);
  const module = MODULE_BY_ID[header.moduleId] || hex(header.moduleId, 2);
  return header.name + '  [' + platform + ' ' + module +
    ', dev ' + hex(header.devId, 8) + ' unit ' + hex(header.unitId, 8) +
    ', v' + ((header.version >> 16) & 0xFF) + '.' + ((header.version >> 8) & 0xFF) + '.' + (header.version & 0xFF) +
    /* The header size already includes the parameter descriptors. */
    ', ' + header.numParams + ' params, ' + header.headerSize + 'B header]';
}

/* A unit travels behind an 8-byte frame: little-endian length and the CRC32 of
 * the unit bytes. */
export function packUnit(bytes) {
  const host = new Uint8Array(8 + bytes.length);
  const view = new DataView(host.buffer);
  const crc = crc32(bytes);
  view.setUint32(0, bytes.length, true);
  view.setUint32(4, crc, true);
  host.set(bytes, 8);
  return { host, length: bytes.length, crc };
}

/* Read a unit from a File or plain bytes and identify it from its header. */
export async function readUnit(source, name) {
  let label = name;
  let contents = source;
  if (source && typeof source.arrayBuffer === 'function') {          // File / Blob
    label = label || source.name;
    contents = await source.arrayBuffer();
  }
  const bytes = toBytes(contents);
  const header = readUnitHeader(bytes);
  if (!header) {
    throw new LogueError('bad-file',
      'No unit header in ' + (label || 'that file') + ' -- is it a .nts1mkiiunit or .nts3unit?');
  }
  return { name: label || header.name, bytes, header };
}

/* Which module bank a unit belongs in, from the unit's own header. */
export function moduleOf(header) {
  const module = MODULE_BY_ID[header && header.moduleId];
  if (!module) {
    throw new LogueError('bad-file', 'That unit is for module id ' +
      hex((header && header.moduleId) || 0, 2) + ', which is not a logue user module.');
  }
  return module;
}

export function platformOf(header) {
  return PLATFORMS[header && header.platformId] || null;
}

/* Every SDK2 answer is prefixed with the same header the request was. */
function isSdk2(data, family) {
  return data.length >= 8 && family !== null &&
         data[1] === KORG && data[2] === 0x30 && data[3] === 0x00 && data[4] === 0x01 && data[5] === family;
}

/* [F0, 42, 30, 00, 01, family, id, ...payload, F7] -> id and payload. */
export function payloadOf(data, family) {
  if (!isSdk2(data, family)) return null;
  return { id: data[6], payload: data.slice(7, data.length - 1) };
}

/* A completion or error is an answer, not a timeout. */
export const isStatusReply = (family) => (d) => isSdk2(d, family) && d[6] >= 0x23 && d[6] <= 0x2F;

/* ----------------------------------------------------------------- probes */

/* Identity first; some units answer KORG's search instead. */
export const isIdentityReply = (d) => d.length > 8 && d[1] === 0x7E && d[3] === 0x06 && d[4] === 0x02;
export const isSearchReply = (d) => d.length > 8 && d[1] === KORG && d[2] === 0x50 && d[3] === 0x01;

/* ------------------------------------------------------------------ class */

/* Per-answer timeouts in milliseconds; the read-back after an upload gets
 * longer than a scan slot. */
export const DEFAULT_TIMEOUTS = {
  inquire:    1500,   // identity or search probe on a pair already known good
  probe:       600,   // ...and on one of the other candidates
  moduleInfo: 2000,
  slot:       2000,
  clear:      3000,
  packet:     8000,
  verify:     6000,
  global:     2000,   // Global Data Dump request or write (ACK/NAK)
  globalProbe: 250,   // one channel attempt while finding the Global channel
};

export class Logue {
  /* `access` is the transport; `log(text, cls)` is progress, and `onStatus`
   * receives connection-state changes for a page to render. */
  constructor({ access, log = () => {}, onStatus = () => {}, autoRelocate = true, autoFind = true, timeouts = {} } = {}) {
    if (!access) throw new LogueError('no-access', 'A transport is required.');
    this.access = access;
    this.log = log;
    this.onStatus = onStatus;
    this.autoFind = autoFind;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
    this.family = null;      // device family id, learned from the inquiry reply
    this.wanted = null;      // the device the user picked, when they picked one
    this.current = null;     // { outId, inputId } the conversation is on
    this.pending = null;     // { resolve, reject, timer } for the reply in flight
    this.reader = null;      // the input whose onmidimessage is the current reader
    this.relocating = null;

    /* A port change invalidates the learned family id, which is in every
     * request header. Re-locate the device, coalescing replug events. */
    this.access.onchange(() => {
      this.family = null;
      this.onStatus('ports-changed');
      this.log('MIDI ports changed; looking for the device again.');
      if (!autoRelocate) return;
      clearTimeout(this.relocating);
      this.relocating = setTimeout(() => { this.findDevice().catch(() => {}); }, 400);
    });
  }

  get connected() {
    return this.selectedPair() !== null;
  }

  /* The devices on offer: one entry per device with both its jacks. Pairing
   * every output with every input would list combinations that are not a
   * device. */
  listDevices() {
    const { outputs, inputs } = this.access.ports();
    const byName = new Map();
    const entry = (port) => {
      const name = deviceName(port);
      let found = byName.get(name);
      if (!found) byName.set(name, found = { name, outs: [], ins: [] });
      return found;
    };
    for (const out of outputs) entry(out).outs.push(out);
    for (const input of inputs) entry(input).ins.push(input);
    /* only a device that has both can be talked to at all */
    return Array.from(byName.values()).filter((d) => d.outs.length && d.ins.length);
  }

  /* The current pair, or null when it has no ports behind it. Does not throw:
   * a search starts before a pair has to make sense. */
  selectedPair() {
    if (!this.access || !this.current) return null;
    const { outputs, inputs } = this.access.ports();
    const out = outputs.find((o) => o.id === this.current.outId);
    const input = inputs.find((i) => i.id === this.current.inputId);
    return out && input ? { out, input } : null;
  }

  /* The pair to talk on, or an explicitly chosen candidate (probing must not
   * disturb the pair in use). */
  openPorts(chosen) {
    const pair = chosen || this.selectedPair();
    if (!pair) throw new LogueError('no-device', 'No MIDI device selected. Connect first.');
    return { out: pair.out, input: pair.input };
  }

  /* Send one message and resolve with the matching reply.
   *
   * `expect` is required: a late reply must not satisfy the next request. Long
   * SysEx may arrive in pieces, so bytes are collected until F7; realtime
   * bytes are skipped. One request is in flight at a time. */
  send(message, timeoutMs, expect, ports) {
    const { out, input } = this.openPorts(ports);
    /* The reader must stay on the jack in use. */
    if (this.reader && this.reader !== input) this.reader.onmidimessage = null;
    this.reader = input;
    return new Promise((resolve, reject) => {
      if (this.pending) {
        clearTimeout(this.pending.timer);
        this.pending.reject(new Error('superseded by a newer request'));
      }
      /* Count messages that arrive while waiting for another; the count says a
       * late reply exists without filling the log. */
      let strays = 0;
      const done = (settle, value) => {
        if (strays) this.log('  ' + strays + ' other message' + (strays === 1 ? '' : 's') +
                             ' arrived while waiting, so a reply may be coming in late.');
        settle(value);
      };
      const timer = setTimeout(() => {
        this.pending = null;
        done(reject, new LogueError('no-reply', 'no reply after ' + ((timeoutMs || 5000) / 1000) + 's'));
      }, timeoutMs || 5000);
      this.pending = { resolve: (m) => done(resolve, m), reject, timer };
      const received = [];                // the message being put back together
      input.onmidimessage = (event) => {
        for (const byte of event.data) {
          if (byte >= 0xF8) continue;     // clock, start/stop, active sensing, reset
          if (byte === 0xF0) { received.length = 0; received.push(byte); continue; }
          if (!received.length) continue; // the tail of a message this reader joined late
          received.push(byte);
          if (byte !== 0xF7) continue;
          const message = Uint8Array.from(received);
          received.length = 0;
          if (expect && !expect(message)) {
            if (this.pending) this.log('ignored a stray ' + hex(message[1], 2) + ' ' + hex(message[2] || 0, 2) + ' message');
            continue;
          }
          if (!this.pending) continue;
          const slot = this.pending;
          this.pending = null;
          clearTimeout(slot.timer);
          slot.resolve(message);
          return;
        }
      };
      out.send(message);
    });
  }

  /* Common SDK2 header: F0 42 30 00 01 <family>. */
  header() {
    if (this.family === null) throw new LogueError('no-device', 'Not inquired yet.');
    return [KORG, 0x30, 0x00, 0x01, this.family];
  }

  /* Ask one pair whether it speaks SDK2. A device's own jacks are tried in
   * combination; pairings across two devices are never tried. */
  async probe(timeoutMs, ports) {
    const requests = [
      [[0xF0, 0x7E, 0x00, 0x06, 0x01, 0xF7], isIdentityReply],   // identity request
      [[0xF0, KORG, 0x50, 0x00, 0x55, 0xF7], isSearchReply],     // search device
    ];
    for (const [request, matches] of requests) {
      let reply;
      try {
        reply = await this.send(request, timeoutMs, matches, ports);
      } catch (e) {
        continue;
      }
      /* Identity replies carry the KORG id one byte further along; both put the
       * family id low byte at [6]. */
      const identity = reply[1] === 0x7E;
      if ((identity ? reply[5] : reply[1]) !== KORG || reply[6] > 0x7F) continue;
      return {
        family: reply[6],
        major: (reply[13] << 7) | reply[12],
        minor: (reply[11] << 7) | reply[10],
        identity,
      };
    }
    return null;
  }

  showDevice(found) {
    this.log('Device answered (' + (found.identity ? 'identity' : 'search') + ' reply), family ' +
             hex(found.family, 2) + ', SDK ' + found.major + '.' + found.minor + '.', 'ok');
    this.onStatus('found', found);
  }

  async inquire() {
    const ports = this.openPorts();
    this.family = null;
    const found = await this.probe(this.timeouts.inquire, ports);
    if (!found) {
      /* The device that was here no longer answers on this pair. */
      this.family = null;
      this.onStatus('none');
      throw new LogueError('no-device', 'No SDK2 reply on these ports.');
    }
    this.family = found.family;
    this.showDevice(found);
    return found;
  }

  /* Find a device when none is selected, so a caller need not connect first. */
  async inquireIfNeeded() {
    if (this.family !== null) return;
    if (!this.connected && this.autoFind) await this.findDevice();
    if (!this.connected) throw new LogueError('no-device', 'Not connected to a device yet.');
    await this.inquire();
  }

  /* Find the device.
   *
   * Probing a candidate must not move the selection, or a reply already in
   * flight lands on the wrong pair and is lost. The winner must answer an SDK2
   * request, not merely identity: any KORG device answers identity, but the
   * wrong family id makes every later request vanish. Order: the device in
   * use, known NTS names, then the rest. */
  async findDevice({ name } = {}) {
    this.onStatus('looking');
    const selected = this.selectedPair();
    /* A pair left behind by picking another device is not in use. */
    const inUse = name || this.wanted || (selected ? deviceName(selected.out) : null);
    const keep = selected && inUse && deviceName(selected.out) === inUse;

    /* Ask the wanted device first, then known names, then the rest. */
    const rank = (device) => (device.name === inUse ? 0 : (deviceHint(device.name) ? 1 : 2));
    const groups = this.listDevices().sort((a, b) => rank(a) - rank(b));

    const ordered = [];
    if (keep) ordered.push({ ...selected, first: true });
    for (const device of groups) {
      for (const pair of this.pairsOf(device)) {
        if (keep && pair.out.id === selected.out.id && pair.input.id === selected.input.id) continue;
        ordered.push(pair);
      }
    }

    /* Answers identity but not SDK2: keep it as a last resort, but do not adopt
     * it silently -- its family id would make every later request vanish. */
    let answeredOnly = null;

    for (const pair of ordered) {
      const found = await this.probe(pair.first ? this.timeouts.inquire : this.timeouts.probe, pair);
      if (!found) continue;
      this.family = found.family;
      if (!await this.speaksSdk2(pair)) {
        if (!answeredOnly) answeredOnly = { pair, found };
        continue;
      }
      return this.adopt(pair, found);
    }

    if (answeredOnly) {
      const device = this.adopt(answeredOnly.pair, answeredOnly.found);
      this.log('That device answered the identity request but not an SDK2 one, so it is probably not a ' +
               'logue unit. Its family id is in every request now, which is why the slots will read empty.', 'err');
      return device;
    }
    this.family = null;
    this.onStatus('none');
    this.log('No SDK2 device answered on any port pair -- check it is plugged in and awake.', 'err');
    return null;
  }

  /* The ways one device can be talked to: its own jacks, pairwise. */  pairsOf(device) {
    const pairs = [];
    for (const out of device.outs) {
      for (const input of device.ins) pairs.push({ out, input, device });
    }
    return pairs;
  }

  /* Take this pair; the session is on it from now on. */
  adopt(pair, found) {
    this.family = found.family;
    this.current = { outId: pair.out.id, inputId: pair.input.id };
    this.wanted = deviceName(pair.out);
    this.log('Device found: ' + this.wanted + '  (' + pair.out.name + ' / ' + pair.input.name + ')');
    this.showDevice(found);
    return this.listDevices().find((d) => d.name === this.wanted) || null;
  }

  /* Move onto a device the caller picked, as offered by listDevices(). */  async use(deviceOrName) {
    const name = typeof deviceOrName === 'string' ? deviceOrName : deviceOrName && deviceOrName.name;
    this.wanted = name || null;
    this.current = null;               // nothing is known about this one yet
    this.family = null;
    return this.findDevice({ name });
  }

  /* Whether this pair speaks the SDK2 user-module protocol.
   *
   * Identity/search is universal across KORG devices; only SDK2 answers module
   * info. A module the device lacks still answers, with the id alone. */
  async speaksSdk2(pair) {
    try {
      const reply = await this.send([0xF0, ...this.header(), MSG.USER_MODULE_INFO_REQUEST, MODULES.osc.id, 0xF7],
                                    this.timeouts.inquire, (d) => isSdk2(d, this.family) && d[6] === MSG.USER_MODULE_INFO, pair);
      return !!payloadOf(reply, this.family);
    } catch (e) {
      return false;
    }
  }

  /* Module info: present/absent and slot count, or null on silence. Unlike
   * slot status, this can tell an absent module from an empty one. */
  async moduleInfo(moduleName, timeoutMs) {
    if (!this.access || this.family === null) return null;   // nothing to ask yet
    const module = MODULES[moduleName].id;
    let reply;
    try {
      reply = await this.send([0xF0, ...this.header(), MSG.USER_MODULE_INFO_REQUEST, module, 0xF7],
                              timeoutMs || this.timeouts.moduleInfo,
                              (d) => isSdk2(d, this.family) && d[6] === MSG.USER_MODULE_INFO);
    } catch (e) {
      return null;
    }
    const body = payloadOf(reply, this.family);
    if (!body || body.id !== MSG.USER_MODULE_INFO) return null;
    /* The id alone means no such module; silence is the null above. */
    if (body.payload.length <= 1) return { present: false, slots: 0 };
    const host = Uint8Array.from(midiToHost(body.payload.slice(1)));
    const slots = host.length >= 4
      ? new DataView(host.buffer, host.byteOffset + host.length - 4).getUint32(0, true) : 0;
    return { present: true, slots };
  }

  /* Throws when the device says the module is absent; null means silence. */
  async requireModule(moduleName) {
    if (!MODULES[moduleName]) throw new LogueError('bad-module', 'No such logue module: ' + moduleName);
    const info = await this.moduleInfo(moduleName);
    if (info === null || info.present) return info;   // unknown, or there: carry on
    const have = [];
    for (const name of Object.keys(MODULES)) {
      const other = await this.moduleInfo(name);
      if (other && other.present) have.push(name);
    }
    throw new LogueError('module-missing',
      moduleName + ' is module ' + MODULES[moduleName].id +
      ', and this device has no such module' +
      (have.length ? ' -- it has ' + have.join(', ') + '.' : '.'));
  }

  /* { present, header } -- used does not always mean a readable header. */
  async slotStatus(moduleName, slot, timeoutMs) {
    await this.inquireIfNeeded();
    const module = MODULES[moduleName].id;
    const reply = await this.send([0xF0, ...this.header(), MSG.USER_SLOT_STATUS_REQUEST, module, slot, 0xF7],
                                  timeoutMs || this.timeouts.slot,
                                  (d) => isSdk2(d, this.family) && d[6] === MSG.USER_SLOT_STATUS);
    const body = payloadOf(reply, this.family);
    if (!body || body.id !== MSG.USER_SLOT_STATUS) throw new LogueError('no-reply', 'unexpected reply');
    if (body.payload.length <= 2) return { present: false, header: null };
    /* Module id, slot id, then a dummy byte. */
    const host = Uint8Array.from(midiToHost(body.payload.slice(3)));
    return { present: true, header: readUnitHeader(host) };
  }

  /* Walk every slot of a module once, calling `onSlot(row)` as each resolves.
   * Three unanswered slots in a row stop the walk; the rest are marked skipped
   * rather than reported empty. */
  async scan(moduleName, options = {}) {
    /* A disconnected device is 'no-device', not an empty module. */
    await this.inquireIfNeeded();
    const known = await this.requireModule(moduleName);
    if (known === null) {
      throw new LogueError('no-reply', 'the device did not answer the ' + moduleName + ' question, ' +
        'so its slots cannot be read');
    }
    return this.walk(moduleName, { ...options, known });
  }

  async walk(moduleName, { onSlot, timeoutMs, known } = {}) {
    const count = MODULES[moduleName].slots;
    if (known && known.slots && known.slots !== count) {
      this.log('note: the device reports ' + known.slots + ' ' + moduleName + ' slots, not ' + count, 'err');
    }

    const rows = [];
    const emit = (row) => { rows.push(row); if (onSlot) onSlot(row); };
    let missed = 0;
    let stopped = false;

    for (let slot = 0; slot < count; slot++) {
      const row = { slot, present: null, header: null, answered: false, skipped: false, error: null };
      try {
        const status = await this.slotStatus(moduleName, slot, timeoutMs);
        missed = 0;
        row.answered = true;
        row.present = status.present;
        row.header = status.header;
      } catch (e) {
        row.error = e;
        if (++missed >= 3) {
          stopped = true;
          emit(row);
          for (let rest = slot + 1; rest < count; rest++) {
            emit({ slot: rest, present: null, header: null, answered: false, skipped: true, error: null });
          }
          break;
        }
      }
      emit(row);
    }

    return {
      module: moduleName,
      count,
      rows,
      slots: known.slots,
      answered: rows.filter((r) => r.answered).length,
      filled: rows.filter((r) => r.present).length,
      stopped,
    };
  }

  /* Clear one slot; throws unless the device reports completion. */
  async clear(moduleName, slot, timeoutMs) {
    await this.inquireIfNeeded();
    const reply = await this.send([0xF0, ...this.header(), MSG.CLEAR_USER_SLOT, MODULES[moduleName].id, slot, 0xF7],
                                  timeoutMs || this.timeouts.clear, isStatusReply(this.family));
    const status = statusOf(reply, this.family);
    if (status !== 0x23) {
      throw new LogueError('rejected', statusText(status), { status, statusText: statusText(status) });
    }
    return true;
  }

  /* Upload one unit into one slot: length and CRC32 in front, 7-bit packed,
   * one message per MAX_HOST_DATA_SIZE. Every packet must complete. */
  async install(bytes, { module, slot, name = 'unit', checkModule = true, timeoutMs } = {}) {
    if (!MODULES[module]) throw new LogueError('bad-module', 'No such logue module: ' + module);
    const count = MODULES[module].slots;
    if (!Number.isInteger(slot) || slot < 0 || slot >= count) {
      throw new LogueError('bad-slot',
        'Slot "' + slot + '" is outside ' + module + "'s 0.." + (count - 1) + '.');
    }
    await this.inquireIfNeeded();
    if (checkModule) await this.requireModule(module);

    const moduleId = MODULES[module].id;
    const { host, crc } = packUnit(bytes);

    /* Floor, not ceiling: an exact multiple still sends the empty last packet. */
    const sequenceMax = Math.floor(host.length / MAX_HOST_DATA_SIZE);
    this.log('Uploading ' + name + ' (' + bytes.length + ' bytes, CRC ' + hex(crc, 8) + ') to ' +
             module + ' slot ' + slot + ' as ' + (sequenceMax + 1) + ' packet(s).');

    for (let sequence = 0; sequence <= sequenceMax; sequence++) {
      const start = sequence * MAX_HOST_DATA_SIZE;
      const chunk = host.subarray(start, Math.min(start + MAX_HOST_DATA_SIZE, host.length));
      const message = [0xF0, ...this.header(), MSG.USER_SLOT_DATA, moduleId, slot, sequence, sequenceMax,
                       ...hostToMidi(chunk), 0xF7];
      let reply;
      try {
        reply = await this.send(message, timeoutMs || this.timeouts.packet, isStatusReply(this.family));
      } catch (e) {
        throw new LogueError(e.code || 'no-reply',
          'packet ' + sequence + '/' + sequenceMax + ' failed: ' + e.message, { sequence, sequenceMax });
      }
      const status = statusOf(reply, this.family);
      if (status !== 0x23) {
        const text = statusText(status);
        throw new LogueError('rejected', 'packet ' + sequence + '/' + sequenceMax + ' rejected: ' + text,
                             { status, statusText: text, sequence, sequenceMax });
      }
      this.log('  packet ' + sequence + '/' + sequenceMax + ' (' + chunk.length + ' bytes) accepted.');
    }
    this.log('Installed ' + name + ' into ' + module + ' slot ' + slot + '.', 'ok');
    return { bytes: bytes.length, crc, packets: sequenceMax + 1 };
  }

  /* ------------------------------------------------------------- placement */

  /* Read a unit from a File or bytes and identify it from its header. */
  readUnit(source, name) {
    return readUnit(source, name);
  }

  /* Place a unit where it belongs: module from its header, first free slot.
   * A full module reuses the same-name slot; `slot` aims at one slot. */
  async place(source, { slot, overwrite = false, replaceSameName = true, verify = true, timeoutMs } = {}) {
    const unit = source && source.header ? source : await this.readUnit(source);
    const header = unit.header;
    const module = moduleOf(header);
    const count = MODULES[module].slots;

    await this.inquireIfNeeded();
    await this.requireModule(module);

    const same = (other) => !!other && other.name === header.name;
    let target;
    let previous = null;
    let replaced = false;

    if (slot !== undefined && slot !== null) {
      if (!Number.isInteger(slot) || slot < 0 || slot >= count) {
        throw new LogueError('bad-slot',
          'Slot "' + slot + '" is outside ' + module + "'s 0.." + (count - 1) + '.');
      }
      let status;
      try {
        status = await this.slotStatus(module, slot, timeoutMs);
      } catch (e) {
        throw new LogueError('no-reply', 'slot ' + slot + ' did not answer: ' + e.message);
      }
      if (status.present) {
        previous = status.header;
        if (!overwrite && !(replaceSameName && same(status.header))) {
          throw new LogueError('occupied', module + ' slot ' + slot + ' already holds ' +
            (status.header ? '"' + status.header.name + '"' : 'a unit whose header cannot be read') +
            '. Pass overwrite to replace it.', { slot, module, previous });
        }
        replaced = true;
      }
      target = slot;
      this.log('Placing ' + unit.name + ' in ' + module + ' slot ' + slot +
               (replaced ? ' (replacing ' + (previous ? '"' + previous.name + '"' : 'an unreadable unit') + ')' : '') + '.');
    } else {
      const found = await this.scan(module, { timeoutMs });
      const free = found.rows.find((row) => row.answered && row.present === false);
      if (free) {
        target = free.slot;
      } else {
        /* A stopped walk says nothing about slots it never asked. */
        if (found.stopped || found.answered === 0) {
          throw new LogueError('no-reply',
            'only ' + found.answered + ' of ' + count + ' ' + module + ' slots answered, so there is no ' +
            'telling which are free. Nothing was written.');
        }
        const match = found.rows.find((row) => row.present && same(row.header));
        if (match && replaceSameName) {
          target = match.slot;
          previous = match.header;
          replaced = true;
        } else {
          throw new LogueError('no-free-slot',
            'all ' + count + ' ' + module + ' slots are taken' +
            (match ? '' : ', and none holds "' + header.name + '"') + '. Nothing was written.');
        }
      }
      this.log('Placing ' + unit.name + ' in ' + module + ' slot ' + target +
               (replaced ? ' (replacing "' + previous.name + '")' : '') + '.');
    }

    const written = await this.install(unit.bytes, {
      module, slot: target, name: unit.name, checkModule: false,
      ...(timeoutMs ? { timeoutMs } : {}),
    });

    /* Read back after the device has finished writing the upload. */
    let verified = false;
    if (verify) {
      try {
        const status = await this.slotStatus(module, target, this.timeouts.verify);
        verified = !!status.header && status.header.name === header.name;
      } catch (e) {
        verified = false;
      }
      if (!verified) this.log('The device did not report that unit back for ' + module + ' slot ' + target + '.', 'err');
    }

    return {
      module, slot: target, name: unit.name,
      bytes: written.bytes, crc: written.crc, packets: written.packets,
      replaced, previous, verified, header,
    };
  }

  /* ------------------------------------------- NTS-1 mkII Global settings */

  /* SysEx header with the Global channel nibble (0..15). */
  globalHeader(channel) {
    return [KORG, 0x30 | (channel & 15), 0x00, 0x01, 0x73];
  }

  /* Global Data Dump Request (0x0E) on one channel. Resolves with the 0x51
   * dump, or throws when the device answers a status/NAK instead. */
  async globalDump(channel, timeoutMs) {
    const reply = await this.send(
      [0xF0, ...this.globalHeader(channel), MSG.GLOBAL_DATA_DUMP_REQUEST, 0xF7],
      timeoutMs,
      (d) => d.length >= 8 && d[0] === 0xF0 && d[1] === KORG &&
             d[2] === (0x30 | (channel & 15)) &&
             d[3] === 0x00 && d[4] === 0x01 && d[5] === 0x73 &&
             (d[6] === MSG.GLOBAL_DATA_DUMP || (d[6] >= 0x23 && d[6] <= 0x2F)));
    if (reply[6] !== MSG.GLOBAL_DATA_DUMP) {
      throw new LogueError('rejected', statusText(reply[6]),
        { status: reply[6], statusText: statusText(reply[6]) });
    }
    return reply;
  }

  /* Find the device's Global channel (1..16) and read its GLOB block. */
  async globalRead(options = {}) {
    await this.inquireIfNeeded();
    if (this.family !== 0x73) {
      throw new LogueError('unsupported', 'Global settings need a KORG NTS-1 mkII (family 0x73).');
    }
    const requested = options.channel;
    if (requested !== undefined && requested !== null &&
        (!Number.isInteger(requested) || requested < 1 || requested > 16)) {
      throw new LogueError('bad-channel', 'MIDI channel must be 1..16.');
    }
    const channels = requested ? [requested - 1] : Array.from({ length: 16 }, (_, i) => i);
    let reply = null;
    let channel = null;
    let lastError = null;
    for (const candidate of channels) {
      try {
        reply = await this.globalDump(candidate,
          requested ? this.timeouts.global : this.timeouts.globalProbe);
        channel = candidate;
        break;
      } catch (e) {
        lastError = e;
        if (requested || e.code !== 'no-reply') throw e;
      }
    }
    if (channel === null) {
      throw new LogueError('no-reply',
        (lastError ? lastError.message + ' ' : '') +
        'No Global Data Dump reply on channels 1-16. Check the NTS-1 mkII MIDI channel and MIDI RX.');
    }
    const packed = Array.from(reply.slice(7, -1));
    if (packed.length !== GLOBAL_WIRE_SIZE) {
      throw new LogueError('bad-global',
        'Global Data Dump should carry ' + GLOBAL_WIRE_SIZE + ' bytes, got ' + packed.length + '.');
    }
    const raw = Uint8Array.from(midiToHost(packed));
    if (raw.length !== GLOBAL_BLOCK_SIZE ||
        raw[0] !== 0x47 || raw[1] !== 0x4c || raw[2] !== 0x4f || raw[3] !== 0x42) {
      throw new LogueError('bad-global', 'The Global Data Dump does not start with GLOB.');
    }
    const values = [];
    for (const setting of GLOBAL_SETTINGS) {
      const value = raw[GLOBAL_FIELD_FIRST + setting.id];
      if (value >= setting.options.length) {
        throw new LogueError('bad-global',
          'Global ' + setting.key + ' has an unexpected value ' + value + '.');
      }
      values.push(value);
    }
    return { channel: channel + 1, raw, values };
  }

  /* Read every Global setting: { channel, raw, values }. `values` is the
   * stored option index for each entry in GLOBAL_SETTINGS. */
  async readGlobals(options = {}) {
    const { channel, raw, values } = await this.globalRead(options);
    return { channel, raw, values };
  }

  /* Write all 15 values with Global Data Dump (0x51), then read it back. */
  async writeGlobals(values, options = {}) {
    if (!Array.isArray(values) || values.length !== GLOBAL_FIELD_COUNT) {
      throw new LogueError('bad-global', 'writeGlobals wants all ' + GLOBAL_FIELD_COUNT + ' values.');
    }
    for (const [i, value] of values.entries()) {
      const max = GLOBAL_SETTINGS[i].options.length - 1;
      if (!Number.isInteger(value) || value < 0 || value > max) {
        throw new LogueError('bad-global',
          GLOBAL_SETTINGS[i].key + ' wants an option index 0..' + max + ', not ' + JSON.stringify(value) + '.');
      }
    }
    const current = await this.globalRead(options);
    const channel = current.channel - 1;
    const raw = Uint8Array.from(current.raw);
    for (const [i, value] of values.entries()) raw[GLOBAL_FIELD_FIRST + i] = value;
    const packed = hostToMidi(raw);
    if (packed.length !== GLOBAL_WIRE_SIZE) {
      throw new LogueError('bad-global',
        'Global block packed to ' + packed.length + ' bytes, not ' + GLOBAL_WIRE_SIZE + '.');
    }
    const message = [0xF0, ...this.globalHeader(channel), MSG.GLOBAL_DATA_DUMP, ...packed, 0xF7];
    const reply = await this.send(message, this.timeouts.global,
      (d) => d.length >= 8 && d[0] === 0xF0 && d[1] === KORG &&
             d[2] === (0x30 | channel) &&
             d[3] === 0x00 && d[4] === 0x01 && d[5] === 0x73 &&
             d[6] >= 0x23 && d[6] <= 0x2F);
    const status = reply[6];
    if (status !== 0x23) {
      throw new LogueError('rejected', statusText(status), { status, statusText: statusText(status) });
    }
    const after = await this.readGlobals({ ...options, channel: current.channel });
    if (!after.values.every((value, i) => value === values[i])) {
      throw new LogueError('verify', 'Read-back after saving does not match the values sent.');
    }
    return { channel: current.channel, raw: after.raw, values: after.values };
  }

  /* Change one setting by name, for example setGlobal('legato', 'off'). */
  async setGlobal(name, value, options = {}) {
    const setting = name && typeof name === 'object' ? name : findGlobalSetting(name);
    const index = typeof value === 'number' ? value : parseGlobalValue(setting, value);
    if (!Number.isInteger(index) || index < 0 || index >= setting.options.length) {
      throw new LogueError('bad-global-value',
        setting.key + ' wants an option index 0..' + (setting.options.length - 1) + '.');
    }
    const current = await this.readGlobals(options);
    const previous = current.values[setting.id];
    if (previous === index) {
      return {
        channel: current.channel, setting, previous, value: index,
        changed: false, values: current.values,
      };
    }
    const values = current.values.slice();
    values[setting.id] = index;
    const result = await this.writeGlobals(values, { ...options, channel: current.channel });
    return {
      channel: result.channel, setting, previous, value: index,
      changed: true, values: result.values,
    };
  }
}

function statusOf(reply, family) {
  const body = payloadOf(reply, family);
  return body ? body.id : -1;
}
