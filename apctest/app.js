/* APC mini mkII web panel using libubelton WASM. */

const $ = (id) => document.getElementById(id);

const TRACK_NOTES = [0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6A, 0x6B];
const SCENE_NOTES = [0x70, 0x71, 0x72, 0x73, 0x74, 0x75, 0x76, 0x77];
const FADER_COUNT = 9;

let lib = null;
let midi = null;
let portPairs = [];
let inputPort = null;
let outputPort = null;
let connected = false;

const padOn = new Array(64).fill(false);
const padColor = new Array(64).fill(5);
const buttonOn = new Map();
const faders = new Array(FADER_COUNT).fill(0);
let selectedColor = 5;
let shiftDown = false;
let logLines = 0;
let demoActive = false;
let demoInterval = null;
let demoFrame = 0;
let demoPattern = 0;
let demo808Pads = null;
let demo808MovedAt = 0;
const DEMO_808_COLORS = [5, 9, 13, 3]; // red, orange, yellow, white
const DEMO_808_HOLD_MS = 1500;

const padEls = [];
const buttonEls = new Map();
const faderEls = [];

function hex2(n) { return n.toString(16).padStart(2, '0'); }
function rgbHex(c) { return '#' + hex2(c.r) + hex2(c.g) + hex2(c.b); }
function rgbCss(c) { return `${c.r},${c.g},${c.b}`; }

function addLog(text, cls) {
  const box = $('log');
  if (logLines === 0) box.innerHTML = '';
  const line = document.createElement('div');
  line.textContent = text;
  if (cls) line.className = cls;
  box.appendChild(line);
  if (++logLines > 120) {
    box.removeChild(box.firstChild);
    logLines--;
  }
  box.scrollTop = box.scrollHeight;
}

function setConnected(on, text) {
  connected = on;
  $('connection').classList.toggle('connected', on);
  $('connectionText').textContent = on ? 'Connected' : text;
  $('connectBtn').textContent = on ? 'Disconnect' : 'Connect MIDI';
  $('connectBtn').classList.toggle('connected', on);
  $('deviceMeta').textContent = on
    ? 'Connected to ' + text + '. Press a pad on the device or click it here.'
    : 'Not connected. Select the APC port and press Connect MIDI.';
}

function sendBytes(bytes) {
  if (!connected || !outputPort || !bytes) return;
  try { outputPort.send(new Uint8Array(bytes)); } catch (err) { addLog('send: ' + err.message, 'err'); }
}

function selectedColorRgb() { return lib.paletteGet(selectedColor); }

function buildPads() {
  const grid = $('padGrid');
  grid.innerHTML = '';
  for (let row = 7; row >= 0; row--) {
    for (let col = 0; col < 8; col++) {
      const pad = row * 8 + col;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pad';
      b.dataset.pad = String(pad);
      b.textContent = pad.toString(16).toUpperCase().padStart(2, '0');
      b.title = 'Pad ' + pad + ' (note 0x' + b.textContent + ')';
      b.addEventListener('click', () => onPadClick(pad));
      grid.appendChild(b);
      padEls[pad] = b;
    }
  }
}

function updatePad(pad) {
  const el = padEls[pad];
  if (!el) return;
  el.classList.toggle('on', padOn[pad]);
  if (padOn[pad]) {
    const c = lib.paletteGet(padColor[pad]);
    el.style.setProperty('--pad-rgb', rgbCss(c));
  }
}

function sendPad(pad) {
  if (padOn[pad]) {
    sendBytes(lib.padLed(pad, padColor[pad], lib.LED_BEHAVIOUR.SOLID_100));
  } else {
    sendBytes(lib.padOff(pad));
  }
}

