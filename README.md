# png-squeeze — a lossless PNG recompressor

Entry for the make.fun bounty **png-squeeze-01-run-20261127**: a self-contained
`main.ts` (Node, standard library only) that reads the eight PNGs under
`/input/<id>/image.png` and writes pixel-exact recompressions to
`/output/<id>/image.png` — same pixels including the RGB of fully transparent
pixels, encoded with only IHDR/PLTE/tRNS/IDAT/IEND chunks.

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Sidik9991/makefun-png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Sidik9991/makefun-png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Bounty: https://make.fun/bounty/png-squeeze-01-run-20261127

## How it squeezes

1. **Decode** any stored PNG to RGBA (all colour types, full unfiltering).
2. **Re-express** the pixels in every lossless form that fits: palette
   (several index orders, transparent entries first so tRNS stays short),
   greyscale, grey+alpha, RGB, RGBA, and a transparent-colour-key form when
   one colour is fully transparent. Duplicate forms are dropped.
3. **Screen filters per form** — the five fixed filters plus two adaptive
   heuristics (minimum absolute signed sum, fewest distinct pairs) — weighed
   with a real zlib level-6 deflate, then a per-row brute-force filter pass
   (trial deflates with a 32 KiB dictionary) on the winning form.
4. **Final weigh-in** at zlib level 9 (three option sets) over the best
   distinct filtered streams.
5. **Optimal-parse deflate**: a custom deflater (hash-chain match finder
   offering both the longest match and the best short-distance match, a
   backward dynamic program with exact integer bit costs including extra
   bits, package-merge length-limited Huffman codes, dynamic and fixed
   blocks) tries the brute-force stream first. Every custom stream is
   inflate-verified before use; any failure falls back to zlib's stream.
6. The smallest verified result wins. All budgets are counted in **bytes of
   work, never wall-clock time**, so two runs over the same inputs produce
   byte-identical outputs.

Measured on the kit's practice set (local grader scale): **709,092 of
1,000,000**, against the house fixed-paeth baseline's 420,399 — every
instance answered, every output pixel-exact and deterministic.
