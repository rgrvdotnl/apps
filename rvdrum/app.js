/*
 * RVDrum patch designer.
 *
 * The page speaks the standard regroove_synth_* worklet protocol: one patch,
 * note_on triggers the whole patch, and parameter changes are normalized 0..1.
 * The six parts are layers of the patch; PART and LAYER only choose what the
 * controls edit.
 *
 * Presets are either in this browser's localStorage or a 232-byte .rvdrum file
 * (synth/synth_volca_drum_patch.h) that the drumlogue unit reads from its
 * Programs folder.
 */

const PARAMS = {
    part:      { index: 0,  enum: 6 },
    layer:     { index: 1,  enum: 2 },
    wave:      { index: 2,  enum: 5 },
    mod:       { index: 3,  enum: 3 },
    env:       { index: 4,  enum: 3 },
    pitch:     { index: 5 },
    level:     { index: 6 },
    modamt:    { index: 7 },
    modrate:   { index: 8 },
    atk1:      { index: 9 },
    rel1:      { index: 10 },
    atk2:      { index: 11 },
    rel2:      { index: 12 },
    gain:      { index: 13 },
    bitred:    { index: 14 },
    fold:      { index: 15 },
    drive:     { index: 16 },
    pquant:    { index: 17, enum: 2 },
    pan:       { index: 18, part: true },
    send:      { index: 19, part: true },
    partlevel: { index: 20, part: true },
    master:    { index: 21, global: true },
    wgdecay:   { index: 22, global: true },
    wgtune:    { index: 23, global: true },
    wgbody:    { index: 24, global: true },
};

const PART_LEVELS = [1.0, 0.8, 0.8, 0.7, 0.6, 0.9];

const PATCH_MAGIC = 'RVDRUM01';
const PATCH_VERSION = 1;
const PATCH_SIZE = 268;
const PATCH_PARTS = 6;
const PATCH_LAYERS = 2;
const PATCH_NAME_LEN = 32;
const PRESET_STORAGE = 'rvdrum.presets';

/* Must match VdLayerPatch in synth/synth_volca_drum_patch.h, in order. */
const LAYER_FIELDS = [
    'wave', 'mod', 'env', 'pquant',
    'pitch', 'level', 'modamt', 'modrate',
    'atk1', 'rel1', 'atk2', 'rel2',
    'gain', 'bitred', 'fold', 'drive',
];
const ENUM_MAX = { wave: 4, mod: 2, env: 2, pquant: 1 };

/* Mirrors the default patch in synth/synth_volca_drum.c. */
function defaultLayer(part, layer) {
    const d = {
        wave: 0, mod: 0, env: 0, pitch: 0.5, level: 0.8,
        modamt: 0, modrate: 0.5,
        atk1: 0, rel1: 0.5, atk2: 0.5, rel2: 0.5,
        gain: 0.3, bitred: 0, fold: 0, drive: 0.2, pquant: 0,
    };
    if (layer === 1) {
        d.level = 0;
        return d;
    }
    const overrides = {
        0: { pitch: 0.30, level: 1.0, rel1: 0.35, env: 1, modamt: 0.18, modrate: 0.08, drive: 0.3 },
        1: { wave: 4, pitch: 0.78, level: 0.35, rel1: 0.035, env: 0 },
        2: { wave: 3, pitch: 0.55, level: 0.45, rel1: 0.22, env: 1 },
        3: { pitch: 0.45, level: 0.35, rel1: 0.18, env: 1 },
        4: { wave: 4, pitch: 0.88, level: 0.18, rel1: 0.12, env: 0 },
        5: { pitch: 0.18, level: 0.55, rel1: 0.45, env: 1 },
    };
    Object.assign(d, overrides[part] || {});
    return d;
}

const state = {
    part: 0,
    layer: 0,
    velocity: 0.9,
    master: 0.8,
    wg: { decay: 0.6, tune: 0.4, body: 0.5 },
    parts: Array.from({ length: 6 }, (_, p) => ({
        pan: 0.5,
        send: 0.3,
        partlevel: PART_LEVELS[p],
        layers: [defaultLayer(p, 0), defaultLayer(p, 1)],
    })),
};

