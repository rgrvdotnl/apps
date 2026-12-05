#!/usr/bin/env python3
"""Generate the RVDrum factory presets as .rvdrum files.

Each file is the 268-byte patch documented in
synth/synth_volca_drum_patch.h. The page loads them from presets/, and the
drumlogue and M33 units read the copies under data/volca_drum/presets from
/Programs.
"""

from pathlib import Path
import struct

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
DATA_DIR = REPO / 'data' / 'volca_drum' / 'presets'

LAYER_FIELDS = [
    'wave', 'mod', 'env', 'pquant',
    'pitch', 'level', 'modamt', 'modrate',
    'atk1', 'rel1', 'atk2', 'rel2',
    'gain', 'bitred', 'fold', 'drive',
]
ENUM_MAX = {'wave': 4, 'mod': 2, 'env': 2, 'pquant': 1}

DEFAULT = {
    'wave': 0, 'mod': 0, 'env': 0, 'pquant': 0,
    'pitch': 0.5, 'level': 0.8, 'modamt': 0.0, 'modrate': 0.5,
    'atk1': 0.0, 'rel1': 0.5, 'atk2': 0.5, 'rel2': 0.5,
    'gain': 0.3, 'bitred': 0.0, 'fold': 0.0, 'drive': 0.2,
}
SILENT = dict(DEFAULT, level=0.0)


def layer(**overrides):
    d = dict(DEFAULT)
    d.update(overrides)
    return d


def part(a=None, b=None, pan=0.5, send=0.3, partlevel=0.8):
    return {
        'layers': [a if a is not None else SILENT, b if b is not None else SILENT],
        'pan': pan, 'send': send, 'partlevel': partlevel,
    }


def silent_part():
    return part(partlevel=0.0)


def patch(parts, name, master=0.8, wg=(0.6, 0.4, 0.5)):
    assert len(parts) == 6
    return {'parts': parts, 'name': name, 'master': master, 'wg': wg}


def pack(p):
    buf = bytearray(268)
    buf[0:8] = b'RVDRUM01'
    struct.pack_into('<HH', buf, 8, 1, 268)
    buf[12], buf[13] = 6, 2
    buf[14] = max(0, min(255, round(p['master'] * 100)))
    for i, v in enumerate(p['wg']):
        buf[15 + i] = max(0, min(255, round(v * 100)))

    off = 20
    for part in p['parts']:
        for l in part['layers']:
            for key in LAYER_FIELDS:
                if key in ENUM_MAX:
                    value = int(l[key])
                else:
                    value = round(l[key] * 100)
                buf[off] = max(0, min(255, value))
                off += 1
        for key in ('pan', 'send', 'partlevel'):
            buf[off] = max(0, min(255, round(part[key] * 100)))
            off += 1
        buf[off] = 0
        off += 1
    assert off == 236

    encoded = p['name'].encode('ascii', 'replace')[:31]
    buf[236:236 + len(encoded)] = encoded
    return bytes(buf)


def bank():
    presets = {}

    # Kick: body, click, sub. The release values are on the engine's cubic
    # envelope scale, not seconds.
    parts = [silent_part() for _ in range(6)]
    parts[0] = part(layer(env=1, pitch=0.30, level=1.0, rel1=0.48,
                          gain=0.35, drive=0.35, mod=2, modamt=0.22, modrate=0.55),
                   partlevel=1.0)
    parts[1] = part(layer(wave=4, env=0, pitch=0.80, level=0.28,
                          rel1=0.10, drive=0.2), partlevel=0.7)
    parts[5] = part(layer(env=1, pitch=0.17, level=0.55, rel1=0.58, drive=0.2),
                   partlevel=0.9)
    presets['kick'] = patch(parts, 'Kick')

    # Snare: noise BP plus a noise HP layer, tone, crack and thump.
    parts = [silent_part() for _ in range(6)]
    parts[2] = part(layer(wave=3, env=1, pitch=0.55, level=0.75, rel1=0.55, drive=0.2),
                   layer(wave=4, env=1, pitch=0.62, level=0.40, rel1=0.50),
                   partlevel=0.9)
    parts[3] = part(layer(env=1, pitch=0.48, level=0.45, rel1=0.45), partlevel=0.7)
    parts[1] = part(layer(wave=4, env=0, pitch=0.85, level=0.35, rel1=0.20),
                   partlevel=0.6)
    parts[0] = part(layer(env=1, pitch=0.35, level=0.35, rel1=0.40), partlevel=0.6)
    presets['snare'] = patch(parts, 'Snare')

    # Closed hat: two noise HP layers, now long enough to be a hat rather than
    # a click.
    parts = [silent_part() for _ in range(6)]
    parts[2] = part(layer(wave=4, env=1, pitch=0.78, level=0.80, rel1=0.30,
                          drive=0.35, bitred=0.10),
                   layer(wave=4, env=1, pitch=0.90, level=0.45, rel1=0.24),
                   pan=0.55, partlevel=0.9)
    presets['closed_hat'] = patch(parts, 'Closed Hat')

    # Open hat: the same sources with a much longer release.
    parts = [silent_part() for _ in range(6)]
    parts[2] = part(layer(wave=4, env=1, pitch=0.78, level=0.70, rel1=0.70, drive=0.2),
                   layer(wave=4, env=1, pitch=0.86, level=0.35, rel1=0.62),
                   pan=0.45, partlevel=0.85)
    presets['open_hat'] = patch(parts, 'Open Hat')

    # Tom: three sine layers at different pitches, a long release and no
    # periodic pitch wobble.
    parts = [silent_part() for _ in range(6)]
    parts[4] = part(layer(env=1, pitch=0.45, level=0.90, rel1=0.65),
                   pan=0.45, partlevel=0.9)
    parts[0] = part(layer(env=1, pitch=0.35, level=0.40, rel1=0.50),
                   pan=0.45, partlevel=0.6)
    parts[5] = part(layer(env=1, pitch=0.20, level=0.35, rel1=0.60),
                   pan=0.45, partlevel=0.6)
    presets['tom'] = patch(parts, 'Tom')

    # A tonal perc with a noise transient. It reads as a short lead, which is
    # useful in the bank, so it is named for what it sounds like.
    parts = [silent_part() for _ in range(6)]
    parts[3] = part(layer(env=1, pitch=0.70, level=0.75, rel1=0.45, drive=0.2),
                   pan=0.6, partlevel=0.85)
    parts[4] = part(layer(wave=4, env=0, pitch=0.95, level=0.35, rel1=0.28),
                   pan=0.6, partlevel=0.5)
    parts[1] = part(layer(wave=3, env=0, pitch=0.75, level=0.25, rel1=0.22),
                   pan=0.6, partlevel=0.4)
    presets['perc'] = patch(parts, 'Lead')

    return presets


def main():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    for name, p in bank().items():
        data = pack(p)
        (HERE / f'{name}.rvdrum').write_bytes(data)
        (DATA_DIR / f'{name}.rvdrum').write_bytes(data)
        print(f'{name}.rvdrum  {len(data)} bytes')


if __name__ == '__main__':
    main()