function onPadClick(pad) {
  if (!padOn[pad]) {
    padOn[pad] = true;
    padColor[pad] = selectedColor;
    addLog(`Pad ${pad} on (web, color ${selectedColor})`, 'ok');
  } else if (padColor[pad] !== selectedColor) {
    padColor[pad] = selectedColor;
    addLog(`Pad ${pad} color ${selectedColor} (web)`, 'ok');
  } else {
    padOn[pad] = false;
    addLog(`Pad ${pad} off (web)`);
  }
  updatePad(pad);
  sendPad(pad);
}

function onDevicePad(pad, pressed) {
  if (!pressed) return;
  padOn[pad] = !padOn[pad];
  if (padOn[pad]) padColor[pad] = selectedColor;
  updatePad(pad);
  sendPad(pad);
  addLog(`Pad ${pad} ${padOn[pad] ? 'on' : 'off'} (device)`);
}

function buildPalette() {
  const grid = $('paletteGrid');
  grid.innerHTML = '';
  for (let i = 0; i < 128; i++) {
    const c = lib.paletteGet(i);
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'swatch';
    b.dataset.color = String(i);
    b.style.background = rgbHex(c);
    b.title = `Color ${i} ${rgbHex(c)}`;
    b.addEventListener('click', () => setSelectedColor(i));
    grid.appendChild(b);
  }
  setSelectedColor(selectedColor);
}

function setSelectedColor(index) {
  selectedColor = index;
  if (!lib) return;
  const c = lib.paletteGet(selectedColor);
  document.querySelectorAll('.swatch').forEach((el) => {
    el.classList.toggle('selected', Number(el.dataset.color) === selectedColor);
  });
  $('selectedColorChip').style.background = rgbHex(c);
  $('selectedColorLabel').textContent = `${selectedColor}  ${rgbHex(c)}`;
  $('colorPicker').value = rgbHex(c);
}

function buildButtons() {
  const trackHost = $('trackButtons');
  const sceneHost = $('sceneButtons');
  trackHost.innerHTML = '';
  sceneHost.innerHTML = '';
  for (let i = 0; i < 8; i++) {
    const note = TRACK_NOTES[i];
    const el = makeLedButton(note, 'T' + (i + 1), 'track');
    trackHost.appendChild(el);
  }
  for (let i = 0; i < 8; i++) {
    const note = SCENE_NOTES[i];
    const el = makeLedButton(note, 'S' + (i + 1), 'scene');
    sceneHost.appendChild(el);
  }
}

function makeLedButton(note, label, kind) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'led-button ' + kind;
  const dot = document.createElement('span');
  dot.className = 'dot';
  const txt = document.createElement('span');
  txt.textContent = label;
  b.append(dot, txt);
  b.addEventListener('click', () => toggleButton(note, 'web'));
  buttonEls.set(note, b);
  buttonOn.set(note, false);
  return b;
}

function updateButton(note) {
  const el = buttonEls.get(note);
  if (el) el.classList.toggle('on', !!buttonOn.get(note));
}

function sendButton(note) {
  sendBytes(lib.buttonLed(note, buttonOn.get(note) ? lib.BUTTON_LED.ON : lib.BUTTON_LED.OFF));
}

function toggleButton(note, source) {
  buttonOn.set(note, !buttonOn.get(note));
  updateButton(note);
  sendButton(note);
  addLog(`Button 0x${note.toString(16).toUpperCase()} ${buttonOn.get(note) ? 'on' : 'off'} (${source})`);
}

function updateShift() {
  $('shiftDot').classList.toggle('on', shiftDown);
}

function buildFaders() {
  const host = $('faders');
  host.innerHTML = '';
  for (let i = 0; i < FADER_COUNT; i++) {
    const f = document.createElement('div');
    f.className = 'fader';
    f.innerHTML =
      '<div class="fader-track"><div class="fader-fill"></div><div class="fader-thumb"></div></div>' +
      `<div class="fader-label">${i === 8 ? 'MASTER' : 'CH ' + (i + 1)}</div>` +
      `<div class="fader-value">0</div>`;
    host.appendChild(f);
    faderEls[i] = f;
  }
}