const partSelect = document.getElementById('partSelect');
const layerSelect = document.getElementById('layerSelect');
const velocityInput = document.getElementById('velocity');
const velocityValue = document.getElementById('velocityValue');
const statusEl = document.getElementById('status');
const indicator = document.getElementById('indicator');
const indicatorLabel = document.getElementById('indicatorLabel');
const presetNameInput = document.getElementById('presetName');
const presetList = document.getElementById('presetList');
const importFile = document.getElementById('importFile');
const factoryList = document.getElementById('factoryList');

let audioContext = null;
let node = null;
let moduleCode = null;
let wasmBytes = null;
let wasmSent = false;
let audioReady = false;
let startPromise = null;
let readyPromise = null;
let readyResolve = null;
const pendingNotes = [];

function setStatus(text) {
    statusEl.textContent = text;
}

function setIndicator(mode, label) {
    indicator.className = `indicator ${mode}`;
    indicatorLabel.textContent = label;
}

function getValue(key) {
    if (key === 'wgdecay') return state.wg.decay;
    if (key === 'wgtune') return state.wg.tune;
    if (key === 'wgbody') return state.wg.body;
    if (PARAMS[key].part) return state.parts[state.part][key];
    if (PARAMS[key].global) return state.master;
    return state.parts[state.part].layers[state.layer][key];
}

function setValue(key, value) {
    if (key === 'wgdecay') { state.wg.decay = value; return; }
    if (key === 'wgtune') { state.wg.tune = value; return; }
    if (key === 'wgbody') { state.wg.body = value; return; }
    if (PARAMS[key].part) state.parts[state.part][key] = value;
    else if (PARAMS[key].global) state.master = value;
    else state.parts[state.part].layers[state.layer][key] = value;
}

function sendParam(key, value) {
    if (!node) return;
    const def = PARAMS[key];
    const normalized = def.enum ? value / (def.enum - 1) : value;
    node.port.postMessage({ type: 'setParam', data: { index: def.index, value: normalized } });
}

function sendAll() {
    if (!node) return;
    sendParam('part', state.part);
    sendParam('layer', state.layer);
    for (const key of Object.keys(PARAMS)) {
        if (key === 'part' || key === 'layer') continue;
        sendParam(key, getValue(key));
    }
}

/* A patch is all six parts and both layers, not the selected one. The ABI
 * addresses parameters through PART/LAYER, so walk every part and layer and
 * restore the edit selection afterwards. */
function sendPatch() {
    if (!node) return;
    for (let part = 0; part < 6; ++part) {
        for (let layer = 0; layer < 2; ++layer) {
            sendParam('part', part);
            sendParam('layer', layer);
            const l = state.parts[part].layers[layer];
            for (const key of LAYER_FIELDS) sendParam(key, l[key]);
        }
        sendParam('part', part);
        sendParam('pan', state.parts[part].pan);
        sendParam('send', state.parts[part].send);
        sendParam('partlevel', state.parts[part].partlevel);
    }
    sendParam('master', state.master);
    sendParam('wgdecay', state.wg.decay);
    sendParam('wgtune', state.wg.tune);
    sendParam('wgbody', state.wg.body);
    sendParam('part', state.part);
    sendParam('layer', state.layer);
}

function formatValue(key) {
    return Number(getValue(key)).toFixed(2);
}

function updateDisplay(key) {
    const el = document.querySelector(`[data-value="${key}"]`);
    if (el) el.textContent = formatValue(key);
}

function refreshControls() {
    partSelect.value = String(state.part);
    layerSelect.value = String(state.layer);
    for (const el of document.querySelectorAll('[data-param]')) {
        const key = el.dataset.param;
        const value = getValue(key);
        if (PARAMS[key].enum) el.value = String(value);
        else {
            el.value = String(value);
            updateDisplay(key);
        }
    }
    velocityInput.value = String(state.velocity);
    velocityValue.textContent = state.velocity.toFixed(2);
}

function onControl(key, value) {
    setValue(key, value);
    sendParam(key, value);
    if (!PARAMS[key].enum) updateDisplay(key);
}

