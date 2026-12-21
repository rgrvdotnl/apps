/* Browser transport: Web MIDI behind the interface logue.js expects. Permission
 * prompts, port maps and state changes stay in this file.
 *
 *   const logue = await connectMidi({ log: console.log });
 */

import { Logue, LogueError } from './logue.js';

/* Port wrappers are cached by port id and reused, because a session installs
 * its reader by assigning input.onmidimessage: a fresh wrapper per call would
 * leave the handler on an object nobody looks at again. */
class Output {
  constructor(port) { this.port = port; }
  get id() { return this.port.id; }
  get name() { return this.port.name; }
  send(bytes) { this.port.send(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)); }
}

class Input {
  constructor(port) { this.port = port; }
  get id() { return this.port.id; }
  get name() { return this.port.name; }
  get onmidimessage() { return this.port.onmidimessage; }
  set onmidimessage(handler) { this.port.onmidimessage = handler; }
}

/* Wrap a live MIDIAccess.  The wrappers follow the port object the browser
 * currently has under that id, so a port that survives a statechange keeps the
 * reader it was given. */
export function webMidiAccess(midi) {
  const cache = new Map();

  /* Key by direction as well as id: a browser can give an output and its
   * matching input the same id (Firefox does). Sharing one wrapper would make
   * the input entry an Output object, so assigning onmidimessage would never
   * reach the real MIDIInput. */
  const wrap = (port, role, make) => {
    const key = role + ':' + port.id;
    let wrapper = cache.get(key);
    if (!wrapper) cache.set(key, wrapper = make(port));
    wrapper.port = port;
    return wrapper;
  };

  return {
    ports() {
      const outputs = Array.from(midi.outputs.values(), (port) => wrap(port, 'out', (p) => new Output(p)));
      const inputs = Array.from(midi.inputs.values(), (port) => wrap(port, 'in', (p) => new Input(p)));
      /* ports that have gone leave nothing behind but their wrapper */
      const live = new Set([
        ...outputs.map((wrapper) => 'out:' + wrapper.id),
        ...inputs.map((wrapper) => 'in:' + wrapper.id),
      ]);
      for (const key of cache.keys()) if (!live.has(key)) cache.delete(key);
      return { outputs, inputs };
    },
    onchange(handler) {
      midi.onstatechange = handler;
      return () => { if (midi.onstatechange === handler) midi.onstatechange = null; };
    },
  };
}

/* Ask for Web MIDI, and turn the two ways that can fail into one error a page
 * can print: no Web MIDI at all, or the user (or an insecure context) refusing.
 * NotAllowedError means the user declined; SecurityError means the page is not
 * in a secure context. */
export async function requestWebMidi({ sysex = true } = {}) {
  if (typeof navigator === 'undefined' || !navigator.requestMIDIAccess) {
    throw new LogueError('no-access',
      'This browser has no Web MIDI. Use Chrome, Chromium or Firefox over https:// or http://localhost.');
  }
  try {
    return await navigator.requestMIDIAccess({ sysex });
  } catch (e) {
    throw new LogueError('no-access',
      'MIDI access refused: ' + e.name + '. Web MIDI needs https:// or http://localhost, and sysEx permission.');
  }
}

/* A Logue session on Web MIDI.  The ports are not looked at until findDevice()
 * is called, so a caller that wants to offer the device list first can. */
export async function connectMidi({ sysex = true, log = () => {}, ...options } = {}) {
  const midi = await requestWebMidi({ sysex });
  log('MIDI ready. ' + midi.outputs.size + ' output(s), ' + midi.inputs.size + ' input(s).');
  return new Logue({ access: webMidiAccess(midi), log, ...options });
}