function setFader(index, value) {
  if (index < 0 || index >= FADER_COUNT) return;
  faders[index] = value;
  const el = faderEls[index];
  if (!el) return;
  el.style.setProperty('--pct', (value * 100 / 127).toFixed(2) + '%');
  el.style.setProperty('--pos', Math.round(value * 130 / 127) + 'px');
  el.querySelector('.fader-value').textContent = String(value);
}

function clearDevice() {
  stopDemo();
  for (let i = 0; i < 64; i++) {
    padOn[i] = false;
    updatePad(i);
    sendBytes(lib.padOff(i));
  }
  for (const note of buttonEls.keys()) {
    buttonOn.set(note, false);
    updateButton(note);
    sendBytes(lib.buttonLed(note, lib.BUTTON_LED.OFF));
  }
}

function setPadState(pad, on, colorIndex) {
  padOn[pad] = on;
  if (on && colorIndex !== undefined) padColor[pad] = colorIndex;
  updatePad(pad);
  sendPad(pad);
}

function demoPadRgb(pad, r, g, b) {
  setPadState(pad, true, lib.paletteNearest(r, g, b));
}

function demoStep() {
  const pattern = demoPattern;
  const frame = demoFrame++;
  if (pattern === 0) {
    // Chaser
    const colors = [
      [255, 0, 0], [255, 128, 0], [255, 255, 0], [0, 255, 0],
      [0, 255, 255], [0, 0, 255], [255, 0, 255]
    ];
    for (let pad = 0; pad < 64; pad++) {
      demoPadRgb(pad, ...colors[(pad + frame) % colors.length]);
    }
  } else if (pattern === 1) {
    // Wave
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 8; col++) {
        const pad = row * 8 + col;
        const phase = (col + row + frame) * 0.2;
        const intensity = Math.round(127 + 128 * Math.sin(phase));
        let r = 0, g = 0, b = 0;
        if (row % 3 === 0) r = intensity;
        else if (row % 3 === 1) g = intensity;
        else b = intensity;
        demoPadRgb(pad, r, g, b);
      }
    }
  } else if (pattern === 2) {
    // Pulse
    const pulse = (Math.sin(frame * 0.15) + 1) / 2;
    const intensity = Math.round(pulse * 255);
    for (let pad = 0; pad < 64; pad++) {
      demoPadRgb(pad, 0, intensity, 255 - intensity);
    }
  } else if (pattern === 3) {
    // Grid
    for (let pad = 0; pad < 64; pad++) {
      const row = Math.floor(pad / 8);
      const col = pad % 8;
      const on = (row + col + frame) % 2 === 0;
      if (on) demoPadRgb(pad, 255, 255, 0);
      else setPadState(pad, false);
    }
  } else if (pattern === 4) {
    // Corner Chase
    const corners = [0, 7, 56, 63];
    const active = corners[frame % corners.length];
    for (let pad = 0; pad < 64; pad++) {
      if (pad === active) demoPadRgb(pad, 255, 255, 255);
      else setPadState(pad, false);
    }
  } else if (pattern === 5) {
    // 808 Tribute: four colored pads move to new random spots.
    const now = Date.now();
    if (!demo808Pads || now - demo808MovedAt >= DEMO_808_HOLD_MS) {
      if (demo808Pads) {
        for (const pad of demo808Pads) setPadState(pad, false);
      }
      const pads = [];
      let first = -1;
      while (pads.length === 0 || first === (demo808Pads && demo808Pads[0])) {
        const row = Math.floor(Math.random() * 8);
        const col = Math.floor(Math.random() * 5);
        first = row * 8 + col;
        pads.length = 0;
        for (let i = 0; i < DEMO_808_COLORS.length; i++) pads.push(first + i);
      }
      demo808Pads = pads;
      demo808MovedAt = now;
      demo808Pads.forEach((pad, i) => setPadState(pad, true, DEMO_808_COLORS[i]));
    }
  }
  $('demoStatus').textContent = `Demo: Running (Frame ${demoFrame})`;
}

