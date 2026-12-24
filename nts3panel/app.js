/* NTS-3 CLUE web control over Web MIDI and SysEx.
 * Web MIDI uses direct ports when available. Web Bluetooth uses the BLE MIDI service. */

const $ = (id) => document.getElementById(id);

const SYSEX_HEADER = [0xF0, 0x7D, 0x03];
const BT_SERVICE = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
const BT_CHARACTERISTIC = '7772e5db-3868-4112-a1a9-f2669d106bf3';

const CMD = {
    PING: 0x01,
    READ_SLOT: 0x02,
    SET_FIELD: 0x03,
    SET_PARAM: 0x04,
    SET_TOUCH: 0x05,
    GET_INFO: 0x07,
    REFRESH_NAMES: 0x08,
    GET_PROG: 0x09,
    PING_REPLY: 0x41,
    SLOT_REPLY: 0x42,
    INFO_REPLY: 0x47,
    PROG_REPLY: 0x49,
};

const SLOT_COUNT = 4;
const PARAM_COUNT = 8;
const FIELD_COUNT = 12;
const READ_INTERVAL_MS = 180;
const INFO_INTERVAL_MS = 1200;

const slots = Array.from({ length: SLOT_COUNT }, () => ({
    fields: new Array(FIELD_COUNT).fill(null),
    params: new Array(PARAM_COUNT).fill(null),
    info: {
        fx: '',
        count: 0,
        names: new Array(PARAM_COUNT).fill(''),
        min: new Array(PARAM_COUNT).fill(0),
        max: new Array(PARAM_COUNT).fill(1023),
        assign: new Array(PARAM_COUNT).fill(0),
        curve: new Array(PARAM_COUNT).fill(0),
    },
}));

const knobEls = Array.from({ length: SLOT_COUNT }, () => []);
const pendingSet = new Map();

const programInfo = {
    number: null,
    name: '',
    routing: null,
    display: '',
    displayNumber: null,
    displayName: '',
};

const connection = $('connection');
const connectionText = $('connectionText');
const portSelect = $('portSelect');
const logBox = $('log');
const menuBtn = $('menu-btn');
const menu = $('menu');
const menuOverlay = $('menu-overlay');
const menuClose = $('menu-close');

let currentScene = 'config';
let midi = null;
let portPairs = [];
let output = null;
let input = null;
let btChar = null;
let btDevice = null;
let btQueue = Promise.resolve();
let pollTimer = null;
let infoTimer = null;
let pollSlot = 0;
let infoSlot = 0;
let rxSysex = [];
let nts3Outputs = [];
let nts3Inputs = [];
let nts3Timer = null;
let nts3Rx = [];
let logLines = 0;

function addLog(text, cls) {
    if (!logBox) return;
    if (logLines === 0) logBox.innerHTML = '';
    const line = document.createElement('div');
    line.textContent = text;
    if (cls) line.className = cls;
    logBox.appendChild(line);
    logBox.scrollTop = logBox.scrollHeight;
    logLines++;
}

function openMenu(open) {
    menu.classList.toggle('open', open);
    menuOverlay.classList.toggle('active', open);
    menuBtn.setAttribute('aria-expanded', String(open));
    menu.setAttribute('aria-hidden', String(!open));
    menu.toggleAttribute('inert', !open);
}

function showScene(name) {
    currentScene = name;
    for (const scene of document.querySelectorAll('.scene')) {
        scene.classList.toggle('active', scene.id === 'scene-' + name);
    }
    for (const item of document.querySelectorAll('.nav-item')) {
        item.classList.toggle('active', item.dataset.scene === name);
    }
    openMenu(false);
}

function setConnection(on, text) {
    document.body.classList.toggle('connected', on);
    connection.classList.toggle('connected', on);
    connectionText.textContent = text;
    if (on && currentScene === 'config') showScene('main');
    else if (!on && currentScene === 'main') showScene('config');
}

function pairName(pair) {
    return pair.name || (pair.out && pair.out.name) || 'MIDI port';
}

