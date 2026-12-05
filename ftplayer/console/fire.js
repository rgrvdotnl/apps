/* The Akai Fire's link.
 *
 * fire_view.c draws the panel and decodes its buttons and knobs. This file
 * finds the Fire's WebMIDI ports, moves bytes between it and the engine,
 * and reports what it did. Both pages carry it: in petcore the engine is the
 * module in this tab, in petcore-borg it is the unit on the other end of the
 * SysEx wire.
 *
 * Attaching is this file's job: connect() takes the first Fire it sees and
 * the page never picks a unit. On Linux identical units share a name, so a
 * device is the pair of an output and the input with the same port id.
 *
 * The caller supplies:
 *   ready()         async; throws to refuse the connection
 *   onConnect()     the panel is attached; the engine may start drawing
 *   onClose()       the panel is gone
 *   onInput(bytes)  one MIDI message from the panel
 *   onDevices()     optional; the attached MIDI devices changed
 *   status(text, live)
 *   event(text)
 *   panel           optional; true, or { center: true, mount, before },
 *                   builds the Akai Fire section in the Config view
 */
(() => {
  "use strict";

  function connected(port) {
    return port && port.state !== "disconnected";
  }

  function namedFire(port) {
    return /fire/i.test((port && port.name) || "");
  }

  /* The two halves of one unit share its sequencer client; the port number
   * after the last colon is the half. Windows ids are opaque, so there the
   * id has to match whole. */
  function sameUnit(left, right) {
    const a = String(left.id || "");
    const b = String(right.id || "");
    if (a === b) return true;
    const cut = a.lastIndexOf(":");
    if (cut <= 0 || b.lastIndexOf(":") <= 0) return false;
    return a.slice(0, cut) === b.slice(0, cut);
  }

  function shortId(port) {
    const id = String((port && port.id) || "");
    return id.length > 22 ? "..." + id.slice(-22) : id;
  }

  function pair(list, used, output, inputs) {
    let input = inputs.find((port) => !used.has(port) && port.id === output.id);
    if (!input)
      input = inputs.find((port) => !used.has(port) && sameUnit(port, output));
    if (!input)
      input = inputs.find((port) => !used.has(port) &&
          (port.name || "") === (output.name || ""));
    if (!input)
      input = inputs.find((port) => !used.has(port) && namedFire(port));
    if (!input)
      input = inputs.find((port) => !used.has(port));
    if (!input)
      return;

    used.add(input);
    list.push({
      input,
      output,
      fire: namedFire(output) || namedFire(input),
      label: (output.name || input.name || "MIDI") +
          " [" + shortId(output) + "]",
    });
  }

  /* One entry per output, with the input that belongs to it. Outputs without
   * an input are left out: the panel needs both halves. Fires are paired
   * first, so another device cannot take their input. */
  function devicesIn(access) {
    const inputs = Array.from(access.inputs.values()).filter(connected);
    const outputs = Array.from(access.outputs.values()).filter(connected);
    const used = new Set();
    const list = [];

    for (const output of outputs.filter(namedFire))
      pair(list, used, output, inputs);
    for (const output of outputs.filter((port) => !namedFire(port)))
      pair(list, used, output, inputs);
    return list;
  }

  function create(options) {
    const fire = {
      input: null,
      output: null,
      open: false,
      access: null,
    };
    let panel = null;

    function status(text, live) {
      if (panel !== null) {
        panel.status.textContent = text;
        panel.button.textContent = live ? "Disconnect" : "Connect";
      }
      if (options.status) options.status(text, live);
    }

    function event(text) {
      if (options.event) options.event(text);
    }

    async function midiAccess() {
      if (fire.access !== null) return fire.access;
      if (!navigator.requestMIDIAccess)
        throw new Error("this browser has no WebMIDI");
      const access = await navigator.requestMIDIAccess({ sysex: true });
      access.onstatechange = () => {
        if (fire.open && (!connected(fire.input) || !connected(fire.output)))
          disconnect();
        if (options.onDevices) options.onDevices();
      };
      fire.access = access;
      return access;
    }

    /* The first Fire in the list. A device that does not call itself a Fire
     * is never attached by itself. */
    function choose(list) {
      return list.find((device) => device.fire) || null;
    }

    function send(messages) {
      if (fire.output === null || !messages) return;
      for (const message of messages) {
        try {
          fire.output.send(new Uint8Array(message));
        } catch (err) {
          event("fire send: " + err.message);
          disconnect();
          return;
        }
      }
    }

    function disconnect() {
      const input = fire.input;
      const output = fire.output;

      fire.input = null;
      fire.output = null;
      if (input !== null) {
        input.onmidimessage = null;
        if (typeof input.close === "function")
          input.close().catch(() => {});
      }
      if (output !== null && typeof output.close === "function")
        output.close().catch(() => {});
      /* Drop the access object too: reloads otherwise leave Chrome/ALSA with
       * the panel's MIDI input attached to a page that no longer exists. */
      if (fire.access !== null) {
        fire.access.onstatechange = null;
        fire.access = null;
      }
      if (fire.open) {
        fire.open = false;
        if (options.onClose) options.onClose();
      }
      status("not connected", false);
      event("Fire disconnected");
    }

    async function connect() {
      if (fire.open) return false;

      let access;
      try {
        access = await midiAccess();
      } catch (err) {
        event("MIDI access refused: " + err);
        status("access refused", false);
        return false;
      }

      const chosen = choose(devicesIn(access));
      if (chosen === null) {
        const inputs = access.inputs.size;
        const outputs = access.outputs.size;
        const text = inputs + outputs === 0
            ? "no MIDI ports visible"
            : "no Fire in " + inputs + " in / " + outputs + " out";
        event(text);
        status(text, false);
        return false;
      }

      if (options.ready) {
        try {
          await options.ready();
        } catch (err) {
          status(err && err.message ? err.message : "not ready", false);
          return false;
        }
      }

      fire.input = chosen.input;
      fire.output = chosen.output;
      if (typeof fire.output.open === "function")
        fire.output.open().catch(() => {});
      fire.input.onmidimessage = (message) => {
        if (!fire.open || !options.onInput) return;
        options.onInput(message.data);
      };
      fire.open = true;
      if (options.onConnect) options.onConnect();
      status(chosen.label, true);
      event("Fire connected: " + chosen.label);
      return true;
    }

    function toggle() {
      if (fire.open) {
        disconnect();
        return Promise.resolve(false);
      }
      return connect();
    }

    /* The Akai Fire section in the Config view. The page carries no Fire
     * markup; this file builds the controls and wires Connect itself. */
    function buildPanel() {
      if (!options.panel || typeof document === "undefined") return null;
      const settings = typeof options.panel === "object" ? options.panel : {};
      const mount = settings.mount ||
          document.querySelector("#scene-config .container");
      if (mount === null) return null;

      const section = document.createElement("section");
      section.className = "section";
      section.innerHTML =
          '<div class="section-title">Akai Fire</div>' +
          '<div class="button-row"><button id="fireConnect" ' +
          'title="Connect or release the Akai Fire">Connect</button></div>' +
          '<div class="status"><div class="status-item">Panel ' +
          '<span id="fireStatus">not connected</span></div>' +
          (settings.center
            ? '<label class="status-item" for="fireCenter">' +
              '<input id="fireCenter" type="checkbox"> Center on playhead' +
              '</label>'
            : '') +
          '</div>';
      if (settings.before && settings.before.parentNode === mount)
        mount.insertBefore(section, settings.before);
      else
        mount.prepend(section);

      const button = section.querySelector("#fireConnect");
      button.addEventListener("click", () => toggle());
      return {
        section,
        button,
        status: section.querySelector("#fireStatus"),
      };
    }

    panel = buildPanel();

    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", () => {
        if (fire.open) disconnect();
      });
    }

    return {
      connect,
      disconnect,
      toggle,
      send,
      get open() {
        return fire.open;
      },
    };
  }

  window.PetFire = { create };
})();