function updateDemoButton() {
  const btn = $('demoBtn');
  btn.textContent = demoActive ? '■ Stop Demo' : '▶ Start Demo';
  btn.classList.toggle('active', demoActive);
  if (!demoActive) $('demoStatus').textContent = 'Demo: Stopped';
}

function startDemo() {
  if (demoInterval) clearInterval(demoInterval);
  demoActive = true;
  demoFrame = 0;
  demo808Pads = null;
  demo808MovedAt = 0;
  updateDemoButton();
  demoStep();
  demoInterval = setInterval(demoStep, 100);
  addLog('Demo started: ' + $('demoPattern').selectedOptions[0].textContent, 'ok');
}

function stopDemo() {
  if (!demoActive && !demoInterval) return;
  if (demoInterval) clearInterval(demoInterval);
  demoInterval = null;
  demoActive = false;
  updateDemoButton();
  addLog('Demo stopped');
}

function toggleDemo() {
  if (demoActive) stopDemo();
  else startDemo();
}

function onMidiMessage(e) {
  if (!lib || !e.data || e.data.length < 3) return;
  const bytes = Array.from(e.data);
  if (bytes[0] === 0xF0) {
    const fv = lib.parseIntroResponse(bytes);
    if (fv) {
      fv.forEach((v, i) => setFader(i, v));
      addLog('Fader snapshot: ' + fv.join(' '), 'ok');
      return;
    }
    const info = lib.parseDeviceInquiry(bytes);
    if (info) addLog('Device inquiry: v' + info.version.join('.'));
    return;
  }
  const ev = lib.parseMidi(bytes);
  if (!ev || ev.typeName === 'UNKNOWN') return;
  if (ev.isPad) {
    onDevicePad(ev.index, ev.pressed);
  } else if (ev.isButton) {
    if (ev.index === 0x7A) {
      shiftDown = ev.pressed;
      updateShift();
      addLog('Shift ' + (shiftDown ? 'down' : 'up'));
      return;
    }
    if (ev.typeName === 'BUTTON_PRESS' && buttonEls.has(ev.index))
      toggleButton(ev.index, 'device');
  } else if (ev.isFader) {
    setFader(ev.index, ev.value);
    addLog(`Fader ${ev.index === 8 ? 'MASTER' : ev.index + 1} = ${ev.value}`);
  }
}

function refreshPorts() {
  if (!midi) return;
  const outs = Array.from(midi.outputs.values()).filter(p => p.state !== 'disconnected');
  const ins = Array.from(midi.inputs.values()).filter(p => p.state !== 'disconnected');
  const named = (p) => /apc\s*mini/i.test(p.name || '');
  const sameUnit = (a, b) => {
    const x = String(a.id || ''), y = String(b.id || '');
    const cx = x.lastIndexOf(':'), cy = y.lastIndexOf(':');
    return x === y || (cx > 0 && cy > 0 && x.slice(0, cx) === y.slice(0, cy));
  };
  const outList = outs.filter(named).concat(outs.filter(p => !named(p)));
  portPairs = [];
  for (const out of outList) {
    const inp = ins.find(p => p.name === out.name) ||
                ins.find(p => sameUnit(p, out)) ||
                ins.find(named) || null;
    portPairs.push({ out, input: inp, name: out.name || out.id });
  }
  // APC Control port first.
  portPairs.sort((a, b) => {
    const ca = /control/i.test(a.name) ? 0 : 1;
    const cb = /control/i.test(b.name) ? 0 : 1;
    return ca - cb;
  });
  const sel = $('portSelect');
  const prev = sel.value;
  sel.innerHTML = '';
  portPairs.forEach((pair, i) => {
    const o = document.createElement('option');
    o.value = String(i);
    o.textContent = pair.name + (pair.input ? '' : ' (no input)');
    sel.appendChild(o);
  });
  if (prev && Number(prev) < portPairs.length) sel.value = prev;
  else {
    const i = portPairs.findIndex(p => /apc\s*mini/i.test(p.name) && /control/i.test(p.name));
    if (i >= 0) sel.value = String(i);
  }
  $('connectHint').textContent = portPairs.length
    ? `${portPairs.length} MIDI port(s) found. Select the APC Control port and press Connect.`
    : 'No MIDI ports found. Connect the APC mini mkII and press Refresh.';
}