function refreshPorts() {
    if (!midi) return;
    const outs = Array.from(midi.outputs.values());
    const ins = Array.from(midi.inputs.values());
    portPairs = [];
    for (const out of outs) {
        const match = ins.find((i) => i.name === out.name) || ins[0];
        if (match) portPairs.push({ out, input: match, name: out.name });
    }
    if (!portPairs.length) {
        for (const inputPort of ins) {
            const match = outs.find((o) => o.name === inputPort.name) || outs[0];
            if (match) portPairs.push({ out: match, input: inputPort, name: inputPort.name });
        }
    }

    const previous = portSelect.value;
    portSelect.innerHTML = '';
    for (let i = 0; i < portPairs.length; i++) {
        const opt = document.createElement('option');
        opt.value = String(i);
        opt.textContent = pairName(portPairs[i]);
        portSelect.appendChild(opt);
    }
    if (previous && Number(previous) < portPairs.length) {
        portSelect.value = previous;
    } else {
        const clue = portPairs.findIndex((p) => /clue/i.test(pairName(p)));
        if (clue >= 0) portSelect.value = String(clue);
    }
}

function setupNts3Usb() {
    if (!midi) return;
    const outs = Array.from(midi.outputs.values());
    const ins = Array.from(midi.inputs.values());
    const match = (p) => /nts-?3|kaoss/i.test(p.name || '') && !/clue/i.test(p.name || '');
    for (const old of nts3Inputs) old.onmidimessage = null;
    nts3Outputs = outs.filter(match);
    nts3Inputs = ins.filter(match);
    const status = $('nts3Status');
    if (!nts3Outputs.length || !nts3Inputs.length) {
        if (status) status.textContent = 'NTS-3 USB MIDI: not found';
        return;
    }
    for (const inp of nts3Inputs) {
        if (inp.open) inp.open();
        inp.onmidimessage = onNts3Midi;
    }
    for (const out of nts3Outputs) {
        if (out.open) out.open();
    }
    if (status) status.textContent = 'NTS-3 USB MIDI: ' + (nts3Outputs[0].name || 'connected');
    if (nts3Timer) clearInterval(nts3Timer);
    nts3Timer = setInterval(requestNts3Program, 5000);
    requestNts3Program();
}

function requestNts3Program() {
    if (!nts3Outputs.length) return;
    const dumpReq = Uint8Array.from([0xF0, 0x42, 0x30, 0x00, 0x01, 0x72, 0x10, 0xF7]);
    const numReq = Uint8Array.from([0xF0, 0x42, 0x30, 0x00, 0x01, 0x72, 0x0D, 0xF7]);
    for (const out of nts3Outputs) {
        try {
            out.send(dumpReq);
            out.send(numReq);
        } catch (err) {
            addLog('NTS-3 USB request: ' + (err.message || err.name), 'err');
        }
    }
}

function midiToHost(data) {
    const out = [];
    for (let i = 0; i < data.length; i += 8) {
        const msb = data[i];
        for (let b = 0; b < 7 && i + 1 + b < data.length; b++) {
            out.push((data[i + 1 + b] & 0x7F) | (((msb >> b) & 1) << 7));
        }
    }
    return out;
}

function ascii(bytes) {
    let text = '';
    for (const b of bytes) {
        if (b === 0) break;
        if (b >= 0x20 && b < 0x7F) text += String.fromCharCode(b);
    }
    return text;
}

function onNts3Midi(event) {
    for (const byte of event.data) feedNts3Byte(byte);
}

function feedNts3Byte(byte) {
    if (byte >= 0xF8) return;
    if (byte === 0xF0) {
        nts3Rx = [0xF0];
        return;
    }
    if (!nts3Rx.length) return;
    nts3Rx.push(byte);
    if (byte === 0xF7) {
        const msg = nts3Rx;
        nts3Rx = [];
        handleNts3SysEx(msg);
    }
}

function handleNts3SysEx(d) {
    if (d.length < 8 || d[1] !== 0x42 || d[2] !== 0x30 || d[3] !== 0x00 ||
        d[4] !== 0x01 || d[5] !== 0x72) return;
    if (d[6] === 0x40) {
        const raw = Uint8Array.from(midiToHost(Array.from(d.slice(7, -1))));
        if (raw.length < 504) return;
        if (raw[0] !== 0x50 || raw[1] !== 0x52 || raw[2] !== 0x4F || raw[3] !== 0x47) return;
        programInfo.name = ascii(raw.slice(12, 28));
        programInfo.routing = raw[29];
        updateOverall();
        addLog('Program dump: name "' + programInfo.name + '", routing ' + programInfo.routing, 'ok');
    } else if (d[6] === 0x5D && d.length >= 9) {
        programInfo.number = d[7] + (d[8] << 7) + 1;
        updateOverall();
    }
}