function bindControls() {
    for (const el of document.querySelectorAll('[data-param]')) {
        const key = el.dataset.param;
        if (PARAMS[key].enum) {
            el.addEventListener('change', () => onControl(key, parseInt(el.value, 10)));
        } else {
            el.addEventListener('input', () => onControl(key, parseFloat(el.value)));
        }
    }

    partSelect.addEventListener('change', () => {
        state.part = parseInt(partSelect.value, 10);
        refreshControls();
        sendAll();
    });
    layerSelect.addEventListener('change', () => {
        state.layer = parseInt(layerSelect.value, 10);
        refreshControls();
        sendAll();
    });
    velocityInput.addEventListener('input', () => {
        state.velocity = parseFloat(velocityInput.value);
        velocityValue.textContent = state.velocity.toFixed(2);
    });
}

function noteOn(note) {
    if (!node) return;
    node.port.postMessage({ type: 'noteOn', data: { note, velocity: state.velocity } });
}

function noteOff(note) {
    if (!node) return;
    node.port.postMessage({ type: 'noteOff', data: { note } });
}

async function loadWasm() {
    if (moduleCode && wasmBytes) return;
    /* Bump this when plugins/VolcaDrum is rebuilt, or a browser can keep the
     * old rvdrum.wasm after the engine changes. */
    const version = '4';
    const [js, wasm] = await Promise.all([
        fetch(`rvdrum.js?v=${version}`).then((r) => {
            if (!r.ok) throw new Error(`rvdrum.js: ${r.status}`);
            return r.text();
        }),
        fetch(`rvdrum.wasm?v=${version}`).then((r) => {
            if (!r.ok) throw new Error(`rvdrum.wasm: ${r.status}`);
            return r.arrayBuffer();
        }),
    ]);
    moduleCode = js;
    wasmBytes = wasm;
}

function sendWasm() {
    if (wasmSent || !node || !moduleCode) return;
    wasmSent = true;
    node.port.postMessage({
        type: 'wasmBytes',
        data: {
            jsCode: moduleCode,
            wasmBytes,
            engineId: 0,
            sampleRate: audioContext.sampleRate,
        },
    });
}

function onWorkletMessage(event) {
    const message = event.data;
    if (message.type === 'needWasm') {
        loadWasm().then(sendWasm).catch((err) => {
            console.error(err);
            setStatus(`engine load failed: ${err.message}`);
            setIndicator('error', 'ERROR');
        });
    } else if (message.type === 'ready') {
        audioReady = true;
        if (readyResolve) {
            readyResolve();
            readyResolve = null;
        }
        setIndicator('ready', 'READY');
        refreshControls();
        sendPatch();
        const notes = pendingNotes.splice(0);
        for (const note of notes) noteOn(note);
    }
}

async function startAudio() {
    if (audioReady) return;
    if (audioContext) {
        await audioContext.resume();
        if (readyPromise) await readyPromise;
        return;
    }
    try {
        setIndicator('loading', 'LOADING');
        audioContext = new AudioContext();
        await audioContext.audioWorklet.addModule('../replugged/worklets/synth-worklet-processor.js');
        node = new AudioWorkletNode(audioContext, 'synth-worklet-processor', {
            outputChannelCount: [2],
        });
        node.connect(audioContext.destination);
        node.port.onmessage = onWorkletMessage;
        readyPromise = new Promise((resolve) => { readyResolve = resolve; });
        await audioContext.resume();
        await loadWasm();
        sendWasm();
        await readyPromise;
    } catch (err) {
        console.error(err);
        startPromise = null;
        setStatus(`audio failed: ${err.message}`);
        setIndicator('error', 'ERROR');
    }
}

function ensureAudio() {
    if (audioReady) return Promise.resolve();
    if (!startPromise) startPromise = startAudio();
    return startPromise;
}

function playNote(note) {
    if (audioReady && node) {
        noteOn(note);
        return;
    }
    if (!pendingNotes.includes(note)) pendingNotes.push(note);
    ensureAudio();
}

function clamp01(value) {
    return Math.min(1, Math.max(0, value));
}

function clampInt(value, low, high) {
    return Math.min(high, Math.max(low, value));
}

function copyState() {
    return {
        name: presetNameInput.value.trim(),
        master: state.master,
        wg: { decay: state.wg.decay, tune: state.wg.tune, body: state.wg.body },
        parts: JSON.parse(JSON.stringify(state.parts)),
    };
}

