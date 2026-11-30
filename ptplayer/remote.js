/* SPDX-License-Identifier: MIT */
/* remote.js -- the pet_remote wire over WebMIDI.
 *
 * The replayer speaks F0 7D 03 <cmd> <payload> F7. This module owns the MIDI
 * access, the output selection and the SysEx framing; it does not know what a
 * state or a cell is. The page decodes the answers and drives its view. The
 * command bodies are the shared pet_remote ones (petcore-borg's
 * `src/pet_remote_body.h` and `web/README.md`).
 *
 * The link is deliberately separate from the local engine: the same page can
 * run petcore in an AudioWorklet (local) or control a petcore-pico, a
 * drumlogue unit or a petcore-daemon virtual port (remote).
 */
(() => {
  "use strict";

  const MFR = 0x7d;
  const DEVICE = 0x03;

  const REQ = {
    HELLO: 0x01,
    STATE: 0x02,
    CELLS: 0x03,
    TRANSPORT: 0x04,
    LANESET: 0x05,
    TRACK: 0x06,
    SONGS: 0x07,
    SONG: 0x08,
    FIRE: 0x09,
  };

  const ANSWERS = {
    0x41: "HELLO",
    0x42: "STATE",
    0x43: "CELLS",
    0x45: "LANESET",
    0x46: "TRACK",
    0x47: "SONGS",
    0x48: "SONG",
    0x49: "FIRE",
  };

  function pair(d, i) {
    return d[i] | (d[i + 1] << 7);
  }

  function hex(bytes) {
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(" ");
  }

  function describe(d) {
    switch (d[3]) {
      case 0x41:
        return "version " + d[4] + "." + d[5] +
               " orders=" + pair(d, 6) + " songs=" + pair(d, 8);
      case 0x42:
        return "loaded=" + d[4] + " playing=" + d[5] +
               " order=" + d[7] + " pattern=" + pair(d, 8) +
               " rows=" + pair(d, 14) + " bpm=" +
               (pair(d, 16) / 10).toFixed(1) + " slot=" + d[25];
      case 0x43:
        return "track=" + d[4] + " first=" + pair(d, 5) + " n=" + d[7];
      case 0x45:
        return "track=" + d[4] + " mute=" + d[5] + " solo=" + d[6];
      case 0x46:
        return "page=" + d[4];
      case 0x47: {
        const names = [];
        let p = 9;
        for (let i = 0; i < d[8]; i++) {
          const len = d[p++];
          let name = "";
          for (let c = 0; c < len; c++) name += String.fromCharCode(d[p++]);
          names.push(name);
        }
        return "first=" + pair(d, 4) + " total=" + pair(d, 6) + " " +
               names.join(" ");
      }
      case 0x48:
        return "slot=" + d[4];
      default:
        return "";
    }
  }

  function create(options) {
    const log = options.log || (() => {});
    const onFrame = options.onFrame || (() => {});
    const onPorts = options.onPorts || (() => {});
    const onStatus = options.onStatus || (() => {});

    let access = null;
    let output = null;
    let input = null;
    const opened = new Set();
    let pairWarned = "";
    let sent = 0;
    let received = 0;

    function outputs() {
      return access === null ? [] : Array.from(access.outputs.values());
    }

    function connected() {
      return output !== null && input !== null;
    }

    function outputName() {
      return output !== null ? (output.name || output.id) : "";
    }

    function inputName() {
      return input !== null ? (input.name || input.id) : "";
    }

    function publishPorts() {
      onPorts(outputs(), output !== null ? output.id : "");
    }

    function publishStatus() {
      onStatus(connected(), outputName());
    }

    /* The two halves of one MIDI device share its sequencer client; the port
     * number after the last colon is the half, on Linux and ALSA. Windows ids
     * are opaque, so there the id has to match whole. */
    function sameUnit(left, right) {
      const a = String(left.id || "");
      const b = String(right.id || "");
      if (a === b) return true;
      const cut = a.lastIndexOf(":");
      if (cut <= 0 || b.lastIndexOf(":") <= 0) return false;
      return a.slice(0, cut) === b.slice(0, cut);
    }

    function pairedInput() {
      if (output === null || access === null) return null;
      const inputs = Array.from(access.inputs.values())
          .filter((port) => port.state !== "disconnected");
      let found = inputs.find((port) => port.id === output.id);
      if (!found) found = inputs.find((port) => sameUnit(port, output));
      if (!found) {
        const want = output.name || "";
        found = inputs.find((port) => {
          const have = port.name || "";
          return have !== "" && want !== "" &&
                 (have === want || have.includes(want) || want.includes(have));
        });
      }
      /* The two halves do not always carry the same name, and Firefox's ids
       * are opaque. Prefer a board by name; then accept a lone input. */
      if (!found) {
        const boards = inputs.filter((port) =>
            /petcore|ptplayer|borg|daemon/i.test(port.name || ""));
        if (boards.length === 1) found = boards[0];
      }
      if (!found && inputs.length === 1) found = inputs[0];
      return found || null;
    }

    /* Only the input paired with the selected output is opened. Listening to
     * every input lets a second petcore player's answers overwrite the state
     * and song list; opening every input also accumulates browser MIDI
     * clients on every reconnect. */
    function bindInputs() {
      if (access === null) {
        input = null;
        return;
      }

      const paired = pairedInput();
      for (const port of access.inputs.values()) {
        const ours = paired !== null && port.id === paired.id;

        if (!ours) {
          port.onmidimessage = null;
          if (opened.has(port.id)) {
            opened.delete(port.id);
            if (typeof port.close === "function")
              port.close().catch(() => {});
          }
          continue;
        }
        if (typeof port.open === "function") port.open().catch(() => {});
        port.onmidimessage = receive;
        opened.add(port.id);
      }

      input = paired;
      if (output !== null && input === null && pairWarned !== output.id) {
        pairWarned = output.id;
        log("sys", "no input paired with " + (output.name || output.id) +
                    "; select that device's MIDI port");
      }
    }

    function bindOutput(next) {
      if (output !== null && typeof output.close === "function") {
        try { output.close(); } catch (err) { /* already gone */ }
      }
      output = next;
      if (output !== null && typeof output.open === "function")
        output.open().catch(() => {});
      bindInputs();
      publishPorts();
      publishStatus();
      if (output !== null) requestAll();
    }

    function select(id) {
      if (access === null) return;
      const next = id !== "" ? access.outputs.get(id) || null : null;
      bindOutput(next);
    }

    /* Only a port that names a replayer is chosen automatically. Picking the
     * first output would send SysEx to whatever else is on the machine. */
    function pickDefault() {
      return outputs().find((port) => /petcore|ptplayer|borg|daemon/i.test(
          port.name || "")) || null;
    }

    function receive(event) {
      const d = event.data;
      if (!d || d.length < 5 || d[0] !== 0xf0 || d[1] !== MFR ||
          d[2] !== DEVICE || d[d.length - 1] !== 0xf7) {
        /* SysEx from another manufacturer is worth saying; ordinary MIDI
         * notes from a keyboard on another port are not. */
        if (d && d.length > 0 && d[0] === 0xf0)
          log("sys", "← foreign   [" + hex(d) + "]");
        return;
      }

      received += 1;
      if (d[3] !== 0x49)
        log("in", "← " + (ANSWERS[d[3]] || "0x" + d[3].toString(16)) +
                  " " + describe(d) + "   [" + hex(d) + "]");
      onFrame(d[3], d);
    }

    function send(cmd, payload = []) {
      const name = Object.keys(REQ).find((k) => REQ[k] === cmd) ||
                   "0x" + cmd.toString(16);
      if (output === null) {
        log("sys", "→ " + name + " not sent: no device connected");
        return false;
      }
      const frame = [0xf0, MFR, DEVICE, cmd, ...payload, 0xf7];
      try {
        output.send(new Uint8Array(frame));
      } catch (err) {
        log("sys", "MIDI send failed: " + err.message);
        return false;
      }
      sent += 1;
      log("out", "→ " + name + " " + payload.join(" ") +
                 "   [" + hex(frame) + "]");
      return true;
    }

    /* The unit answers what it is asked; it does not push a snapshot on its
     * own. Every connect and every explicit resync asks for all three. */
    function requestAll() {
      if (output === null) return;
      send(REQ.HELLO);
      send(REQ.STATE);
      send(REQ.SONGS, [0, 0]);
    }

    function refresh() {
      if (access === null) {
        input = null;
        onPorts([], "");
        onStatus(false, "");
        return;
      }
      if (output !== null && !access.outputs.has(output.id)) {
        output = null;
        input = null;
        onStatus(false, "");
      }
      bindInputs();
      publishPorts();
      publishStatus();
    }

    async function connect() {
      if (!("requestMIDIAccess" in navigator)) {
        log("sys", "this browser has no WebMIDI");
        throw new Error("no WebMIDI");
      }
      if (access === null) {
        log("sys", "requesting MIDI access with SysEx…");
        access = await navigator.requestMIDIAccess({ sysex: true });
        access.addEventListener("statechange", refresh);
        log("sys", "MIDI access granted: " + access.inputs.size +
                    " input(s), " + access.outputs.size + " output(s)");
      }
      refresh();
      if (output === null) {
        const port = pickDefault();
        if (port !== null) select(port.id);
      }
      publishPorts();
      publishStatus();
      return connected();
    }

    function disconnect() {
      if (output !== null && typeof output.close === "function") {
        try { output.close(); } catch (err) { /* already gone */ }
      }
      if (access !== null) {
        for (const input of access.inputs.values()) {
          input.onmidimessage = null;
          if (typeof input.close === "function") {
            try { input.close(); } catch (err) { /* already gone */ }
          }
        }
        access.removeEventListener("statechange", refresh);
      }
      access = null;
      output = null;
      input = null;
      opened.clear();
      pairWarned = "";
      publishPorts();
      publishStatus();
    }

    return {
      connect,
      disconnect,
      select,
      send,
      requestAll,
      refresh,
      outputs,
      connected,
      outputName,
      inputName,
      counts: () => ({ sent, received }),
    };
  }

  window.PetRemote = { create, REQ, ANSWERS };
})();
