# tracker-console

The shared console for petcore. One home for the Akai Fire view and the
browser tracker surface used by petcore, petcore-borg and firetracker.

## C view

`fire_view.c` and `fire_view.h` draw the 4 x 16 tracker grid on the AKAI
Fire and decode its buttons and knobs. The view is OS-free: it emits MIDI
bytes through a sink and reports decoded intents to the caller.
`fire_effects.h` holds the note and effect values it prints.

The view includes `feuer_input.h`, `feuer_midi_protocol.h`, `feuer_oled.h`
and `feuer_output.h` from libfeuer. A build also compiles libfeuer's
`feuer_oled.c`.

## Browser surface

`fire.js` connects a page to the Fire over WebMIDI. `tracker.js` and
`tracker.css` draw the pattern view used beside it. The view takes a `theme`
config option: `tomorrow-night-bright` (the default), `polyterm` or `regroove`.

Open `preview.html` in a browser to see the view and switch between the three
themes. A theme can also be set in the URL, for example
`preview.html?theme=polyterm`.

## Consumers

- petcore: `web/console`
- petcore-borg: `web/console`
- firetracker: `third_party/tracker-console`