async function disconnectMidi() {
  if (inputPort) {
    try { inputPort.onmidimessage = null; } catch (_) {}
    inputPort = null;
  }
  outputPort = null;
  setConnected(false, 'Disconnected');
  addLog('Disconnected');
}

async function connectMidi() {
  if (connected) { await disconnectMidi(); return; }
  if (!lib) { addLog('WASM not ready', 'err'); return; }
  if (!navigator.requestMIDIAccess) {
    addLog('Web MIDI unavailable. Use Chrome on localhost or HTTPS.', 'err');
    return;
  }
  if (!midi) {
    try {
      midi = await navigator.requestMIDIAccess({ sysex: true });
      midi.onstatechange = () => {
        refreshPorts();
        if (connected) addLog('MIDI ports changed.');
      };
    } catch (err) {
      addLog('MIDI access refused: ' + (err.message || err.name), 'err');
      return;
    }
  }
  refreshPorts();
  const pair = portPairs[Number($('portSelect').value)] || portPairs[0];
  if (!pair || !pair.out) {
    addLog('No MIDI output port selected', 'err');
    return;
  }
  if (!pair.input) {
    addLog('Selected port has no MIDI input', 'err');
    return;
  }
  outputPort = pair.out;
  inputPort = pair.input;
  if (typeof inputPort.open === 'function') inputPort.open();
  if (typeof outputPort.open === 'function') outputPort.open();
  inputPort.onmidimessage = onMidiMessage;
  setConnected(true, pair.name);
  addLog('Connected: ' + pair.out.name + ' / ' + pair.input.name, 'ok');
  clearDevice();
  sendBytes(lib.introduction(0, 1, 0));
  sendBytes(lib.deviceInquiry());
}

async function init() {
  buildFaders();
  try {
    lib = await UbeltonLib.Ubelton.create();
  } catch (err) {
    $('deviceMeta').textContent = 'WASM load failed: ' + err.message;
    return;
  }
  buildPads();
  buildPalette();
  buildButtons();
  $('colorPicker').addEventListener('input', () => {
    const h = $('colorPicker').value;
    const r = parseInt(h.slice(1, 3), 16);
    const g = parseInt(h.slice(3, 5), 16);
    const b = parseInt(h.slice(5, 7), 16);
    setSelectedColor(lib.paletteNearest(r, g, b));
  });
  $('connectBtn').addEventListener('click', connectMidi);
  $('demoBtn').addEventListener('click', toggleDemo);
  $('demoPattern').addEventListener('change', (e) => {
    demoPattern = parseInt(e.target.value, 10) || 0;
    if (demoActive) startDemo();
  });
  $('rescanBtn').addEventListener('click', async () => {
    if (!navigator.requestMIDIAccess) { addLog('Web MIDI unavailable', 'err'); return; }
    if (!midi) {
      try { midi = await navigator.requestMIDIAccess({ sysex: true }); }
      catch (err) { addLog('MIDI access refused: ' + (err.message || err.name), 'err'); return; }
      midi.onstatechange = () => { refreshPorts(); };
    }
    refreshPorts();
  });
  $('clearPadsBtn').addEventListener('click', () => {
    clearDevice();
    addLog('Cleared pads and buttons');
  });
  $('inquiryBtn').addEventListener('click', () => {
    sendBytes(lib.deviceInquiry());
    addLog('Device inquiry sent');
  });
  $('deviceMeta').textContent = 'Click Connect MIDI to select the APC mini mkII port.';
}

init();
