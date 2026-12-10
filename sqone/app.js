/* SPDX-License-Identifier: MIT */
(function () {
    'use strict';

    const MidiFileLoader = (typeof window !== 'undefined' && window.MidiFileLoader) ||
        (typeof module !== 'undefined' && module.exports
            ? require('./midi-file.js')
            : null);

    const STEP_COUNT = 8;
    const BANK_COUNT = 2;
    const TOTAL_STEPS = STEP_COUNT * BANK_COUNT;
    const MIN_NOTE = 24;          // C1
    const MAX_NOTE = 96;          // C7
    const ROW_HEIGHT = 5;         // pixels per semitone in the piano roll
    const DEFAULT_LENGTH = 0.9;   // steps
    const LOOKAHEAD_MS = 180;
    const SCHEDULER_MS = 25;
    const NOTE_OFF_MS = 5;
    const START_DELAY_MS = 60;
    const DOUBLE_STOP_MS = 500;
    const STORAGE_KEY = 'sqone.pattern.v1';

    const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F',
        'F#', 'G', 'G#', 'A', 'A#', 'B'];

    const RATES = {
        '16': { label: '1/16', stepsPerBeat: 4 },
        '8': { label: '1/8', stepsPerBeat: 2 },
        '4': { label: '1/4', stepsPerBeat: 1 }
    };

    /* nanoKONTROL2 default CC assignments (CC mode). */
    const NANO = {
        faderBase: 0,       // faders 1-8  -> CC 0-7
        knobBase: 16,       // knobs 1-8   -> CC 16-23
        muteBase: 48,       // mute 1-8    -> CC 48-55
        set: 60,            // marker set
        play: 41,
        stop: 42,
        rewind: 43,
        forward: 44,
        cycle: 46,
        trackLeft: 58,
        trackRight: 59
    };

    const DEFAULT_NOTES = [60, 64, 67, 71, 72, 67, 64, 60];
    const DEFAULT_NOTES_B = [60, 63, 67, 70, 72, 70, 67, 63];
    const PLAY_MODES = ['A', 'B', 'AB'];

    /* Pure helpers ------------------------------------------------------- */

    function clamp(value, min, max) {
        return Math.min(max, Math.max(min, value));
    }

    function clampInt(value, min, max) {
        return clamp(Math.round(Number(value) || 0), min, max);
    }

    function noteName(note) {
        const index = ((note % 12) + 12) % 12;
        const octave = Math.floor(note / 12) - 1;
        return `${NOTE_NAMES[index]}${octave}`;
    }

    function knobToNote(value) {
        const v = clamp(Number(value) || 0, 0, 127);
        return MIN_NOTE + Math.round((v / 127) * (MAX_NOTE - MIN_NOTE));
    }

    function faderToLength(value) {
        const v = clamp(Number(value) || 0, 0, 127);
        return Math.round((0.1 + (v / 127) * 7.9) * 100) / 100;
    }

    function stepsPerBeat(rate) {
        return (RATES[rate] || RATES['16']).stepsPerBeat;
    }

    function stepMsFor(bpm, rate) {
        const safeBpm = clamp(Number(bpm) || 120, 20, 300);
        return 60000 / safeBpm / stepsPerBeat(rate);
    }

    function stepTicksFor(rate) {
        return 480 / stepsPerBeat(rate);
    }

    function defaultPattern() {
        return {
            bpm: 120,
            rate: '16',
            channel: 0,
            loop: true,
            roleMode: 'knob-note',
            playMode: 'A',
            steps: [...DEFAULT_NOTES, ...DEFAULT_NOTES_B].map((note) => ({
                note,
                velocity: 100,
                gate: true,
                length: DEFAULT_LENGTH
            }))
        };
    }

    function numberOr(value, fallback) {
        if (value === '' || value === null || value === undefined) return fallback;
        const number = Number(value);
        return Number.isFinite(number) ? number : fallback;
    }

    function formatLength(length) {
        return `${Number(Number(length).toFixed(2))}×`;
    }

    function normalizePattern(raw) {
        const fallback = defaultPattern();
        if (!raw || typeof raw !== 'object') return fallback;

        const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
        const rate = Object.prototype.hasOwnProperty.call(RATES, String(raw.rate))
            ? String(raw.rate)
            : fallback.rate;

        return {
            bpm: clampInt(numberOr(raw.bpm, fallback.bpm), 20, 300),
            rate,
            channel: clampInt(numberOr(raw.channel, fallback.channel), 0, 15),
            loop: raw.loop !== false,
            roleMode: raw.roleMode === 'knob-velocity'
                ? 'knob-velocity'
                : fallback.roleMode,
            playMode: PLAY_MODES.includes(raw.playMode)
                ? raw.playMode
                : fallback.playMode,
            steps: Array.from({ length: TOTAL_STEPS }, (_, index) => {
                const source = rawSteps.length >= TOTAL_STEPS
                    ? rawSteps[index]
                    : rawSteps.length >= STEP_COUNT
                        ? rawSteps[index % STEP_COUNT]
                        : rawSteps[index];
                const base = fallback.steps[index];
                const value = source && typeof source === 'object' ? source : base;
                return {
                    note: clampInt(numberOr(value.note, base.note), MIN_NOTE, MAX_NOTE),
                    velocity: clampInt(numberOr(value.velocity, base.velocity), 0, 127),
                    gate: value.gate !== false,
                    length: Math.round(clamp(
                        numberOr(value.length, base.length), 0.1, 8
                    ) * 100) / 100
                };
            })
        };
    }

    /* Acid generator ----------------------------------------------------- */

    /* The same scales as the rg303 acid generator (OpenRB-338's 303
     * randomizer): rooted on C, the notes as semitones above it. */
    const ACID_SCALES = [
        { name: 'Minor', steps: [0, 2, 3, 5, 7, 8, 10] },
        { name: 'Major', steps: [0, 2, 4, 5, 7, 9, 11] },
        { name: 'Harmonic minor', steps: [0, 2, 3, 5, 7, 8, 11] },
        { name: 'Dorian', steps: [0, 2, 3, 5, 7, 9, 10] },
        { name: 'Phrygian', steps: [0, 1, 3, 5, 7, 8, 10] },
        { name: 'Major pentatonic', steps: [0, 2, 4, 7, 9] },
        { name: 'Minor pentatonic', steps: [0, 3, 5, 7, 10] },
        { name: 'Blues', steps: [0, 3, 5, 6, 7, 10] },
        { name: 'Whole-tone', steps: [0, 2, 4, 6, 8, 10] },
        { name: 'Diminished', steps: [0, 2, 3, 5, 6, 8, 9, 11] },
        { name: 'Bass', steps: [0, 7, 10] },
        { name: 'Chromatic', steps: null },
        { name: 'None', steps: [] }
    ];

    const MASK64 = (1n << 64n) - 1n;

    /* splitmix64 seeds the xorshift64* the acid generator uses, so a seed
     * makes the same roll here as in tools/acidgen. */
    function splitmix64(z) {
        z = (z + 0x9E3779B97F4A7C15n) & MASK64;
        z = ((z ^ (z >> 30n)) * 0xBF58476D1CE4E5B9n) & MASK64;
        z = ((z ^ (z >> 27n)) * 0x94D049BB133111EBn) & MASK64;
        return (z ^ (z >> 31n)) & MASK64;
    }

    function freshAcidSeed() {
        try {
            const words = new Uint32Array(2);
            window.crypto.getRandomValues(words);
            return ((BigInt(words[0]) << 32n) | BigInt(words[1])) & MASK64;
        } catch (err) {
            return (BigInt(Date.now()) ^
                BigInt(Math.floor(Math.random() * 0x100000000))) & MASK64;
        }
    }

    function acidRoll(seed) {
        let state = splitmix64(seed) || 0x9E3779B97F4A7C15n;
        const next = () => {
            let x = state;
            x ^= x >> 12n;
            x ^= (x << 25n) & MASK64;
            x ^= x >> 27n;
            state = x & MASK64;
            return (state * 0x2545F4914F6CDD1Dn) & MASK64;
        };
        const unit = () => Number(next() >> 11n) / 9007199254740992;
        const roll = [];
        for (let index = 0; index < 16; index++) {
            roll.push({
                note: unit(),
                pitch: unit(),
                updown: unit(),
                dir: unit(),
                accent: unit(),
                slide: unit(),
                alter: unit(),
                order: unit()
            });
        }
        return roll;
    }

    function acidScaleMask(steps) {
        if (steps === null) return (1 << 13) - 1;
        let mask = 0;
        for (const step of steps) mask |= 1 << step;
        if (mask & 1) mask |= 1 << 12;
        return mask;
    }

    /* The randomizer's Random overlay over eight empty steps, mapped to the
     * sequencer: a rest is a gated-off step, an accent is velocity 127, and
     * a slide is a longer note that overlaps the next step. */
    function generateAcidSteps(scaleName, seed) {
        const scale = ACID_SCALES.find((entry) => entry.name === scaleName)
            || ACID_SCALES[0];
        const mask = acidScaleMask(scale.steps);
        const pool = [];
        for (let pitch = 0; pitch < 13; pitch++) {
            if (mask & (1 << pitch)) pool.push(pitch);
        }
        const roll = acidRoll(seed);
        const NOTE_LINE = 0.75;
        const ACCENT_AMOUNT = 0.25;
        const SLIDE_AMOUNT = 0.25;

        return Array.from({ length: STEP_COUNT }, (_, index) => {
            const numbers = roll[index];
            let tone = 0;
            let gate = false;

            if (pool.length > 0 && numbers.note < NOTE_LINE) {
                const pick = Math.min(
                    Math.floor(numbers.pitch * pool.length),
                    pool.length - 1
                );
                tone = pool[pick];
                gate = true;
            }
            const accent = numbers.accent < ACCENT_AMOUNT;
            const slide = numbers.slide < SLIDE_AMOUNT;

            return {
                note: clampInt(MIN_NOTE + tone, MIN_NOTE, MAX_NOTE),
                velocity: accent ? 127 : 100,
                gate,
                length: slide ? 1.5 : DEFAULT_LENGTH
            };
        });
    }

    /* "Blade" from blade-confusion-pump-panel.mid, transposed +12. */
    const BLADE_STEPS = [
        { note: 52, velocity: 50, gate: true, length: 2 },
        { note: 52, velocity: 50, gate: false, length: 0.9 },
        { note: 52, velocity: 50, gate: false, length: 0.9 },
        { note: 52, velocity: 50, gate: true, length: 1 },
        { note: 52, velocity: 50, gate: false, length: 0.9 },
        { note: 40, velocity: 50, gate: true, length: 1 },
        { note: 52, velocity: 50, gate: true, length: 1 },
        { note: 52, velocity: 50, gate: false, length: 0.9 },
        { note: 55, velocity: 50, gate: true, length: 1 },
        { note: 55, velocity: 50, gate: false, length: 0.9 },
        { note: 43, velocity: 50, gate: true, length: 2 },
        { note: 43, velocity: 50, gate: false, length: 0.9 },
        { note: 43, velocity: 50, gate: true, length: 1 },
        { note: 55, velocity: 50, gate: true, length: 1 },
        { note: 55, velocity: 50, gate: false, length: 0.9 },
        { note: 43, velocity: 50, gate: true, length: 1 }
    ];

    function bladePreset() {
        return BLADE_STEPS.map((step) => ({ ...step }));
    }

    /* Standard MIDI File writer ----------------------------------------- */
    function varLen(value) {
        let v = Math.max(0, Math.floor(value));
        const bytes = [v & 0x7F];
        v >>= 7;
        while (v > 0) {
            bytes.unshift((v & 0x7F) | 0x80);
            v >>= 7;
        }
        return bytes;
    }

    function bigEndian32(value) {
        return [
            (value >>> 24) & 0xFF,
            (value >>> 16) & 0xFF,
            (value >>> 8) & 0xFF,
            value & 0xFF
        ];
    }

    function asciiBytes(text) {
        return Array.from(String(text), (char) => char.charCodeAt(0) & 0x7F);
    }

    function pushMeta(track, type, data) {
        track.push(0, 0xFF, type);
        track.push(...varLen(data.length));
        track.push(...data);
    }

    function buildMidiFile(pattern) {
        const p = normalizePattern(pattern);
        const ticksPerStep = stepTicksFor(p.rate);
        const sequenceLength = p.playMode === 'AB' ? TOTAL_STEPS : STEP_COUNT;
        const offset = p.playMode === 'B' ? STEP_COUNT : 0;
        const sequence = p.steps.slice(offset, offset + sequenceLength);
        const notes = [];
        const lastByNote = new Map();

        sequence.forEach((step, index) => {
            if (!step.gate || step.velocity <= 0) return;
            const on = index * ticksPerStep;
            const entry = {
                on,
                off: on + Math.max(1, Math.round(step.length * ticksPerStep)),
                note: clampInt(step.note, 0, 127),
                velocity: clampInt(step.velocity, 1, 127)
            };

            /* A longer note of the same pitch is cut by the next one. */
            const previous = lastByNote.get(entry.note);
            if (previous && previous.off > entry.on) {
                previous.off = entry.on;
            }
            lastByNote.set(entry.note, entry);
            notes.push(entry);
        });

        if (notes.length === 0) {
            throw new Error('Nothing to export: all steps are gated off or silent.');
        }

        const events = [];
        for (const note of notes) {
            events.push({
                tick: note.on,
                rank: 1,
                bytes: [0x90 | p.channel, note.note, note.velocity]
            });
            events.push({
                tick: note.off,
                rank: 0,
                bytes: [0x80 | p.channel, note.note, 0]
            });
        }
        events.sort((a, b) =>
            a.tick - b.tick || a.rank - b.rank || a.bytes[1] - b.bytes[1]);

        if (events.length === 0) {
            throw new Error('Nothing to export: the pattern is empty.');
        }

        let endTick = sequenceLength * ticksPerStep;
        for (const note of notes) {
            if (note.off > endTick) endTick = note.off;
        }

        const track = [];
        pushMeta(track, 0x03, asciiBytes('SQONE'));

        const tempo = Math.max(1, Math.round(60000000 / p.bpm));
        pushMeta(track, 0x51, [
            (tempo >>> 16) & 0xFF,
            (tempo >>> 8) & 0xFF,
            tempo & 0xFF
        ]);
        pushMeta(track, 0x58, [4, 2, 24, 8]); // 4/4

        let at = 0;
        for (const event of events) {
            track.push(...varLen(event.tick - at));
            at = event.tick;
            track.push(...event.bytes);
        }
        track.push(...varLen(endTick - at));
        track.push(0xFF, 0x2F, 0x00);

        const header = [
            0x4D, 0x54, 0x68, 0x64, // MThd
            0, 0, 0, 6,
            0, 0,                   // format 0
            0, 1,                   // one track
            0x01, 0xE0              // 480 PPQN
        ];
        const trackHeader = [
            0x4D, 0x54, 0x72, 0x6B, // MTrk
            ...bigEndian32(track.length)
        ];

        return new Uint8Array([...header, ...trackHeader, ...track]);
    }

    function midiFileName(pattern) {
        const p = normalizePattern(pattern);
        return `sqone-${p.bpm}bpm-ch${p.channel + 1}-${p.playMode}.mid`;
    }

    /* MIDI import ------------------------------------------------------- */

    function midiToSteps(midi, stepCount = TOTAL_STEPS) {
        if (!midi || !Array.isArray(midi.notes) || midi.notes.length === 0) {
            throw new Error('No notes in the MIDI file.');
        }
        const ppqn = midi.ppqn || 480;
        const stepTicks = Math.max(1, Math.round(ppqn / 4));
        let origin = Infinity;
        for (const note of midi.notes) {
            if (note.tick < origin) origin = note.tick;
        }
        if (!Number.isFinite(origin)) origin = 0;

        const steps = Array.from({ length: stepCount }, () => ({
            note: 60,
            velocity: 100,
            gate: false,
            length: DEFAULT_LENGTH
        }));

        for (const note of midi.notes) {
            if (note.velocity <= 0) continue;
            const index = Math.round((note.tick - origin) / stepTicks);
            if (index < 0 || index >= stepCount) continue;
            const current = steps[index];
            if (current.gate && note.velocity <= current.velocity) continue;

            let pitched = clampInt(note.note, 0, 127);
            while (pitched < MIN_NOTE) pitched += 12;
            while (pitched > MAX_NOTE) pitched -= 12;

            current.note = clampInt(pitched, MIN_NOTE, MAX_NOTE);
            current.velocity = clampInt(note.velocity, 1, 127);
            current.gate = true;
            current.length = Math.round(clamp(
                (note.dur > 0 ? note.dur : stepTicks * DEFAULT_LENGTH) /
                stepTicks,
                0.1, 8
            ) * 100) / 100;
        }

        if (!steps.some((step) => step.gate)) {
            throw new Error('No notes landed on the step grid.');
        }
        return steps;
    }

    /* Node can require this file for the .mid writer tests. */
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            STEP_COUNT,
            BANK_COUNT,
            TOTAL_STEPS,
            PLAY_MODES,
            MIN_NOTE,
            MAX_NOTE,
            RATES,
            defaultPattern,
            normalizePattern,
            noteName,
            knobToNote,
            faderToLength,
            stepMsFor,
            stepTicksFor,
            buildMidiFile,
            midiFileName,
            parseMidiFile: MidiFileLoader ? MidiFileLoader.parseMidiFile : null,
            midiToSteps,
            ACID_SCALES,
            generateAcidSteps,
            acidRoll,
            freshAcidSeed,
            BLADE_STEPS,
            bladePreset
        };
        return;
    }

    /* ------------------------------------------------------------------ */

    const state = {
        pattern: defaultPattern(),
        midi: null,
        midiError: '',
        inputId: '',
        input: null,
        outputId: '',
        output: null,
        playing: false,
        setHeld: false,
        editBank: 0,
        position: 0,
        visualStep: 0,
        startPosition: 0,
        startTime: 0,
        nextStep: 0,
        nextStepTime: 0,
        stepMs: 125,
        schedulerId: 0,
        noteOffId: 0,
        rafId: 0,
        stopAt: 0,
        lastStopAt: 0,
        activeVoices: [],
        stopToken: 0,
        pendingPlayMode: null,
        pendingBoundaryTime: 0,
        pendingTimer: 0,
        persistTimer: 0
    };

    const ui = {};
    const stepEls = [];
    const $ = (id) => document.getElementById(id);
    let keepAlive = null;

    /* Startup --------------------------------------------------------- */

    function init() {
        cacheDom();
        state.pattern = loadPattern();
        state.editBank = state.pattern.playMode === 'B' ? 1 : 0;

        buildStepGrid();
        buildRollScaffold();
        wireEvents();
        syncControlsFromPattern();
        renderAll();
        populateInputs();
        populateOutputs();
        updateConnection();
        registerServiceWorker();
        initMidiAccess({ notify: false }).catch(() => {});
    }

    function cacheDom() {
        Object.assign(ui, {
            menu: $('menu'),
            menuOverlay: $('menu-overlay'),
            menuBtn: $('menu-btn'),
            menuClose: $('menu-close'),
            connectionIndicator: $('connectionIndicator'),
            connectionText: $('connectionText'),
            stepGrid: $('stepGrid'),
            status: $('status'),
            playBtn: $('playBtn'),
            stopBtn: $('stopBtn'),
            backBtn: $('backBtn'),
            forwardBtn: $('forwardBtn'),
            setBtn: $('setBtn'),
            loopToggle: $('loopToggle'),
            positionReadout: $('positionReadout'),
            exportBtn: $('exportBtn'),
            resetBtn: $('resetBtn'),
            importBtn: $('importBtn'),
            importFile: $('importFile'),
            bankABtn: $('bankABtn'),
            bankBBtn: $('bankBBtn'),
            playModeSelect: $('playModeSelect'),
            transposeDownOctave: $('transposeDownOctave'),
            transposeDown: $('transposeDown'),
            transposeUp: $('transposeUp'),
            transposeUpOctave: $('transposeUpOctave'),
            generateBtn: $('generateBtn'),
            genScale: $('genScale'),
            roll: $('roll'),
            rollLabels: $('rollLabels'),
            rollNotes: $('rollNotes'),
            rollPlayhead: $('rollPlayhead'),
            rollSteps: $('rollSteps'),
            rollSummary: $('rollSummary'),
            midiInput: $('midiInput'),
            midiOutput: $('midiOutput'),
            midiMonitor: $('midiMonitor'),
            refreshMidi: $('refreshMidi'),
            bpmInput: $('bpmInput'),
            rateSelect: $('rateSelect'),
            channelSelect: $('channelSelect'),
            roleSelect: $('roleSelect'),
            stepTimeReadout: $('stepTimeReadout')
        });
    }

    function registerServiceWorker() {
        if (!('serviceWorker' in navigator)) return;
        navigator.serviceWorker.register('./service-worker.js').catch(() => {
            /* Offline caching is optional. */
        });
    }

    /* Step cards ------------------------------------------------------- */

    function buildStepGrid() {
        ui.stepGrid.replaceChildren();
        stepEls.length = 0;

        for (let index = 0; index < STEP_COUNT; index++) {
            const card = document.createElement('div');
            card.className = 'step-card';
            card.dataset.step = String(index);
            card.innerHTML = `
                <div class="step-head">
                    <span class="step-number">${String(index + 1).padStart(2, '0')}</span>
                    <button type="button" class="gate-button"
                            data-gate="${index}"
                            aria-label="Toggle gate for step ${index + 1}"
                            aria-pressed="true">GATE</button>
                </div>
                <div class="note-control">
                    <button type="button" class="note-button"
                            data-notedown="${index}"
                            aria-label="Lower the note of step ${index + 1}">−</button>
                    <div class="note-display">
                        <span class="note-name">C4</span>
                        <span class="note-number">60</span>
                    </div>
                    <button type="button" class="note-button"
                            data-noteup="${index}"
                            aria-label="Raise the note of step ${index + 1}">+</button>
                </div>
                <label class="mini-field">
                    <span class="mini-label">Velocity
                        <span class="mini-value" data-velvalue="${index}">100</span>
                    </span>
                    <input type="range" min="0" max="127" step="1" value="100"
                           data-velocity="${index}"
                           aria-label="Velocity for step ${index + 1}">
                </label>
                <label class="mini-field">
                    <span class="mini-label">Length
                        <span class="mini-value" data-lenvalue="${index}">0.9×</span>
                    </span>
                    <input type="range" min="0.1" max="8" step="0.01" value="0.9"
                           data-length="${index}"
                           aria-label="Length for step ${index + 1}">
                </label>
            `;

            const refs = {
                card,
                stepNumber: card.querySelector('.step-number'),
                gateBtn: card.querySelector('[data-gate]'),
                noteDown: card.querySelector('[data-notedown]'),
                noteUp: card.querySelector('[data-noteup]'),
                noteName: card.querySelector('.note-name'),
                noteNumber: card.querySelector('.note-number'),
                velInput: card.querySelector('[data-velocity]'),
                velValue: card.querySelector('[data-velvalue]'),
                lenInput: card.querySelector('[data-length]'),
                lenValue: card.querySelector('[data-lenvalue]')
            };
            stepEls.push(refs);

            refs.gateBtn.addEventListener('click', () => toggleGate(editStepIndex(index)));
            refs.noteDown.addEventListener('click', () => adjustNote(editStepIndex(index), -1));
            refs.noteUp.addEventListener('click', () => adjustNote(editStepIndex(index), 1));
            refs.velInput.addEventListener('input', () => {
                setStep(editStepIndex(index), {
                    velocity: clampInt(refs.velInput.value, 0, 127)
                });
            });
            refs.lenInput.addEventListener('input', () => {
                setStep(editStepIndex(index), {
                    length: clamp(Number(refs.lenInput.value), 0.1, 8)
                });
            });

            ui.stepGrid.append(card);
        }
    }

    function editStepIndex(local) {
        return state.editBank * STEP_COUNT + local;
    }

    function stepLabel(global) {
        return `${global < STEP_COUNT ? 'A' : 'B'}${(global % STEP_COUNT) + 1}`;
    }

    function sequenceLength() {
        return state.pattern.playMode === 'AB' ? TOTAL_STEPS : STEP_COUNT;
    }

    function globalStepForPosition(position) {
        return state.pattern.playMode === 'B' ? STEP_COUNT + position : position;
    }

    function playModeLabel() {
        return state.pattern.playMode === 'AB' ? 'A → B' : state.pattern.playMode;
    }

    function updateStepCard(local) {
        const global = editStepIndex(local);
        const step = state.pattern.steps[global];
        const refs = stepEls[local];
        if (!refs || !step) return;

        const label = stepLabel(global);
        refs.stepNumber.textContent = label;
        refs.card.dataset.step = String(global);
        refs.card.classList.toggle('off', !step.gate);
        refs.gateBtn.classList.toggle('on', step.gate);
        refs.gateBtn.textContent = step.gate ? 'GATE' : 'MUTED';
        refs.gateBtn.setAttribute('aria-pressed', String(step.gate));
        refs.gateBtn.setAttribute('aria-label', `Toggle gate for ${label}`);
        refs.noteDown.setAttribute('aria-label', `Lower the note of ${label}`);
        refs.noteUp.setAttribute('aria-label', `Raise the note of ${label}`);
        refs.velInput.setAttribute('aria-label', `Velocity for ${label}`);
        refs.lenInput.setAttribute('aria-label', `Length for ${label}`);
        refs.noteName.textContent = noteName(step.note);
        refs.noteNumber.textContent = String(step.note);
        refs.velInput.value = String(step.velocity);
        refs.velValue.textContent = String(step.velocity);
        refs.lenInput.value = String(step.length);
        refs.lenValue.textContent = formatLength(step.length);
        refs.card.title =
            `${label}: ${noteName(step.note)} · velocity ${step.velocity}` +
            ` · ${step.gate ? 'gate on' : 'gated off'} · ${step.length.toFixed(1)} steps`;
    }

    function updateAllStepCards() {
        for (let local = 0; local < STEP_COUNT; local++) updateStepCard(local);
    }

    function setStep(global, patch) {
        const step = state.pattern.steps[global];
        if (!step) return;

        if (Object.prototype.hasOwnProperty.call(patch, 'note')) {
            step.note = clampInt(patch.note, MIN_NOTE, MAX_NOTE);
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'velocity')) {
            step.velocity = clampInt(patch.velocity, 0, 127);
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'gate')) {
            step.gate = !!patch.gate;
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'length')) {
            step.length = Math.round(clamp(Number(patch.length), 0.1, 8) * 100) / 100;
        }

        const local = global - state.editBank * STEP_COUNT;
        if (local >= 0 && local < STEP_COUNT) updateStepCard(local);
        renderRoll();
        updateReadouts();
        persist();
    }

    function adjustNote(global, delta) {
        const next = clamp(state.pattern.steps[global].note + delta, MIN_NOTE, MAX_NOTE);
        setStep(global, { note: next });
        setStatus(`${stepLabel(global)}: ${noteName(next)} (MIDI ${next}).`, 'info');
    }

    function toggleGate(global) {
        const gate = !state.pattern.steps[global].gate;
        setStep(global, { gate });
        setStatus(`${stepLabel(global)} gate ${gate ? 'on' : 'off'}.`, 'info');
    }

    function transposePattern(delta) {
        const amount = clampInt(delta, -12, 12);
        if (!amount) return;
        for (const step of state.pattern.steps) {
            step.note = clamp(step.note + amount, MIN_NOTE, MAX_NOTE);
        }
        updateAllStepCards();
        renderRoll();
        persist();
    }

    function setEditBank(bank) {
        state.editBank = bank === 1 ? 1 : 0;
        updateBankUI();
        updateAllStepCards();
        updatePlayhead();
    }

    function clearPendingPlayMode() {
        if (state.pendingTimer) {
            clearTimeout(state.pendingTimer);
            state.pendingTimer = 0;
        }
        state.pendingPlayMode = null;
        state.pendingBoundaryTime = 0;
    }

    function panicNotes() {
        if (!state.output) {
            state.activeVoices = [];
            return;
        }
        try {
            state.output.clear();
        } catch (err) {
            /* The explicit offs below still run. */
        }
        const now = performance.now();
        for (const voice of state.activeVoices) {
            if (voice.on > now) continue;
            try {
                state.output.send([0x80 | voice.channel, voice.note, 0]);
            } catch (err) {
                /* The output may have gone away. */
            }
        }
        for (const step of state.pattern.steps) {
            if (!step.gate) continue;
            try {
                state.output.send([0x80 | state.pattern.channel, step.note, 0]);
            } catch (err) {
                /* The output may have gone away. */
            }
        }
        state.activeVoices = [];
        allNotesOff();
    }

    function applyPendingPlayMode() {
        state.pendingTimer = 0;
        const mode = state.pendingPlayMode;
        if (!mode || !state.playing) {
            clearPendingPlayMode();
            updateBankUI();
            return;
        }
        const wait = state.pendingBoundaryTime - performance.now();
        if (wait > 0) {
            state.pendingTimer = setTimeout(applyPendingPlayMode, wait);
            return;
        }

        state.pendingPlayMode = null;
        state.pendingBoundaryTime = 0;
        state.stopAt = 0;
        panicNotes();

        state.pattern.playMode = mode;
        if (mode === 'A') state.editBank = 0;
        if (mode === 'B') state.editBank = 1;
        state.nextStep = 0;
        state.nextStepTime = performance.now() + 5;
        state.startTime = state.nextStepTime;
        state.startPosition = 0;
        state.visualStep = 0;
        state.position = 0;

        updateBankUI();
        updateAllStepCards();
        updatePlayhead();
        updateReadouts();
        persist();
        schedule();
    }

    function setPlayMode(mode) {
        if (!PLAY_MODES.includes(mode)) return;

        if (state.playing) {
            if (mode === state.pattern.playMode) {
                clearPendingPlayMode();
                updateBankUI();
                return;
            }
            state.pendingPlayMode = mode;
            state.stopAt = 0;
            if (!state.pendingTimer) {
                const length = sequenceLength();
                const now = performance.now();
                const elapsed = Math.max(0, now - state.startTime);
                const steps = Math.floor(elapsed / state.stepMs);
                const position = (state.startPosition + steps) % length;
                const toBoundary = length - position;
                state.pendingBoundaryTime = state.startTime +
                    (steps + toBoundary) * state.stepMs;
                const delay = Math.max(0, state.pendingBoundaryTime - now);
                state.pendingTimer = setTimeout(applyPendingPlayMode, delay);
            }
            updateBankUI();
            return;
        }

        clearPendingPlayMode();
        if (state.pattern.playMode === mode) {
            updateBankUI();
            return;
        }
        state.pattern.playMode = mode;
        state.position = 0;
        state.visualStep = 0;
        if (mode === 'A') state.editBank = 0;
        if (mode === 'B') state.editBank = 1;
        updateBankUI();
        updateAllStepCards();
        updatePlayhead();
        updateReadouts();
        persist();
    }

    function updateBankUI() {
        ui.bankABtn.classList.toggle('active', state.editBank === 0);
        ui.bankBBtn.classList.toggle('active', state.editBank === 1);
        ui.bankABtn.setAttribute('aria-pressed', String(state.editBank === 0));
        ui.bankBBtn.setAttribute('aria-pressed', String(state.editBank === 1));
        ui.playModeSelect.value = state.pendingPlayMode || state.pattern.playMode;
    }

    function syncControlsFromPattern() {
        ui.bpmInput.value = String(state.pattern.bpm);
        ui.rateSelect.value = state.pattern.rate;
        ui.channelSelect.value = String(state.pattern.channel);
        ui.roleSelect.value = state.pattern.roleMode;
        ui.playModeSelect.value = state.pendingPlayMode || state.pattern.playMode;
        ui.loopToggle.checked = state.pattern.loop;
    }

    /* Piano roll ------------------------------------------------------- */

    function buildRollScaffold() {
        const height = (MAX_NOTE - MIN_NOTE + 1) * ROW_HEIGHT;
        ui.roll.style.height = `${height}px`;
        ui.rollLabels.style.height = `${height}px`;
        ui.roll.style.setProperty('--row-height', `${ROW_HEIGHT}px`);
        document.documentElement.style.setProperty('--row-height', `${ROW_HEIGHT}px`);

        ui.rollLabels.replaceChildren();
        for (let note = MIN_NOTE; note <= MAX_NOTE; note++) {
            if (note % 12 !== 0) continue;
            const label = document.createElement('span');
            label.className = 'roll-label';
            label.textContent = noteName(note);
            label.style.bottom = `${(note - MIN_NOTE) * ROW_HEIGHT - 1}px`;
            ui.rollLabels.append(label);
        }

        ui.rollSteps.replaceChildren();
        for (let index = 0; index < TOTAL_STEPS; index++) {
            const step = document.createElement('span');
            step.className = 'roll-step';
            step.dataset.step = String(index);
            step.textContent = stepLabel(index);
            ui.rollSteps.append(step);
        }
    }

    function renderRoll() {
        const height = (MAX_NOTE - MIN_NOTE + 1) * ROW_HEIGHT;
        ui.roll.style.height = `${height}px`;
        ui.rollLabels.style.height = `${height}px`;

        ui.rollNotes.replaceChildren();
        const fragment = document.createDocumentFragment();

        state.pattern.steps.forEach((step, index) => {
            if (!step.gate) return;

            const note = clampInt(step.note, MIN_NOTE, MAX_NOTE);
            const visibleLength = Math.max(0.05, Math.min(step.length, TOTAL_STEPS - index));
            const bar = document.createElement('div');
            bar.className = 'roll-note' + (step.velocity <= 0 ? ' silent' : '');
            bar.style.left = `${(index / TOTAL_STEPS) * 100}%`;
            bar.style.width = `${(visibleLength / TOTAL_STEPS) * 100}%`;
            bar.style.bottom = `${(note - MIN_NOTE) * ROW_HEIGHT}px`;
            bar.style.opacity = step.velocity <= 0
                ? '0.45'
                : String(0.45 + (step.velocity / 127) * 0.55);
            bar.title =
                `${stepLabel(index)}: ${noteName(note)} (MIDI ${note}) · ` +
                `velocity ${step.velocity} · ${step.length.toFixed(1)} steps`;

            const label = document.createElement('span');
            label.textContent = noteName(note);
            bar.append(label);

            if (step.velocity > 0) {
                const velocity = document.createElement('span');
                velocity.className = 'roll-note-velocity';
                velocity.textContent = String(step.velocity);
                bar.append(velocity);
            }

            fragment.append(bar);
        });

        ui.rollNotes.append(fragment);
        updateReadouts();
    }

    /* Playback --------------------------------------------------------- */

    function currentStepMs() {
        return stepMsFor(state.pattern.bpm, state.pattern.rate);
    }

    function currentVisualStep() {
        if (!state.playing) return state.position;
        const now = performance.now();
        if (now <= state.startTime) return state.startPosition;
        const elapsed = now - state.startTime;
        return (state.startPosition + Math.floor(elapsed / state.stepMs)) %
            sequenceLength();
    }

    function clearScheduler() {
        if (state.schedulerId) {
            clearInterval(state.schedulerId);
            state.schedulerId = 0;
        }
        if (state.noteOffId) {
            clearInterval(state.noteOffId);
            state.noteOffId = 0;
        }
        if (state.rafId) {
            cancelAnimationFrame(state.rafId);
            state.rafId = 0;
        }
    }

    function startKeepAlive() {
        if (keepAlive) {
            if (keepAlive.ctx.state === 'suspended') {
                keepAlive.ctx.resume().catch(() => {});
            }
            return;
        }
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        try {
            const ctx = new AudioCtx();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.frequency.value = 1;
            gain.gain.value = 0.0001;
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            keepAlive = { ctx, osc };
            if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        } catch (err) {
            keepAlive = null;
        }
    }

    function stopKeepAlive() {
        if (!keepAlive) return;
        const { ctx, osc } = keepAlive;
        keepAlive = null;
        try {
            osc.stop();
        } catch (err) {
            /* already stopped */
        }
        try {
            ctx.close();
        } catch (err) {
            /* already closed */
        }
    }

    function lookaheadMs() {
        return document.hidden ? 2000 : LOOKAHEAD_MS;
    }

    function startPlayback() {
        if (state.playing) return;

        clearPendingPlayMode();
        updateBankUI();
        clearScheduler();
        state.stepMs = currentStepMs();
        state.startPosition = state.position;
        state.visualStep = state.position;
        state.startTime = performance.now() + START_DELAY_MS;
        state.nextStep = state.position;
        state.nextStepTime = state.startTime;
        state.stopAt = 0;
        state.activeVoices = [];
        state.stopToken += 1;
        state.playing = true;
        startKeepAlive();

        if (state.output) {
            try {
                state.output.clear();
            } catch (err) {
                /* Not every WebMIDI implementation offers clear(). */
            }
        }
        allNotesOff();
        updateTransport();
        updatePlayhead();

        schedule();
        state.schedulerId = setInterval(schedule, SCHEDULER_MS);
        state.noteOffId = setInterval(flushNoteOffs, NOTE_OFF_MS);
        state.rafId = requestAnimationFrame(animate);
    }

    function schedule() {
        if (!state.playing) return;

        const horizon = performance.now() + lookaheadMs();
        const length = sequenceLength();
        while (state.playing && state.nextStepTime < horizon) {
            if (state.pendingPlayMode &&
                state.nextStepTime >= state.pendingBoundaryTime) {
                break;
            }
            /* With loop off, finish the cycle that is currently running. */
            if (!state.pattern.loop && state.nextStep > 0 &&
                state.nextStep % length === 0) {
                state.stopAt = state.nextStepTime;
                break;
            }

            const position = state.nextStep % length;
            const global = globalStepForPosition(position);
            const step = state.pattern.steps[global];
            if (step.gate && step.velocity > 0) {
                scheduleNote(step, state.nextStepTime);
                if (!state.playing) return;
            }

            state.nextStep++;
            state.nextStepTime += state.stepMs;
        }
    }

    function scheduleNote(step, when) {
        const note = clampInt(step.note, 0, 127);
        const velocity = clampInt(step.velocity, 1, 127);
        const channel = state.pattern.channel;
        const lengthMs = Math.max(1, step.length * state.stepMs);
        const offAt = when + lengthMs;
        const now = performance.now();
        const remaining = [];

        for (const voice of state.activeVoices) {
            if (voice.note === note) {
                if (voice.offAt > when) {
                    /* Retrigger: end the old voice just before the new one. */
                    const cutAt = Math.max(now, when - 1);
                    voice.offAt = cutAt;
                    remaining.push(voice);
                    if (!sendMidi(
                        [0x80 | voice.channel, voice.note, 0],
                        cutAt
                    )) return;
                    continue;
                }
                if (voice.offAt <= now) {
                    if (!sendMidi([0x80 | voice.channel, voice.note, 0])) return;
                    continue;
                }
            }
            remaining.push(voice);
        }

        if (!sendMidi([0x90 | channel, note, velocity], when)) return;

        state.activeVoices = remaining;
        state.activeVoices.push({ note, channel, on: when, offAt });
    }

    function flushNoteOffs() {
        if (!state.playing) return;

        const now = performance.now();
        const remaining = [];
        for (const voice of state.activeVoices) {
            if (voice.offAt <= now) {
                if (!sendMidi([0x80 | voice.channel, voice.note, 0])) return;
            } else {
                remaining.push(voice);
            }
        }
        state.activeVoices = remaining;
    }

    function sendMidi(bytes, when) {
        if (!state.output) return true;
        try {
            if (when === undefined) {
                state.output.send(bytes);
            } else {
                state.output.send(bytes, when);
            }
            return true;
        } catch (err) {
            if (state.playing) {
                stopPlayback({
                    message: `MIDI send failed: ${err.message}`,
                    kind: 'error'
                });
            }
            return false;
        }
    }

    function allNotesOff() {
        if (!state.output) return;
        const status = 0xB0 | state.pattern.channel;
        try {
            state.output.send([status, 123, 0]);
            state.output.send([status, 120, 0]);
        } catch (err) {
            /* The output may have just disappeared. */
        }
    }

    function animate() {
        if (!state.playing) return;

        const now = performance.now();
        if (state.stopAt && now >= state.stopAt) {
            stopPlayback({ resetPosition: true, message: 'One pass complete.' });
            return;
        }

        let step;
        if (now <= state.startTime) {
            step = state.startPosition;
        } else {
            const elapsed = now - state.startTime;
            step = (state.startPosition + Math.floor(elapsed / state.stepMs)) %
                sequenceLength();
        }

        if (step !== state.visualStep) {
            state.visualStep = step;
            updatePlayhead();
        }

        state.rafId = requestAnimationFrame(animate);
    }

    function stopPlayback({ resetPosition = false, message = '', kind = 'info' } = {}) {
        clearPendingPlayMode();
        const wasPlaying = state.playing;
        if (wasPlaying && !resetPosition) {
            state.position = currentVisualStep();
        }

        state.playing = false;
        clearScheduler();
        stopKeepAlive();

        if (state.output) {
            try {
                state.output.clear();
            } catch (err) {
                /* Fall through to the explicit note-offs. */
            }
            const now = performance.now();
            for (const voice of state.activeVoices) {
                const message = [0x80 | voice.channel, voice.note, 0];
                try {
                    if (voice.on > now) {
                        state.output.send(message, voice.on + 1);
                    } else {
                        state.output.send(message);
                    }
                } catch (err) {
                    /* The output may have gone away. */
                }
            }
        }
        state.activeVoices = [];
        allNotesOff();

        const token = ++state.stopToken;
        if (state.output) {
            setTimeout(() => {
                if (token === state.stopToken && !state.playing) {
                    allNotesOff();
                }
            }, LOOKAHEAD_MS + 50);
        }

        state.stopAt = 0;
        if (resetPosition) {
            state.position = 0;
        }
        state.visualStep = state.position;

        updateBankUI();
        updateTransport();
        updatePlayhead();

        if (message) setStatus(message, kind);
    }

    function onPlayPress() {
        if (state.playing) return;
        state.lastStopAt = 0;
        startPlayback();
    }

    function onStopPress() {
        const now = performance.now();
        if (state.lastStopAt && now - state.lastStopAt <= DOUBLE_STOP_MS) {
            state.lastStopAt = 0;
            if (state.playing) stopPlayback();
            resetPosition();
            return;
        }

        state.lastStopAt = now;
        if (state.playing) {
            stopPlayback();
            setStatus(
                `Stopped in place at ${stepLabel(globalStepForPosition(state.position))}.`,
                'info'
            );
        } else {
            setStatus(
                `Stopped at ${stepLabel(globalStepForPosition(state.position))}.`,
                'info'
            );
        }
    }

    function resetPosition() {
        state.position = 0;
        state.visualStep = 0;
        updateTransport();
        updatePlayhead();
        setStatus(`Position reset to ${stepLabel(globalStepForPosition(0))}.`, 'info');
    }

    function stepBy(delta) {
        const length = sequenceLength();
        const base = state.playing ? currentVisualStep() : state.position;
        const target = (base + delta + length) % length;

        if (state.playing) {
            stopPlayback();
            state.position = target;
            state.visualStep = target;
            updatePlayhead();
            startPlayback();
        } else {
            state.position = target;
            state.visualStep = target;
            updatePlayhead();
            setStatus(`${stepLabel(globalStepForPosition(target))}.`, 'info');
        }
    }

    function toggleLoop() {
        state.pattern.loop = !state.pattern.loop;
        ui.loopToggle.checked = state.pattern.loop;
        if (state.pattern.loop) state.stopAt = 0;
        persist();
        setStatus(`Loop ${state.pattern.loop ? 'on' : 'off'}.`, 'info');
    }

    function updatePlayhead() {
        const position = state.playing ? state.visualStep : state.position;
        const global = globalStepForPosition(position);

        for (let local = 0; local < STEP_COUNT; local++) {
            const cardGlobal = editStepIndex(local);
            stepEls[local].card.classList.toggle(
                'current', state.playing && cardGlobal === global
            );
            stepEls[local].card.classList.toggle(
                'cursor', !state.playing && cardGlobal === global
            );
        }

        ui.rollPlayhead.style.transform = `translateX(${global * 100}%)`;
        ui.rollPlayhead.classList.toggle('active', state.playing);

        for (const item of ui.rollSteps.children) {
            item.classList.toggle(
                'current', Number(item.dataset.step) === global
            );
        }

        updatePositionReadout();
    }

    function updatePositionReadout() {
        const position = state.playing ? state.visualStep : state.position;
        const global = globalStepForPosition(position);
        ui.positionReadout.textContent =
            `${stepLabel(global)} · ${state.playing ? 'playing' : 'stopped'}`;
    }

    function updateTransport() {
        ui.playBtn.disabled = state.playing;
        ui.playBtn.textContent = state.playing ? '▶ Playing' : '▶ Play';
        ui.loopToggle.checked = state.pattern.loop;
        ui.setBtn.classList.toggle('held', state.setHeld);
    }

    function updateReadouts() {
        ui.stepTimeReadout.textContent = `${Math.round(currentStepMs())} ms`;
        const gated = state.pattern.steps.filter((step) => step.gate).length;
        ui.rollSummary.textContent =
            `${gated} gated · ${playModeLabel()} · ${RATES[state.pattern.rate].label}`;
    }

    function renderAll() {
        updateBankUI();
        updateAllStepCards();
        renderRoll();
        updateTransport();
        updatePlayhead();
        updateReadouts();
    }

    /* nanoKONTROL2 input ----------------------------------------------- */

    function describeCc(cc) {
        if (cc >= NANO.faderBase && cc < NANO.faderBase + STEP_COUNT) {
            return `Fader ${cc - NANO.faderBase + 1}`;
        }
        if (cc >= NANO.knobBase && cc < NANO.knobBase + STEP_COUNT) {
            return `Knob ${cc - NANO.knobBase + 1}`;
        }
        if (cc >= NANO.muteBase && cc < NANO.muteBase + STEP_COUNT) {
            return `Mute ${cc - NANO.muteBase + 1}`;
        }
        switch (cc) {
            case NANO.set: return 'SET';
            case NANO.play: return 'Play';
            case NANO.stop: return 'Stop';
            case NANO.rewind: return 'Rewind';
            case NANO.forward: return 'Fast forward';
            case NANO.cycle: return 'Cycle';
            case NANO.trackLeft: return 'Track <';
            case NANO.trackRight: return 'Track >';
            default: return `CC ${cc}`;
        }
    }

    function handleMidiMessage(event) {
        const data = event.data;
        if (!data || data.length < 2) return;
        const status = data[0];
        if (status >= 0xF0) return; // clock and other real-time messages
        if ((status & 0xF0) !== 0xB0) return; // this page listens to CC only

        const cc = data[1];
        const value = data.length > 2 ? data[2] : 0;
        const channel = (status & 0x0F) + 1;
        ui.midiMonitor.textContent =
            `CC ${cc} · ${value} · ${describeCc(cc)} · Ch ${channel}`;
        handleCc(cc, value);
    }

    function applyControl(index, value, role) {
        if (role === 'note') {
            setStep(index, { note: knobToNote(value) });
        } else {
            setStep(index, { velocity: clampInt(value, 0, 127) });
        }
    }

    function handleCc(cc, value) {
        const faderIndex = cc - NANO.faderBase;
        if (faderIndex >= 0 && faderIndex < STEP_COUNT) {
            const global = editStepIndex(faderIndex);
            if (state.setHeld) {
                const length = faderToLength(value);
                setStep(global, { length });
                setStatus(
                    `${stepLabel(global)} length ${length.toFixed(1)} steps.`,
                    'info'
                );
            } else {
                applyControl(
                    global,
                    value,
                    state.pattern.roleMode === 'knob-velocity'
                        ? 'note'
                        : 'velocity'
                );
            }
            return;
        }

        const knobIndex = cc - NANO.knobBase;
        if (knobIndex >= 0 && knobIndex < STEP_COUNT) {
            applyControl(
                editStepIndex(knobIndex),
                value,
                state.pattern.roleMode === 'knob-velocity'
                    ? 'velocity'
                    : 'note'
            );
            return;
        }

        const muteIndex = cc - NANO.muteBase;
        if (muteIndex >= 0 && muteIndex < STEP_COUNT) {
            if (value >= 64) toggleGate(editStepIndex(muteIndex));
            return;
        }

        if (cc === NANO.set) {
            setSetHeld(value >= 64);
            return;
        }

        if (cc === NANO.trackLeft || cc === NANO.trackRight) {
            if (value >= 64) {
                setEditBank(cc === NANO.trackRight ? 1 : 0);
            }
            return;
        }

        if (value < 64) return; // transport buttons: act on press only

        switch (cc) {
            case NANO.play:
                onPlayPress();
                break;
            case NANO.stop:
                onStopPress();
                break;
            case NANO.rewind:
                stepBy(-1);
                break;
            case NANO.forward:
                stepBy(1);
                break;
            case NANO.cycle:
                toggleLoop();
                break;
            default:
                break;
        }
    }

    function setSetHeld(held) {
        if (state.setHeld === held) return;
        state.setHeld = held;
        ui.setBtn.classList.toggle('held', held);
        document.body.classList.toggle('set-held', held);
        if (held) {
            setStatus('SET held.', 'info');
        }
    }

    /* MIDI access ------------------------------------------------------ */

    async function initMidiAccess({ notify = false } = {}) {
        if (!navigator.requestMIDIAccess) {
            state.midiError = 'WebMIDI is not available in this browser';
            populateInputs();
            populateOutputs();
            updateConnection();
            if (notify) setStatus(state.midiError, 'error');
            return false;
        }
        if (!window.isSecureContext) {
            state.midiError = 'WebMIDI needs localhost or HTTPS';
            populateInputs();
            populateOutputs();
            updateConnection();
            if (notify) setStatus(state.midiError, 'error');
            return false;
        }

        try {
            if (!state.midi) {
                state.midi = await navigator.requestMIDIAccess({ sysex: false });
                state.midi.onstatechange = onMidiStateChange;
            }
            state.midiError = '';
            populateInputs();
            populateOutputs();
            updateConnection();
            if (notify) {
                const input = state.input ? state.input.name : 'no input';
                const output = state.output ? state.output.name : 'no output';
                setStatus(`MIDI ready · ${input} → ${output}`, 'success');
            }
            return true;
        } catch (err) {
            state.midi = null;
            state.midiError = err && err.message
                ? `MIDI permission: ${err.message}`
                : 'MIDI permission denied';
            populateInputs();
            populateOutputs();
            updateConnection();
            if (notify) setStatus(state.midiError, 'error');
            return false;
        }
    }

    function onMidiStateChange() {
        if (state.playing && state.outputId) {
            const stillThere = getOutputs().some((output) =>
                output.id === state.outputId);
            if (!stillThere) {
                stopPlayback({ message: 'Stopped: MIDI output disconnected.' });
            }
        }
        populateInputs();
        populateOutputs();
        updateConnection();
    }

    function getInputs() {
        if (!state.midi) return [];
        return [...state.midi.inputs.values()]
            .filter((input) => input.state !== 'disconnected');
    }

    function getOutputs() {
        if (!state.midi) return [];
        return [...state.midi.outputs.values()]
            .filter((output) => output.state !== 'disconnected');
    }

    function populateInputs() {
        const select = ui.midiInput;
        const inputs = getInputs();
        const previous = state.inputId || select.value;

        select.replaceChildren();
        if (inputs.length === 0) {
            const option = document.createElement('option');
            option.value = '';
            option.textContent = state.midi
                ? 'No MIDI inputs found'
                : 'Enable WebMIDI…';
            select.append(option);
            select.disabled = true;
            bindInput(null);
            return;
        }

        select.disabled = false;
        for (const input of inputs) {
            const option = document.createElement('option');
            option.value = input.id;
            option.textContent = input.name || input.id;
            select.append(option);
        }

        const preferred =
            inputs.find((input) => input.id === previous) ||
            inputs.find((input) => /nano.?kontrol/i.test(input.name || '')) ||
            inputs[0];
        select.value = preferred.id;
        bindInput(preferred);
    }

    function bindInput(input) {
        if (state.input) {
            state.input.onmidimessage = null;
        }
        state.input = input || null;
        state.inputId = input ? input.id : '';
        if (input) {
            input.onmidimessage = handleMidiMessage;
        }
    }

    function populateOutputs() {
        const select = ui.midiOutput;
        const outputs = getOutputs();
        const previous = state.outputId || select.value;

        select.replaceChildren();
        if (outputs.length === 0) {
            const option = document.createElement('option');
            option.value = '';
            option.textContent = state.midi
                ? 'No MIDI outputs found'
                : 'Enable WebMIDI…';
            select.append(option);
            select.disabled = true;
            state.output = null;
            state.outputId = '';
            return;
        }

        select.disabled = false;
        for (const output of outputs) {
            const option = document.createElement('option');
            option.value = output.id;
            option.textContent = output.name || output.id;
            select.append(option);
        }

        const preferred =
            outputs.find((output) => output.id === previous) ||
            outputs.find((output) =>
                !/through/i.test(output.name || '') &&
                !/nano.?kontrol/i.test(output.name || '')) ||
            outputs.find((output) => !/through/i.test(output.name || '')) ||
            outputs[0];

        state.output = preferred;
        state.outputId = preferred.id;
        select.value = preferred.id;
    }

    function updateConnection() {
        const indicator = ui.connectionIndicator;
        const text = ui.connectionText;
        let label = 'MIDI offline';
        let connected = false;

        if (!navigator.requestMIDIAccess) {
            label = 'WebMIDI unavailable';
        } else if (state.midiError) {
            label = 'MIDI unavailable';
        } else if (!state.midi) {
            label = 'MIDI permission needed';
        } else if (state.input && state.output) {
            label = 'MIDI ready';
            connected = true;
        } else if (state.output) {
            label = 'Output ready';
            connected = true;
        } else if (state.input) {
            label = 'Input ready';
            connected = true;
        } else {
            label = 'No MIDI I/O';
        }

        indicator.classList.toggle('connected', connected);
        text.textContent = label;
    }

    /* Exporting and persistence ---------------------------------------- */

    function exportMidi() {
        try {
            const bytes = buildMidiFile(state.pattern);
            const name = midiFileName(state.pattern);
            const blob = new Blob([bytes], { type: 'audio/midi' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = name;
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            setStatus(`Exported ${name}.`, 'success');
        } catch (err) {
            setStatus(err.message || 'Could not create the .mid file.', 'error');
        }
    }

    function generatePattern() {
        const scale = ui.genScale.value;
        if (scale === 'Blade') {
            const wasPlaying = state.playing;
            if (wasPlaying) stopPlayback();
            state.pattern.steps = bladePreset();
            state.pattern.playMode = 'AB';
            state.pattern.bpm = 130;
            state.pattern.rate = '16';
            state.editBank = 0;
            state.position = 0;
            state.visualStep = 0;
            syncControlsFromPattern();
            renderAll();
            persist();
            ui.generateBtn.title = 'Loaded Blade · +12 semitones · 130 BPM';
            if (wasPlaying) startPlayback();
            return;
        }

        const seed = freshAcidSeed();
        const generated = generateAcidSteps(scale, seed);
        const offset = state.editBank * STEP_COUNT;
        for (let index = 0; index < STEP_COUNT; index++) {
            state.pattern.steps[offset + index] = generated[index];
        }
        renderAll();
        persist();
        ui.generateBtn.title =
            `Generated a ${scale} line in bank ${state.editBank === 0 ? 'A' : 'B'}` +
            ` · seed ${seed}`;
    }

    async function importMidiFile(file) {
        try {
            const buffer = await file.arrayBuffer();
            if (!MidiFileLoader) throw new Error('MIDI loader is not available.');
            const midi = MidiFileLoader.parseMidiFile(new Uint8Array(buffer));
            const steps = midiToSteps(midi, TOTAL_STEPS);
            if (state.playing) stopPlayback();

            state.pattern.steps = steps;
            if (midi.bpm) state.pattern.bpm = midi.bpm;

            const hasA = steps.slice(0, STEP_COUNT).some((step) => step.gate);
            const hasB = steps.slice(STEP_COUNT).some((step) => step.gate);
            state.pattern.playMode = hasA && hasB ? 'AB' : (hasB ? 'B' : 'A');
            state.editBank = state.pattern.playMode === 'B' ? 1 : 0;
            state.position = 0;
            state.visualStep = 0;

            syncControlsFromPattern();
            renderAll();
            persist();
        } catch (err) {
            setStatus(err.message || 'Could not import the MIDI file.', 'error');
        }
    }

    function resetPattern() {
        if (!window.confirm('Reset both banks to the default pattern?')) {
            return;
        }
        if (state.playing) stopPlayback();
        state.pattern = defaultPattern();
        state.editBank = 0;
        state.position = 0;
        state.visualStep = 0;
        syncControlsFromPattern();
        renderAll();
        persist();
        setStatus('Pattern reset.', 'info');
    }

    function loadPattern() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return defaultPattern();
            return normalizePattern(JSON.parse(raw));
        } catch (err) {
            return defaultPattern();
        }
    }

    function persist() {
        clearTimeout(state.persistTimer);
        state.persistTimer = setTimeout(() => {
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(state.pattern));
            } catch (err) {
                /* Storage may be unavailable; the pattern still works. */
            }
        }, 150);
    }

    function setStatus(text, kind) {
        if (kind !== 'error') {
            ui.status.textContent = '';
            ui.status.className = 'message';
            return;
        }
        ui.status.textContent = text;
        ui.status.className = 'message error';
    }

    /* Menu and scenes -------------------------------------------------- */

    function openMenu(open) {
        ui.menu.classList.toggle('open', open);
        ui.menuOverlay.classList.toggle('active', open);
        ui.menuBtn.setAttribute('aria-expanded', String(open));
        ui.menu.setAttribute('aria-hidden', String(!open));
        ui.menu.toggleAttribute('inert', !open);
    }

    function showScene(name) {
        for (const scene of document.querySelectorAll('.scene')) {
            scene.classList.toggle('active', scene.id === `scene-${name}`);
        }
        for (const item of document.querySelectorAll('.nav-item')) {
            item.classList.toggle('active', item.dataset.scene === name);
        }
        openMenu(false);
    }

    /* Events ----------------------------------------------------------- */

    function wireEvents() {
        ui.menuBtn.addEventListener('click', () => {
            openMenu(!ui.menu.classList.contains('open'));
        });
        ui.menuClose.addEventListener('click', () => openMenu(false));
        ui.menuOverlay.addEventListener('click', () => openMenu(false));
        for (const item of document.querySelectorAll('.nav-item')) {
            item.addEventListener('click', () => showScene(item.dataset.scene));
        }
        openMenu(false);

        ui.playBtn.addEventListener('click', onPlayPress);
        ui.stopBtn.addEventListener('click', onStopPress);
        ui.backBtn.addEventListener('click', () => stepBy(-1));
        ui.forwardBtn.addEventListener('click', () => stepBy(1));
        ui.loopToggle.addEventListener('change', toggleLoop);
        ui.exportBtn.addEventListener('click', exportMidi);
        ui.resetBtn.addEventListener('click', resetPattern);
        ui.generateBtn.addEventListener('click', generatePattern);

        ui.bankABtn.addEventListener('click', () => setEditBank(0));
        ui.bankBBtn.addEventListener('click', () => setEditBank(1));
        ui.playModeSelect.addEventListener('change', () => {
            setPlayMode(ui.playModeSelect.value);
        });
        ui.transposeDownOctave.addEventListener('click', () => transposePattern(-12));
        ui.transposeDown.addEventListener('click', () => transposePattern(-1));
        ui.transposeUp.addEventListener('click', () => transposePattern(1));
        ui.transposeUpOctave.addEventListener('click', () => transposePattern(12));
        ui.importBtn.addEventListener('click', () => ui.importFile.click());
        ui.importFile.addEventListener('change', () => {
            const file = ui.importFile.files[0];
            if (file) importMidiFile(file);
            ui.importFile.value = '';
        });

        ui.setBtn.addEventListener('pointerdown', (event) => {
            event.preventDefault();
            setSetHeld(true);
        });
        window.addEventListener('pointerup', () => setSetHeld(false));
        window.addEventListener('pointercancel', () => setSetHeld(false));

        ui.bpmInput.addEventListener('change', () => {
            const bpm = clampInt(numberOr(ui.bpmInput.value, state.pattern.bpm), 20, 300);
            applyTimingChange(() => {
                state.pattern.bpm = bpm;
            });
            ui.bpmInput.value = String(state.pattern.bpm);
        });

        ui.rateSelect.addEventListener('change', () => {
            const rate = ui.rateSelect.value;
            if (!Object.prototype.hasOwnProperty.call(RATES, rate)) {
                ui.rateSelect.value = state.pattern.rate;
                return;
            }
            applyTimingChange(() => {
                state.pattern.rate = rate;
            });
        });

        ui.channelSelect.addEventListener('change', () => {
            state.pattern.channel = clampInt(ui.channelSelect.value, 0, 15);
            updateReadouts();
            persist();
        });

        ui.roleSelect.addEventListener('change', () => {
            state.pattern.roleMode = ui.roleSelect.value === 'knob-velocity'
                ? 'knob-velocity'
                : 'knob-note';
            persist();
        });

        ui.midiInput.addEventListener('change', () => {
            const input = state.midi
                ? state.midi.inputs.get(ui.midiInput.value)
                : null;
            bindInput(input);
            updateConnection();
            setStatus(
                input ? `Input: ${input.name || input.id}` : 'No MIDI input selected.',
                'info'
            );
        });

        ui.midiOutput.addEventListener('change', () => {
            if (state.playing) {
                stopPlayback({ message: 'Stopped: output changed.' });
            }
            state.output = state.midi
                ? state.midi.outputs.get(ui.midiOutput.value) || null
                : null;
            state.outputId = state.output ? state.output.id : '';
            updateConnection();
            setStatus(
                state.output
                    ? `Output: ${state.output.name || state.output.id}`
                    : 'No MIDI output selected.',
                'info'
            );
        });

        ui.refreshMidi.addEventListener('click', () => {
            initMidiAccess({ notify: true }).catch(() => {});
        });

        window.addEventListener('keydown', onKeyDown);
        window.addEventListener('keyup', onKeyUp);
        window.addEventListener('blur', () => setSetHeld(false));
        document.addEventListener('visibilitychange', () => {
            if (state.playing && document.hidden) {
                startKeepAlive();
                schedule();
            }
        });
        window.addEventListener('pagehide', () => stopPlayback());
    }

    function applyTimingChange(mutate) {
        const wasPlaying = state.playing;
        const position = wasPlaying ? currentVisualStep() : state.position;

        if (wasPlaying) stopPlayback();
        mutate();
        state.position = position;
        state.visualStep = position;
        updateReadouts();
        updatePlayhead();
        syncControlsFromPattern();
        persist();

        if (wasPlaying) startPlayback();
    }

    function onKeyDown(event) {
        if (event.key === 'Escape' && ui.menu.classList.contains('open')) {
            event.preventDefault();
            openMenu(false);
            return;
        }

        if (event.key === 'Shift') {
            setSetHeld(true);
            return;
        }

        const target = event.target;
        const tag = target && target.tagName;
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' ||
            (target && target.isContentEditable)) {
            return;
        }

        if (event.key === ' ' || event.code === 'Space') {
            event.preventDefault();
            if (event.repeat) return;
            if (state.playing) {
                onStopPress();
            } else {
                onPlayPress();
            }
        } else if (event.key === 'ArrowLeft') {
            event.preventDefault();
            stepBy(-1);
        } else if (event.key === 'ArrowRight') {
            event.preventDefault();
            stepBy(1);
        } else if (event.key === 'Escape') {
            event.preventDefault();
            if (state.playing) stopPlayback({ message: 'Stopped.' });
        }
    }

    function onKeyUp(event) {
        if (event.key === 'Shift') setSetHeld(false);
    }

    /* ------------------------------------------------------------------ */

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
})();
