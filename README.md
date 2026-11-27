# PNG Squeeze — smallest lossless PNG for screenshots

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/xfreehome/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/xfreehome/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG minimiser for 1280x720 RGBA screenshots. Reads `/input/<id>/image.png`, writes the smallest exact PNG it can to `/output/<id>/image.png`. Pure Node 22 (`node:fs` + `node:zlib` only), no network, no clock, fully deterministic (two runs are byte-identical), ~16 s for a set of 8 on one CPU — well inside the 60 s wall.

Built for the [make.fun bounty](https://make.fun/bounty/png-squeeze-01-run-20261127) ($100, deadline 29 Nov 2026).

## How it squeezes

1. **Colour-type reduction** (the big win): one pass counts unique colours (stops after >256), records all-opaque and greyscale. Palette (type 3) when ≤256 colours — by count for flat blocks, by luminance for grey gradients (count order destroys gradient smoothness); grey (type 0) / grey+alpha (type 4) when R=G=B; RGB (type 2) when opaque; RGBA (type 6) otherwise. A single fully-transparent value no opaque pixel uses becomes a tRNS key instead of an alpha channel. A fully transparent pixel's RGB is never zeroed — it decodes exactly.
2. **Per-row filter choice**: fixed None/Sub/Up/Paeth plus adaptive MinSum (PNG spec §12.8) and Pairs (fewest distinct neighbouring byte pairs). Integer only, deterministic.
3. **zlib**: level 9, memLevel 9, windowBits 15. Z_FILTERED by default; the best candidate is also tried with Z_DEFAULT_STRATEGY (wins on about half the images); Z_RLE for the best palette candidate. One IDAT chunk, one zlib stream.

Practice set (kit): **699,897** (baseline fixed-paeth: 420,399). Every output decodes byte-identical to its input, including fully transparent pixels' RGB.

## Run it

```bash
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Files

- `main.ts` — the whole entry (decoder, analyser, filters, candidates, writer)
- `README.md` — this file
- `LICENSE` — MIT