function updateOverall() {
    const number = programInfo.number !== null ? programInfo.number : programInfo.displayNumber;
    $('progNumber').textContent = number !== null && number !== undefined ? String(number) : '--';
    const name = programInfo.name || programInfo.displayName || '';
    $('progName').textContent = name || '--';
    $('progRouting').textContent = programInfo.routing !== null ? String(programInfo.routing) : '--';
    $('progDisplay').textContent = programInfo.display ? programInfo.display : '';
}

async function initMidiAccess() {
    if (!window.isSecureContext || !navigator.requestMIDIAccess) return false;
    if (!midi) {
        try {
            midi = await navigator.requestMIDIAccess({ sysex: true });
            midi.onstatechange = () => {
                refreshPorts();
                setupNts3Usb();
                if (connected()) addLog('MIDI ports changed.', 'err');
            };
        } catch (err) {
            addLog('MIDI access refused: ' + err.name, 'err');
            return false;
        }
    }
    refreshPorts();
    setupNts3Usb();
    return !!midi;
}

async function connect() {
    if (!window.isSecureContext) {
        setConnection(false, 'Not secure');
        addLog('Insecure page origin: Web MIDI is disabled. Use localhost or HTTPS.', 'err');
        return;
    }
    if (navigator.requestMIDIAccess) {
        if (await initMidiAccess()) {
            refreshPorts();
            if (portPairs.length) {
                connectMidi();
                return;
            }
        }
    }
    if (navigator.bluetooth) {
        await connectBluetooth();
        return;
    }
    setConnection(false, 'No MIDI');
    addLog('No MIDI transport available.', 'err');
}

function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    if (infoTimer) clearInterval(infoTimer);
    pollTimer = null;
    infoTimer = null;
}

function startPolling() {
    stopPolling();
    sendSysEx(CMD.PING);
    pollSlot = 0;
    infoSlot = 0;
    requestAllInfo();
    sendSysEx(CMD.GET_PROG);
    pollTimer = setInterval(pollNextSlot, READ_INTERVAL_MS);
    infoTimer = setInterval(pollNextInfo, INFO_INTERVAL_MS);
}

function pollNextSlot() {
    if (!connected()) return;
    sendSysEx(CMD.READ_SLOT, [pollSlot & 0x7F]);
    pollSlot = (pollSlot + 1) % SLOT_COUNT;
}

function pollNextInfo() {
    if (!connected()) return;
    sendSysEx(CMD.GET_INFO, [infoSlot & 0x7F]);
    infoSlot = (infoSlot + 1) % SLOT_COUNT;
}

function requestAllInfo() {
    for (let s = 0; s < SLOT_COUNT; s++) sendSysEx(CMD.GET_INFO, [s]);
}

function connectMidi() {
    const idx = Number(portSelect.value);
    const pair = portPairs[idx] || portPairs[0];
    if (!pair) {
        addLog('No matching MIDI port pair found.', 'err');
        return;
    }
    if (input && input.onmidimessage) input.onmidimessage = null;
    if (btChar) {
        try { btChar.removeEventListener('characteristicvaluechanged', onBtNotify); } catch (e) {}
        btChar = null;
    }
    if (btDevice) {
        try { btDevice.gatt.disconnect(); } catch (e) {}
        btDevice = null;
    }
    output = pair.out;
    input = pair.input;
    input.onmidimessage = onMidiMessage;
    if (input.open) input.open();
    if (output.open) output.open();
    setConnection(true, 'Connected');
    addLog('Connected: ' + pair.out.name + ' / ' + pair.input.name, 'ok');
    startPolling();
}

async function connectBluetooth() {
    try {
        if (input && input.onmidimessage) input.onmidimessage = null;
        output = null;
        input = null;

        const device = await navigator.bluetooth.requestDevice({
            filters: [{ namePrefix: 'NTS3-CLUE' }],
            optionalServices: [BT_SERVICE],
        });
        const server = await device.gatt.connect();
        const service = await server.getPrimaryService(BT_SERVICE);
        const chr = await service.getCharacteristic(BT_CHARACTERISTIC);
        await chr.startNotifications();
        chr.addEventListener('characteristicvaluechanged', onBtNotify);

        btDevice = device;
        btChar = chr;
        device.addEventListener('gattserverdisconnected', () => {
            if (btDevice === device) {
                btChar = null;
                btDevice = null;
                stopPolling();
                setConnection(false, 'Disconnected');
                addLog('Bluetooth disconnected.', 'err');
            }
        });

        setConnection(true, 'Bluetooth');
        addLog('Connected to NTS3-CLUE over Bluetooth', 'ok');
        startPolling();
    } catch (err) {
        setConnection(false, 'Bluetooth error');
        addLog('Bluetooth: ' + (err.message || err.name), 'err');
    }
}

