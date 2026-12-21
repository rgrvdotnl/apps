Logue Control
=============


Browser page to read and change the KORG NTS-1 mkII Global settings (including
EG Legato, MIDI channel, input routing, clock, etc.) over the stock SysEx
Global Data Dump protocol documented in the NTS-1 mkII MIDI Implementation
v1.00:

- `0x0E` Global Data Dump Request: reads the 32-byte `GLOB ... GLED` block.
- `0x51` Global Data Dump: writes the block as 37 packed 7-bit bytes; the
  device replies with ACK/NAK (`0x23`/`0x24`).
- Offsets 4..18 hold the 15 settings; Legato Mode is offset 17.

This works on stock firmware. The page lists only MIDI devices whose name
contains `mkII`, so an original NTS-1 or other KORG device connected at the
same time is not sent any MIDI messages.

The page links to <https://apps.rgrv.nl/logue-upload-tool> for unit uploads.


## Run

```sh
cd ~/Projects/gbraad-music/logue-control
python3 -m http.server 8000
```

Open <http://localhost:8000> in Chrome, Chromium or Edge. Web MIDI needs a
secure context (`http://localhost` or HTTPS) and SysEx permission. Press
'Connect MIDI', select the NTS-1 mkII if necessary, then 'Read from device'.
Edit settings, press 'Write to device', confirm, wait for the write, then
restart the NTS-1 mkII to apply the new Globals.