/* 268-byte layout, matching synth/synth_volca_drum_patch.h. */
function patchToBytes(name = '') {
    const buffer = new ArrayBuffer(PATCH_SIZE);
    const view = new DataView(buffer);
    for (let i = 0; i < 8; ++i) view.setUint8(i, PATCH_MAGIC.charCodeAt(i));
    view.setUint16(8, PATCH_VERSION, true);
    view.setUint16(10, PATCH_SIZE, true);
    view.setUint8(12, PATCH_PARTS);
    view.setUint8(13, PATCH_LAYERS);
    view.setUint8(14, Math.round(clamp01(state.master) * 100));
    view.setUint8(15, Math.round(clamp01(state.wg.decay) * 100));
    view.setUint8(16, Math.round(clamp01(state.wg.tune) * 100));
    view.setUint8(17, Math.round(clamp01(state.wg.body) * 100));
    view.setUint8(18, 0);
    view.setUint8(19, 0);

    let offset = 20;
    for (let part = 0; part < PATCH_PARTS; ++part) {
        const p = state.parts[part];
        for (let layer = 0; layer < PATCH_LAYERS; ++layer) {
            const l = p.layers[layer];
            for (const key of LAYER_FIELDS) {
                const byte = ENUM_MAX[key] !== undefined
                    ? clampInt(Math.round(l[key]), 0, ENUM_MAX[key])
                    : Math.round(clamp01(l[key]) * 100);
                view.setUint8(offset++, byte);
            }
        }
        view.setUint8(offset++, Math.round(clamp01(p.pan) * 100));
        view.setUint8(offset++, Math.round(clamp01(p.send) * 100));
        view.setUint8(offset++, Math.round(clamp01(p.partlevel) * 100));
        view.setUint8(offset++, 0);
    }

    const encoded = new TextEncoder().encode(name);
    for (let i = 0; i < PATCH_NAME_LEN - 1; ++i)
        view.setUint8(236 + i, i < encoded.length ? encoded[i] : 0);
    view.setUint8(236 + PATCH_NAME_LEN - 1, 0);

    return new Uint8Array(buffer);
}

function bytesToPatch(buffer) {
    if (buffer.byteLength < PATCH_SIZE) throw new Error('patch is too short');
    const view = new DataView(buffer);
    let magic = '';
    for (let i = 0; i < 8; ++i) magic += String.fromCharCode(view.getUint8(i));
    if (magic !== PATCH_MAGIC) throw new Error('not a .rvdrum patch');
    if (view.getUint16(8, true) !== PATCH_VERSION) throw new Error('unsupported patch version');
    if (view.getUint16(10, true) !== PATCH_SIZE) throw new Error('unexpected patch size');
    if (view.getUint8(12) !== PATCH_PARTS || view.getUint8(13) !== PATCH_LAYERS)
        throw new Error('unexpected patch shape');

    const parts = [];
    let offset = 20;
    for (let part = 0; part < PATCH_PARTS; ++part) {
        const layers = [];
        for (let layer = 0; layer < PATCH_LAYERS; ++layer) {
            const l = {};
            for (const key of LAYER_FIELDS) {
                const byte = view.getUint8(offset++);
                l[key] = ENUM_MAX[key] !== undefined
                    ? clampInt(byte, 0, ENUM_MAX[key])
                    : clamp01(byte / 100);
            }
            layers.push(l);
        }
        const pan = clamp01(view.getUint8(offset++) / 100);
        const send = clamp01(view.getUint8(offset++) / 100);
        const partlevel = clamp01(view.getUint8(offset++) / 100);
        offset++; /* reserved */
        parts.push({ pan, send, partlevel, layers });
    }
    let name = '';
    for (let i = 0; i < PATCH_NAME_LEN; ++i) {
        const byte = view.getUint8(236 + i);
        if (!byte) break;
        name += String.fromCharCode(byte);
    }
    const wg = {
        decay: clamp01(view.getUint8(15) / 100),
        tune: clamp01(view.getUint8(16) / 100),
        body: clamp01(view.getUint8(17) / 100),
    };
    return { parts, master: clamp01(view.getUint8(14) / 100), name, wg };
}

function applyPatch(patch) {
    if (!patch || !Array.isArray(patch.parts) || patch.parts.length !== PATCH_PARTS)
        throw new Error('patch is incomplete');
    state.parts = JSON.parse(JSON.stringify(patch.parts));
    state.master = patch.master;
    state.wg = patch.wg
        ? { decay: clamp01(patch.wg.decay), tune: clamp01(patch.wg.tune), body: clamp01(patch.wg.body) }
        : { decay: 0.6, tune: 0.4, body: 0.5 };
    presetNameInput.value = patch.name || '';
    state.part = 0;
    state.layer = 0;
    refreshControls();
    sendPatch();
}

