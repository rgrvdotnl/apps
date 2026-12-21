/* Logue Control: NTS-1 mkII Global settings over stock SysEx.
 *
 * Uses the loguectl library (vendor/logue.js, vendor/webmidi.js) for the
 * SysEx protocol and the Web MIDI transport. Only NTS-1 mkII port groups are
 * exposed to the Logue session, so other connected KORG devices are not sent
 * any MIDI messages. */

import {
    Logue,
    GLOBAL_SETTINGS,
    deviceName,
    hex,
} from './vendor/logue.js';
import { requestWebMidi, webMidiAccess } from './vendor/webmidi.js?v=2';

const GROUPS = [
    { title: 'Audio Input', ids: [0, 1, 2, 3] },
    { title: 'Sync & Tempo', ids: [4, 5, 6, 7, 12] },
    { title: 'MIDI', ids: [8, 9, 10, 11] },
    { title: 'System', ids: [13, 14] },
];

const $ = (id) => document.getElementById(id);

const connection = $('connection');
const connectionText = $('connectionText');
const deviceSelect = $('device');
const connectBtn = $('connect');
const deviceMeta = $('deviceMeta');
const globalsEl = $('globals');
const globalState = $('globalState');
const readBtn = $('read');
const writeBtn = $('write');
const revertBtn = $('revert');
const dirtyNote = $('dirtyNote');
const logBox = $('log');

let midiAccess = null;       // the browser MIDIAccess, once granted
let midiDevices = [];        // NTS-1 mkII device names
let logue = null;            // Logue session for the selected mkII
let selectedName = null;
let channel = null;          // Global MIDI channel 1..16, from the last read
let loadedValues = null;     // values last read from / written to the device
let busy = false;
let logLines = 0;

const selects = new Map();   // setting id -> <select>

/* ---------------------------------------------------------------- logging */

function log(text, cls) {
    if (!text) return;
    if (logLines === 0) logBox.innerHTML = '';
    const line = document.createElement('div');
    if (cls) line.className = cls;
    line.textContent = (cls === 'err' ? 'error: ' : cls === 'ok' ? 'ok: ' : '') + text;
    logBox.appendChild(line);
    if (++logLines > 150) {
        logBox.removeChild(logBox.firstChild);
        logLines--;
    }
    logBox.scrollTop = logBox.scrollHeight;
}

/* ------------------------------------------------------------ connection */

function setConnection(on, text) {
    connection.classList.toggle('connected', on);
    document.body.classList.toggle('connected', on);
    connectionText.textContent = text;
}

function setMeta(text, cls) {
    deviceMeta.textContent = text;
    deviceMeta.className = 'status-item' + (cls ? ' ' + cls : '');
}

/* A browser can name the two NTS-1 mkII USB MIDI ports differently, for
 * example "NTS-1 digital kit mkII MIDI 1" and "... MIDI 2", or group them
 * with a colon. Put every mkII port under one label so all output/input
 * pairs can be tried. Ports of other devices never match "mkII". */
function mkiiLabel(port) {
    const name = String((port && port.name) || '');
    if (!/mkII/i.test(name)) return null;
    const base = deviceName(port);
    const label = base.replace(/\s+(?:MIDI|Port|IN|OUT|I\/O)\s*\d+\s*$/i, '').trim();
    return label || base;
}

function listMkiiDevices(access) {
    const { outputs, inputs } = access.ports();
    const labels = new Set();
    for (const output of outputs) {
        const label = mkiiLabel(output);
        if (label) labels.add(label);
    }
    for (const input of inputs) {
        const label = mkiiLabel(input);
        if (label) labels.add(label);
    }
    return [...labels].filter((label) =>
        outputs.some((o) => mkiiLabel(o) === label) &&
        inputs.some((i) => mkiiLabel(i) === label));
}

/* A Logue transport that exposes only the chosen NTS-1 mkII's ports. */
function accessForDevice(name) {
    const full = webMidiAccess(midiAccess);
    return {
        ports() {
            const { outputs, inputs } = full.ports();
            return {
                outputs: outputs.filter((o) => mkiiLabel(o) === name),
                inputs: inputs.filter((i) => mkiiLabel(i) === name),
            };
        },
        onchange(handler) {
            /* A browser can raise statechange when an input port is opened or
             * closed by the probe itself; that is not a device change. Only
             * forward an event when the port list really changed. */
            const snapshot = () => {
                const { outputs, inputs } = full.ports();
                return outputs.map((o) => 'o:' + o.id).join(',') + '|' +
                    inputs.map((i) => 'i:' + i.id).join(',');
            };
            let last = snapshot();
            return full.onchange(() => {
                const now = snapshot();
                if (now === last) return;
                last = now;
                handler();
            });
        },
    };
}