function onBtNotify(event) {
    const v = new Uint8Array(event.target.value.buffer);
    if (v.length < 2) return;
    let at = 1;
    if (v[at] & 0x80) at++;
    for (; at < v.length; at++) feedMidiByte(v[at]);
}

function btWrite(bytes) {
    if (!btChar) return false;
    for (const b of bytes) {
        const now = Date.now();
        const packet = new Uint8Array(3);
        packet[0] = 0x80 | ((now >> 7) & 0x3F);
        packet[1] = 0x80 | (now & 0x7F);
        packet[2] = b;
        btQueue = btQueue.then(async () => {
            if (btChar.writeValue) {
                try {
                    await btChar.writeValue(packet);
                    return;
                } catch (err) {
                    if (!btChar.writeValueWithoutResponse) throw err;
                }
            }
            return btChar.writeValueWithoutResponse(packet);
        }).catch((err) => addLog('Bluetooth write: ' + err.message, 'err'));
    }
    return true;
}

function connected() {
    return !!(btChar || (output && input));
}

function sendRaw(bytes) {
    if (btChar) return btWrite(bytes);
    if (!output) return false;
    output.send(Uint8Array.from(bytes));
    return true;
}

function sendSysEx(cmd, data = []) {
    return sendRaw([...SYSEX_HEADER, cmd, ...data, 0xF7]);
}

function onMidiMessage(event) {
    for (const byte of event.data) feedMidiByte(byte);
}

function feedMidiByte(byte) {
    if (byte >= 0xF8) return;
    if (byte === 0xF0) {
        rxSysex = [0xF0];
        return;
    }
    if (!rxSysex.length) return;
    rxSysex.push(byte);
    if (byte === 0xF7) {
        const msg = rxSysex;
        rxSysex = [];
        handleSysEx(msg);
    }
}

