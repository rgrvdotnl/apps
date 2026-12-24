NTS-3 CLUE web control
======================

Web MIDI page for the Adafruit CLUE NTS-3 panel firmware. It uses the same
Regroove visual style as the NTS-1 web page.

Run
---

```sh
cd ~/Projects/gbraad-music/logue-experiments/nts3_panel/web
python3 -m http.server 8000
```

Open <http://localhost:8000> in Chrome or Chromium. Web MIDI needs a secure
context: http://localhost or https. Allow SysEx permission when the browser
asks.

On desktop, connect the CLUE over BLE MIDI so the OS exposes the `NTS3-CLUE`
MIDI port. Select that port and press Connect MIDI. On a phone, use Connect
Bluetooth and select `NTS3-CLUE`.

The page shows:

- Overall section: program number/display, program name and routing.
- FX 1 to FX 4 sections: effect name, ON/OFF button and parameter knobs with
  parameter names and ranges from the CLUE.
- Touch Pad section: sends XY touch down/move/up to the CLUE panel touch path.

SysEx protocol
--------------

Header: `F0 7D 03`, then command, then data, then `F7`. All data bytes are
7-bit. Values are little-endian 7-bit pairs: low 7 bits, then high 7 bits.

| Command | Direction | Data | Meaning |
|---|---|---|---|
| `01` | web to CLUE | none | Ping. Reply `41` plus `NTS3CLUE`. |
| `02` | web to CLUE | `slot` | Read slot fields and parameter values. Reply `42 slot count (lo hi)...`. |
| `03` | web to CLUE | `slot field lo hi` | Write slot field. |
| `04` | web to CLUE | `slot param lo hi` | Write normalized parameter value 0..1023. |
| `05` | web to CLUE | `xlo xhi ylo yhi down` | Panel touch frame with 10-bit X/Y. |
| `07` | web to CLUE | `slot` | Read slot info. Reply `47` with effect name, parameter count, names, min/max, assign and curve. |
| `08` | web to CLUE | none | Re-scrape effect and parameter names. |
| `09` | web to CLUE | none | Read main-board PROG display text. Reply `49 len text`. |
| `47` | CLUE to web | `slot fxlen fx ... count (namelen name min max assign curve)...` | Slot info. |
| `49` | CLUE to web | `len text` | Scraped PROG display text, for example `103'---`. |

Parameter values from the CLUE are actual parameter values. The web page
converts knob values in the parameter range to the normalized 0..1023 value
for command `04`.

Optional NTS-3 USB MIDI
-----------------------

If the browser can see the NTS-3 USB MIDI port, the page also requests the
Current Program Data Dump (`F0 42 30 00 01 72 10 F7`) and Current Program
Number (`F0 42 30 00 01 72 0D F7`) to populate the overall program name and
routing fields. The panel SysEx path remains the source for slot parameters
and names.