function readPresets() {
    try {
        const raw = localStorage.getItem(PRESET_STORAGE);
        const parsed = raw ? JSON.parse(raw) : {};
        return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    } catch (err) {
        return {};
    }
}

function writePresets(presets) {
    try {
        localStorage.setItem(PRESET_STORAGE, JSON.stringify(presets));
    } catch (err) {
        /* private browsing or a full quota: the patch still downloads. */
    }
}

let browserPresets = readPresets();

function refreshPresetList(selected) {
    const names = Object.keys(browserPresets).sort((a, b) => a.localeCompare(b));
    presetList.innerHTML = '';
    const none = document.createElement('option');
    none.value = '';
    none.textContent = names.length ? '(choose)' : '(none)';
    presetList.appendChild(none);
    for (const name of names) {
        const option = document.createElement('option');
        option.value = name;
        option.textContent = name;
        presetList.appendChild(option);
    }
    if (selected && names.includes(selected)) presetList.value = selected;
}

function saveBrowserPreset() {
    const name = presetNameInput.value.trim() ||
        `Patch ${Object.keys(browserPresets).length + 1}`;
    browserPresets[name] = copyState();
    writePresets(browserPresets);
    presetNameInput.value = name;
    refreshPresetList(name);
}

function loadBrowserPreset() {
    const name = presetList.value;
    if (!name || !browserPresets[name]) return;
    try {
        applyPatch(browserPresets[name]);
        if (!presetNameInput.value) presetNameInput.value = name;
    } catch (err) {
        setStatus(`load failed: ${err.message}`);
    }
}

function deleteBrowserPreset() {
    const name = presetList.value;
    if (!name) return;
    delete browserPresets[name];
    writePresets(browserPresets);
    refreshPresetList();
    if (presetNameInput.value === name) presetNameInput.value = '';
}

function downloadPatch() {
    const raw = presetNameInput.value.trim() || 'rvdrum_patch';
    const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '_')
                    .replace(/^_+|_+$/g, '')
                    .slice(0, 40) || 'rvdrum_patch';
    const blob = new Blob([patchToBytes(raw)], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${safe}.rvdrum`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
}

async function loadFactoryPreset() {
    const name = factoryList.value;
    if (!name) return;
    try {
        const response = await fetch(`presets/${name}.rvdrum?v=8`);
        if (!response.ok) throw new Error(`${response.status}`);
        applyPatch(bytesToPatch(await response.arrayBuffer()));
    } catch (err) {
        setStatus(`factory load failed: ${err.message}`);
    }
}

function bindPresets() {
    document.getElementById('savePreset').addEventListener('click', saveBrowserPreset);
    document.getElementById('loadPreset').addEventListener('click', loadBrowserPreset);
    document.getElementById('deletePreset').addEventListener('click', deleteBrowserPreset);
    document.getElementById('downloadPreset').addEventListener('click', downloadPatch);
    document.getElementById('importPreset').addEventListener('click', () => importFile.click());
    document.getElementById('loadFactory').addEventListener('click', loadFactoryPreset);
    presetList.addEventListener('change', () => {
        if (presetList.value) presetNameInput.value = presetList.value;
    });
    importFile.addEventListener('change', async () => {
        const file = importFile.files && importFile.files[0];
        if (!file) return;
        try {
            applyPatch(bytesToPatch(await file.arrayBuffer()));
            if (!presetNameInput.value)
                presetNameInput.value = file.name.replace(/\.rvdrum$/i, '');
        } catch (err) {
            setStatus(`import failed: ${err.message}`);
        } finally {
            importFile.value = '';
        }
    });
}

function bindButtons() {
    document.getElementById('triggerBtn').addEventListener('click', () => {
        playNote(60);
        window.setTimeout(() => noteOff(60), 40);
    });
    document.getElementById('allOffBtn').addEventListener('click', () => {
        if (node) node.port.postMessage({ type: 'allNotesOff' });
    });
}

bindControls();
bindButtons();
bindPresets();
refreshControls();
refreshPresetList();
