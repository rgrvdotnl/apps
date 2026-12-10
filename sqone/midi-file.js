/* MIDI file loading, adapted from meister/web/sequencer-scene.js. */
(function (global) {
    'use strict';

    function readVarLen(data, pos) {
        let value = 0;
        let byte;
        let bytesRead = 0;
        do {
            if (pos >= data.length) {
                throw new Error('MIDI data ended in a variable-length value.');
            }
            if (bytesRead >= 4) {
                throw new Error('MIDI variable-length value is too long.');
            }
            byte = data[pos++];
            value = (value << 7) | (byte & 0x7F);
            bytesRead++;
        } while (byte & 0x80);
        return [value, pos];
    }

    function parseTrack(trackData, ppqn, notes) {
        let pos = 0;
        let tick = 0;
        let runningStatus = 0;
        let tempo = 0;
        const active = new Map();

        const close = (key, at) => {
            const note = active.get(key);
            if (!note) return;
            active.delete(key);
            notes.push({
                tick: note.tick,
                dur: Math.max(0, at - note.tick),
                note: note.note,
                velocity: note.velocity
            });
        };

        while (pos < trackData.length) {
            const [delta, next] = readVarLen(trackData, pos);
            pos = next;
            tick += delta;
            if (pos >= trackData.length) break;

            let status = trackData[pos];
            if (status < 0x80) {
                if (!runningStatus) {
                    throw new Error('MIDI running status without a status byte.');
                }
                status = runningStatus;
            } else {
                pos++;
                runningStatus = status;
            }

            const messageType = status & 0xF0;

            if (messageType === 0x90 || messageType === 0x80) {
                if (pos + 1 >= trackData.length) {
                    throw new Error('MIDI data ended in a note event.');
                }
                const note = trackData[pos++];
                const velocity = trackData[pos++];
                const key = (status & 0x0F) * 128 + note;
                close(key, tick);
                if (messageType === 0x90 && velocity > 0) {
                    active.set(key, { tick, note, velocity });
                }
            } else if (messageType === 0xC0 || messageType === 0xD0) {
                pos++;
            } else if (messageType >= 0x80 && messageType <= 0xE0) {
                pos += 2;
            } else if (status === 0xFF) {
                if (pos >= trackData.length) break;
                const metaType = trackData[pos++];
                const [length, nextPos] = readVarLen(trackData, pos);
                pos = nextPos;
                if (pos + length > trackData.length) {
                    throw new Error('MIDI meta event extends past the track.');
                }
                if (metaType === 0x51 && length === 3 && !tempo) {
                    const value = (trackData[pos] << 16) |
                        (trackData[pos + 1] << 8) | trackData[pos + 2];
                    if (value > 0) tempo = value;
                }
                pos += length;
            } else if (status === 0xF0 || status === 0xF7) {
                const [length, nextPos] = readVarLen(trackData, pos);
                pos = nextPos;
                if (pos + length > trackData.length) {
                    throw new Error('MIDI sysex event extends past the track.');
                }
                pos += length;
            } else {
                pos++;
            }
        }

        for (const key of [...active.keys()]) close(key, tick);
        return tempo;
    }

    function parseMidiFile(input) {
        const data = input instanceof Uint8Array ? input : new Uint8Array(input);
        if (data.length < 14) throw new Error('Not a Standard MIDI File.');
        if (String.fromCharCode(data[0], data[1], data[2], data[3]) !== 'MThd') {
            throw new Error('Not a Standard MIDI File.');
        }

        const headerLength = (data[4] << 24) | (data[5] << 16) |
            (data[6] << 8) | data[7];
        if (headerLength < 6 || 8 + headerLength > data.length) {
            throw new Error('Bad MIDI header.');
        }

        const trackCount = (data[10] << 8) | data[11];
        const division = (data[12] << 8) | data[13];
        if (division & 0x8000) {
            throw new Error('SMPTE MIDI timing is not supported.');
        }

        const ppqn = division || 480;
        const notes = [];
        let tempo = 0;
        let pos = 8 + headerLength;
        let tracks = 0;

        while (pos + 8 <= data.length) {
            const header = String.fromCharCode(
                data[pos], data[pos + 1], data[pos + 2], data[pos + 3]
            );
            const length = (data[pos + 4] << 24) | (data[pos + 5] << 16) |
                (data[pos + 6] << 8) | data[pos + 7];
            const start = pos + 8;
            const end = start + length;
            if (end > data.length) throw new Error('Truncated MIDI track.');
            if (header === 'MTrk') {
                const trackTempo = parseTrack(data.slice(start, end), ppqn, notes);
                if (trackTempo && !tempo) tempo = trackTempo;
                tracks++;
            }
            pos = end;
        }

        if (tracks === 0) throw new Error('No MIDI tracks found.');
        notes.sort((a, b) => a.tick - b.tick || a.note - b.note);
        return {
            trackCount,
            ppqn,
            notes,
            bpm: tempo ? Math.max(20, Math.min(300,
                Math.round(60000000 / tempo))) : 0
        };
    }

    const api = { parseMidiFile, readVarLen };
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    } else {
        global.MidiFileLoader = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this);
