/* SPDX-License-Identifier: MIT */
/* remote.js -- the pet_remote wire over WebMIDI.
 *
 * FTPico speaks F0 7D 03 <cmd> <payload> F7 on its native USB-C MIDI port,
 * the same wire as petcore-pico. This module owns the MIDI access, the output
 * selection and the SysEx framing; it does not know what a state or a cell is.
 * The page decodes the answers and drives its view. The command bodies are the
 * shared pet_remote ones (petcore-borg's `src/pet_remote_body.h` and
 * `web/README.md`).
 *
 * The replayer is on the board; this page is its remote surface. The Akai Fire
 * can be on the board or attached to this computer and tunneled through the
 * device.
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

    function sameDevice(left, right) {
      if (left === null || right === null) return false;
      if (left.id === right.id) return true;
      if (sameUnit(left, right)) return true;
      const a = left.name || "";
      const b = right.name || "";
      return a !== "" && b !== "" && (a === b || a.includes(b) || b.includes(a));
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
            /ftpico|firetracker|petcore|ptplayer|borg|daemon/i.test(port.name || ""));
        if (boards.length === 1) found = boards[0];
      }
      if (!found && inputs.length === 1) found = inputs[0];
      return found || null;
    }

    /* Open and close are asynchronous. Sending a request before the output's
     * open() has settled is how a page ends up "connected" but silent, and
     * closing an input without waiting leaves the next reload with a stale
     * browser MIDI client. Both are awaited here. */
    async function closePort(port) {
      if (port === null) return;
      port.onmidimessage = null;
      if (typeof port.close === "function") {
        try {
          await port.close();
        } catch (err) {
          /* the port was already gone */
        }
      }
    }

    /* Only the input paired with the selected output is opened. Listening to
     * every input lets a second page's answers overwrite the state and song
     * list; opening every input also accumulates browser MIDI clients on
     * every reconnect. */
    async function bindInputs() {
      if (access === null) {
        input = null;
        return;
      }

      const paired = pairedInput();
      for (const port of Array.from(access.inputs.values())) {
        const ours = paired !== null && port.id === paired.id;

        if (!ours) {
          if (opened.has(port.id)) {
            opened.delete(port.id);
            await closePort(port);
          } else {
            port.onmidimessage = null;
          }
          continue;
        }
        if (typeof port.open === "function") {
          try {
            await port.open();
          } catch (err) {
            log("sys", "MIDI input open failed: " + err.message);
            input = null;
            return;
          }
        }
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

    async function bindOutput(next) {
      if (output !== null && output !== next) await closePort(output);
      output = next;
      if (output !== null) {
        if (typeof output.open === "function") {
          try {
            await output.open();
          } catch (err) {
            log("sys", "MIDI output open failed: " + err.message);
            output = null;
          }
        }
      }
      await bindInputs();
      publishPorts();
      publishStatus();
      if (output !== null) requestAll();
    }

    function select(id) {
      if (access === null) return Promise.resolve();
      const next = id !== "" ? access.outputs.get(id) || null : null;
      return bindOutput(next);
    }

    /* Only a port that names a replayer is chosen automatically. Picking the
     * first output would send SysEx to whatever else is on the machine.
     *
     * FTPico first: a petcore-pico on the same machine also answers pet_remote
     * and would otherwise be selected, showing its own empty workspace instead
     * of this board's /Modules. */
    function pickDefault() {
      const list = outputs();
      return list.find((port) => /ftpico|firetracker/i.test(port.name || "")) ||
             list.find((port) => /petcore|ptplayer|borg|daemon/i.test(
                 port.name || "")) || null;
    }

    function receive(event) {
      const d = event.data;
      if (!d || d.length < 5 || d[0] !== 0xf0 || d[1] !== MFR ||
          d[2] !== DEVICE || d[d.length - 1] !== 0xf7) {
        /* SysEx from another manufacturer is worth saying; the Fire's own
         * panel stream is not, and logging it at 50 Hz would bury the wire.
         * Ordinary MIDI notes from a keyboard on another port are ignored. */
        if (d && d.length > 1 && d[0] === 0xf0 && d[1] !== 0x47)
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

    async function refresh() {
      if (access === null) {
        input = null;
        onPorts([], "");
        onStatus(false, "");
        return;
      }
      if (output !== null && !access.outputs.has(output.id)) {
        await closePort(output);
        output = null;
        input = null;
        onStatus(false, "");
      }
      await bindInputs();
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

      /* A reload can leave the browser's MIDI client for this unit open even
       * though the old page is gone. Re-opening then gives a page that looks
       * connected but hears nothing until the browser is restarted. Release
       * this unit's ports once, then open them deliberately for this page. */
      const hadOutput = output;
      const wanted = output !== null ? output : pickDefault();
      if (wanted !== null) {
        for (const port of Array.from(access.inputs.values())) {
          if (sameDevice(port, wanted) && port.connection === "open")
            await closePort(port);
        }
        if (wanted.connection === "open") await closePort(wanted);
      }
      if (hadOutput !== null) {
        output = null;
        input = null;
        opened.clear();
      }

      await refresh();
      if (output === null) {
        const port = pickDefault();
        if (port !== null) await select(port.id);
      }
      publishPorts();
      publishStatus();
      return connected();
    }

    async function disconnect() {
      /* Start every close before awaiting any of them. On a reload the page
       * can be torn down at the first await; closing the input only after the
       * output's promise settled is what left the stale MIDI input behind. */
      const closing = [];

      if (output !== null) {
        output.onmidimessage = null;
        if (typeof output.close === "function") {
          try { closing.push(output.close()); } catch (err) { /* gone */ }
        }
      }
      if (access !== null) {
        for (const port of Array.from(access.inputs.values())) {
          port.onmidimessage = null;
          if (typeof port.close === "function") {
            try { closing.push(port.close()); } catch (err) { /* gone */ }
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
      await Promise.allSettled(closing.map((p) => Promise.resolve(p)
          .catch(() => {})));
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