function refreshDevices() {
    if (!midiAccess) return;
    const full = webMidiAccess(midiAccess);
    midiDevices = listMkiiDevices(full);
    const previous = deviceSelect.value;
    deviceSelect.innerHTML = '';
    if (!midiDevices.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = 'No NTS-1 mkII found';
        deviceSelect.appendChild(option);
        deviceSelect.disabled = true;
        return;
    }
    for (const name of midiDevices) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        deviceSelect.appendChild(option);
    }
    deviceSelect.disabled = false;
    if (midiDevices.includes(previous)) deviceSelect.value = previous;
    else if (selectedName && midiDevices.includes(selectedName)) deviceSelect.value = selectedName;
    else deviceSelect.value = midiDevices[0];
}

function status(kind, found) {
    if (kind === 'looking') {
        setConnection(false, 'Looking…');
        setMeta('Looking for the NTS-1 mkII…');
    } else if (kind === 'ports-changed') {
        log('MIDI ports changed.');
        refreshDevices();
        if (!midiDevices.includes(selectedName)) {
            logue = null;
            selectedName = null;
            setConnection(false, 'Disconnected');
            setMeta('Device removed. Press Connect MIDI again.');
            updateControls();
        }
    } else if (kind === 'found') {
        setConnection(true, 'Connected');
        setMeta(selectedName + ' · family ' + hex(found.family, 2) +
            ' · SDK ' + found.major + '.' + found.minor, 'connected');
    } else if (kind === 'none') {
        setConnection(false, 'Disconnected');
    }
}

async function useDevice(name) {
    if (!midiAccess || !name) return;
    if (!/mkII/i.test(name)) {
        log('Refusing to use a device that is not an NTS-1 mkII: ' + name, 'err');
        return;
    }
    selectedName = name;
    channel = null;
    loadedValues = null;
    let ready = false;
    setBusy(true);
    setMeta('Connecting to ' + name + '…');
    try {
        logue = new Logue({
            access: accessForDevice(name),
            log,
            onStatus: status,
        });
        const found = await logue.findDevice();
        if (!found || logue.family !== 0x73) {
            log('That port did not answer as an NTS-1 mkII (family 0x73).', 'err');
            setMeta('The NTS-1 mkII did not answer SysEx. Check the USB cable, the device power, and that SysEx permission is allowed.');
            logue = null;
            setConnection(false, 'Disconnected');
        } else {
            setConnection(true, 'Connected');
            ready = true;
        }
    } catch (e) {
        log((e.code ? e.code + ': ' : '') + e.message, 'err');
        setMeta(e.message);
        logue = null;
        setConnection(false, 'Disconnected');
    } finally {
        setBusy(false);
        updateControls();
    }
    /* Always read the settings straight after a successful connect. */
    if (ready) await readGlobals();
}

async function connect() {
    connectBtn.disabled = true;
    setConnection(false, 'Connecting…');
    setMeta('Requesting MIDI access with SysEx…');
    log('Requesting Web MIDI access with SysEx…');
    try {
        midiAccess = await requestWebMidi({ sysex: true });
        log('MIDI access granted. ' + midiAccess.outputs.size + ' output(s), ' +
            midiAccess.inputs.size + ' input(s).');
        const outNames = Array.from(midiAccess.outputs.values(), (p) => p.name);
        const inNames = Array.from(midiAccess.inputs.values(), (p) => p.name);
        log('Ports: out=[' + outNames.join(', ') + '] in=[' + inNames.join(', ') + ']');
        if (midiAccess.sysexEnabled === false) {
            const msg = 'MIDI was granted, but SysEx is disabled or not permitted by this browser. ' +
                'Allow SysEx (Chrome/Edge usually prompt) and press Connect MIDI again.';
            log(msg, 'err');
            setMeta(msg);
            setConnection(false, 'No SysEx');
            return;
        }
        refreshDevices();
        if (!midiDevices.length) {
            log('No NTS-1 mkII MIDI port found. Only NTS-1 mkII devices are supported and offered.', 'err');
            setMeta('No NTS-1 mkII found. Connect an NTS-1 mkII and press Connect MIDI again.');
            setConnection(false, 'Disconnected');
            return;
        }
        await useDevice(deviceSelect.value);
    } catch (e) {
        const message = e.message || String(e);
        log(message, 'err');
        setMeta(message);
        setConnection(false, 'Disconnected');
    } finally {
        connectBtn.disabled = false;
    }
}

/* --------------------------------------------------------------- settings */