function handleSysEx(d) {
    if (d.length < 5 || d[1] !== 0x7D || d[2] !== 0x03) return;
    const cmd = d[3];
    if (cmd === CMD.PING_REPLY) {
        let text = '';
        for (let i = 5; i < d.length - 1; i++) text += String.fromCharCode(d[i]);
        addLog('CLUE replied: ' + text, 'ok');
    } else if (cmd === CMD.SLOT_REPLY) {
        if (d.length < 7) return;
        const slot = d[4];
        const count = d[5];
        if (slot >= SLOT_COUNT) return;
        let at = 6;
        for (let i = 0; i < count && at + 1 < d.length - 1; i++, at += 2) {
            const value = d[at] | (d[at + 1] << 7);
            if (i < FIELD_COUNT) slots[slot].fields[i] = value;
            else if (i < FIELD_COUNT + PARAM_COUNT) {
                const param = i - FIELD_COUNT;
                const key = slot * PARAM_COUNT + param;
                const pending = pendingSet.get(key);
                if (pending) {
                    if (performance.now() < pending.until && Math.abs(value - pending.value) > 1) {
                        continue;
                    }
                    if (Math.abs(value - pending.value) <= 1 || performance.now() >= pending.until) {
                        pendingSet.delete(key);
                    }
                }
                slots[slot].params[param] = value;
            }
        }
        updateSlotUI(slot);
    } else if (cmd === CMD.INFO_REPLY) {
        if (d.length < 8) return;
        let at = 4;
        const slot = d[at++];
        if (slot >= SLOT_COUNT) return;
        const fxLen = d[at++];
        if (at + fxLen >= d.length - 1) return;
        let fx = '';
        for (let i = 0; i < fxLen; i++) fx += String.fromCharCode(d[at++]);
        const count = Math.min(d[at++], PARAM_COUNT);
        const info = slots[slot].info;
        info.fx = fx;
        info.count = count;
        for (let p = 0; p < PARAM_COUNT; p++) {
            info.names[p] = '';
            info.min[p] = 0;
            info.max[p] = 1023;
            info.assign[p] = 0;
            info.curve[p] = 0;
        }
        for (let p = 0; p < count; p++) {
            if (at >= d.length - 1) break;
            const nl = d[at++];
            if (at + nl + 6 > d.length - 1) break;
            let name = '';
            for (let i = 0; i < nl; i++) name += String.fromCharCode(d[at++]);
            const mn = d[at] | (d[at + 1] << 7);
            at += 2;
            let mx = d[at] | (d[at + 1] << 7);
            at += 2;
            if (mx < mn) mx = mn;
            const assign = d[at++];
            const curve = d[at++];
            info.names[p] = name;
            info.min[p] = mn;
            info.max[p] = mx;
            info.assign[p] = assign;
            info.curve[p] = curve;
        }
        updateSlotUI(slot);
    } else if (cmd === CMD.PROG_REPLY) {
        if (d.length < 6) return;
        const len = d[4];
        if (d.length < 5 + len + 1) return;
        let text = '';
        for (let i = 0; i < len; i++) text += String.fromCharCode(d[5 + i]);
        programInfo.display = text;
        const match = text.match(/^(\d+)'(.*)$/);
        if (match) {
            programInfo.displayNumber = Number(match[1]);
            programInfo.displayName = match[2];
        }
        updateOverall();
    }
}

function makeKnobs() {
    for (let slot = 0; slot < SLOT_COUNT; slot++) {
        const group = $('knobs-fx' + (slot + 1));
        for (let param = 0; param < PARAM_COUNT; param++) {
            const el = document.createElement('pad-knob');
            el.setAttribute('label', 'PARAM ' + (param + 1));
            el.setAttribute('sublabel', 'SYSEX 0x04');
            el.setAttribute('cc', String(slot * PARAM_COUNT + param));
            el.setAttribute('min', '0');
            el.setAttribute('max', '1023');
            el.setAttribute('value', '0');
            el.setAttribute('default', '0');
            group.appendChild(el);
            knobEls[slot][param] = el;
        }
    }
}

function setKnobDisplay(slot, param, value) {
    const el = knobEls[slot][param];
    if (!el) return;
    const num = Math.round(Number(value));
    if (!Number.isFinite(num)) return;
    el.setAttribute('value', String(num));
    el.setAttribute('display', String(num));
}

function updateSlotUI(slot) {
    const data = slots[slot];
    const info = data.info;
    const flags = data.fields[0];
    const knownFlags = flags !== null;
    const on = knownFlags && (flags & 1) !== 0;
    const nameEl = $('fx-name-' + slot);
    const onBtn = $('fx-on-' + slot);

    if (nameEl) {
        const fx = info.fx || '';
        if (fx) nameEl.textContent = fx;
        else if (knownFlags && !on) nameEl.textContent = 'OFF';
        else nameEl.textContent = '--';
        nameEl.classList.toggle('off', knownFlags && !on);
    }
    if (onBtn) {
        onBtn.textContent = on ? 'ON' : 'OFF';
        onBtn.classList.toggle('active', on);
        onBtn.disabled = !knownFlags;
    }

    for (let p = 0; p < PARAM_COUNT; p++) {
        const el = knobEls[slot][p];
        if (!el) continue;
        const hasName = info.count > 0 && p < info.count;
        el.hidden = info.count > 0 && p >= info.count;
        const label = hasName && info.names[p] ? info.names[p] : 'PARAM ' + (p + 1);
        if (el.getAttribute('label') !== label) el.setAttribute('label', label);
        const mn = hasName ? info.min[p] : 0;
        let mx = hasName ? info.max[p] : 1023;
        if (mx <= mn) mx = mn + 1;
        if (el.getAttribute('min') !== String(mn)) el.setAttribute('min', String(mn));
        if (el.getAttribute('max') !== String(mx)) el.setAttribute('max', String(mx));
        const value = data.params[p];
        if (value !== null) {
            const key = slot * PARAM_COUNT + p;
            const pending = pendingSet.get(key);
            if (!pending || performance.now() >= pending.until || Math.abs(value - pending.value) <= 1) {
                setKnobDisplay(slot, p, value);
            }
        }
    }
}

function updateAllSlots() {
    for (let s = 0; s < SLOT_COUNT; s++) updateSlotUI(s);
}

$('segments').addEventListener('cc-change', (event) => {
    const detail = event.detail || {};
    const cc = Number(detail.cc);
    const value = Number(detail.value);
    if (!Number.isInteger(cc) || cc < 0 || cc >= SLOT_COUNT * PARAM_COUNT) return;
    if (!Number.isFinite(value)) return;
    const slot = Math.floor(cc / PARAM_COUNT);
    const param = cc % PARAM_COUNT;
    const info = slots[slot].info;
    const hasName = info.count > 0 && param < info.count;
    const mn = hasName ? info.min[param] : 0;
    let mx = hasName ? info.max[param] : 1023;
    if (mx <= mn) mx = mn + 1;
    const actual = Math.max(mn, Math.min(mx, Math.round(value)));
    let norm = 0;
    if (mx > mn) norm = Math.round(((actual - mn) * 1023) / (mx - mn));
    norm = Math.max(0, Math.min(1023, norm));
    const expected = mn + Math.round((norm * (mx - mn)) / 1023);
    pendingSet.set(cc, { value: expected, until: performance.now() + 2000 });
    setKnobDisplay(slot, param, actual);
    sendSysEx(CMD.SET_PARAM, [slot, param, norm & 0x7F, (norm >> 7) & 0x7F]);
});

for (let slot = 0; slot < SLOT_COUNT; slot++) {
    const btn = $('fx-on-' + slot);
    if (!btn) continue;
    btn.addEventListener('click', () => {
        const flags = slots[slot].fields[0];
        if (flags === null) return;
        const next = flags ^ 1;
        slots[slot].fields[0] = next;
        sendSysEx(CMD.SET_FIELD, [slot, 0, next & 0x7F, (next >> 7) & 0x7F]);
        updateSlotUI(slot);
    });
}

const xyPad = $('xyPad');
const xyDot = $('xyDot');
const padReadout = $('padReadout');
let padPointer = null;
let padLastSend = 0;

function padCoords(event) {
    const rect = xyPad.getBoundingClientRect();
    const x = Math.max(0, Math.min(1023, Math.round(((event.clientX - rect.left) / rect.width) * 1023)));
    const y = Math.max(0, Math.min(1023, Math.round(((event.clientY - rect.top) / rect.height) * 1023)));
    return [x, y];
}

function sendPad(x, y, down) {
    xyDot.style.left = ((x / 1023) * 100) + '%';
    xyDot.style.top = ((y / 1023) * 100) + '%';
    xyPad.classList.toggle('active', !!down);
    padReadout.textContent = 'X ' + x + ' Y ' + y;
    sendSysEx(CMD.SET_TOUCH, [x & 0x7F, (x >> 7) & 0x7F, y & 0x7F, (y >> 7) & 0x7F, down ? 1 : 0]);
}

xyPad.addEventListener('pointerdown', (event) => {
    event.preventDefault();
    padPointer = event.pointerId;
    try { xyPad.setPointerCapture(event.pointerId); } catch (e) {}
    const [x, y] = padCoords(event);
    padLastSend = performance.now();
    sendPad(x, y, true);
});

xyPad.addEventListener('pointermove', (event) => {
    if (padPointer !== event.pointerId) return;
    const now = performance.now();
    if (now - padLastSend < 30) return;
    padLastSend = now;
    const [x, y] = padCoords(event);
    sendPad(x, y, true);
});

function endPad(event) {
    if (padPointer !== event.pointerId) return;
    padPointer = null;
    const [x, y] = padCoords(event);
    try { xyPad.releasePointerCapture(event.pointerId); } catch (e) {}
    sendPad(x, y, false);
}

xyPad.addEventListener('pointerup', endPad);
xyPad.addEventListener('pointercancel', endPad);

menuBtn.addEventListener('click', () => openMenu(!menu.classList.contains('open')));
menuClose.addEventListener('click', () => openMenu(false));
menuOverlay.addEventListener('click', () => openMenu(false));
for (const item of document.querySelectorAll('.nav-item')) {
    item.addEventListener('click', () => showScene(item.dataset.scene));
}

$('connectBtn').addEventListener('click', connect);
$('btBtn').addEventListener('click', connectBluetooth);
$('pingBtn').addEventListener('click', () => sendSysEx(CMD.PING));
$('refreshNamesBtn').addEventListener('click', () => {
    sendSysEx(CMD.REFRESH_NAMES);
    requestAllInfo();
    addLog('Requested effect and parameter name refresh.', 'ok');
});
$('readProgramBtn').addEventListener('click', () => {
    sendSysEx(CMD.GET_PROG);
    requestNts3Program();
});
portSelect.addEventListener('change', () => {
    if (connected()) connectMidi();
});

makeKnobs();
updateAllSlots();
updateOverall();