function buildForm() {
    globalsEl.innerHTML = '';
    for (const group of GROUPS) {
        const section = document.createElement('div');
        section.className = 'group';
        const heading = document.createElement('h3');
        heading.textContent = group.title;
        section.appendChild(heading);
        for (const id of group.ids) {
            const setting = GLOBAL_SETTINGS[id];
            if (!setting) continue;
            const row = document.createElement('div');
            row.className = 'setting';
            const label = document.createElement('label');
            label.textContent = setting.name;
            label.htmlFor = 'g' + setting.id;
            const select = document.createElement('select');
            select.id = 'g' + setting.id;
            select.dataset.setting = String(setting.id);
            setting.options.forEach((text, index) => {
                const option = document.createElement('option');
                option.value = String(index);
                option.textContent = text;
                select.appendChild(option);
            });
            select.disabled = true;
            select.onchange = updateDirty;
            selects.set(setting.id, select);
            row.append(label, select);
            section.appendChild(row);
        }
        globalsEl.appendChild(section);
    }
}

function readFormValues() {
    return GLOBAL_SETTINGS.map((setting) => {
        const select = selects.get(setting.id);
        return select ? Number(select.value) : 0;
    });
}

function applyValues(values) {
    for (const setting of GLOBAL_SETTINGS) {
        const select = selects.get(setting.id);
        if (select && values[setting.id] !== undefined) {
            select.value = String(values[setting.id]);
        }
    }
    updateDirty();
}

function isDirty() {
    if (!loadedValues) return false;
    return readFormValues().some((value, index) => value !== loadedValues[index]);
}

function updateDirty() {
    const dirty = isDirty();
    dirtyNote.textContent = dirty ? 'Unsaved changes' : '';
    globalState.classList.toggle('dirty', dirty);
    if (!busy) {
        writeBtn.disabled = !(logue && loadedValues && dirty);
        revertBtn.disabled = !(logue && loadedValues && dirty);
    }
}

function updateControls() {
    const ready = !busy && !!logue && logue.family === 0x73;
    readBtn.disabled = !ready;
    for (const select of selects.values()) select.disabled = !ready;
    writeBtn.disabled = !(ready && loadedValues && isDirty());
    revertBtn.disabled = !(ready && loadedValues && isDirty());
    if (!ready) {
        dirtyNote.textContent = '';
        globalState.classList.remove('dirty');
    }
}

function setBusy(on) {
    busy = on;
    connectBtn.disabled = on;
    deviceSelect.disabled = on || !midiDevices.length;
    readBtn.disabled = on;
    writeBtn.disabled = on;
    revertBtn.disabled = on;
    for (const select of selects.values()) select.disabled = on;
}

/* ----------------------------------------------------------------- actions */

async function readGlobals() {
    if (!logue || logue.family !== 0x73) return;
    setBusy(true);
    try {
        globalState.textContent = 'Reading…';
        const result = await logue.readGlobals();
        channel = result.channel;
        loadedValues = result.values.slice();
        applyValues(loadedValues);
        globalState.textContent = 'Channel ' + channel + ' · 15 settings';
        globalState.classList.add('live');
        log('Read ' + loadedValues.length + ' Global settings from channel ' + channel + '.', 'ok');
    } catch (e) {
        globalState.textContent = 'Read failed';
        globalState.classList.remove('live');
        log((e.code ? e.code + ': ' : '') + e.message, 'err');
    } finally {
        setBusy(false);
        updateControls();
    }
}

async function writeGlobals() {
    if (!logue || logue.family !== 0x73 || !loadedValues) return;
    const values = readFormValues();
    const changes = GLOBAL_SETTINGS
        .filter((setting) => values[setting.id] !== loadedValues[setting.id])
        .map((setting) => setting.key + ': ' + setting.options[loadedValues[setting.id]] +
             ' -> ' + setting.options[values[setting.id]]);
    if (!changes.length) {
        log('No changes to write.');
        return;
    }
    const question = 'Write Global settings to the NTS-1 mkII?\n\n' + changes.join('\n') +
        '\n\nDo not disconnect the device while it saves. Restart the NTS-1 mkII to apply.';
    if (!window.confirm(question)) return;
    setBusy(true);
    writeBtn.disabled = true;
    try {
        const result = await logue.writeGlobals(values, { channel });
        channel = result.channel;
        loadedValues = result.values.slice();
        applyValues(loadedValues);
        globalState.textContent = 'Saved · channel ' + channel;
        globalState.classList.add('live');
        log('Wrote Global settings; read-back matched. Restart the NTS-1 mkII to apply.', 'ok');
    } catch (e) {
        log((e.code ? e.code + ': ' : '') + e.message, 'err');
    } finally {
        setBusy(false);
        updateControls();
    }
}

function revertGlobals() {
    if (!loadedValues) return;
    applyValues(loadedValues);
    log('Reverted to the last values read from the device.');
}

/* ------------------------------------------------------------------ wiring */

buildForm();
updateControls();

connectBtn.onclick = () => connect();
deviceSelect.onchange = () => {
    if (deviceSelect.value) useDevice(deviceSelect.value);
};
readBtn.onclick = () => readGlobals();
writeBtn.onclick = () => writeGlobals();
revertBtn.onclick = () => revertGlobals();

log('Press "Connect MIDI", allow SysEx access, then "Read from device".');
