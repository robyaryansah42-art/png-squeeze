# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for the [make.fun](https://make.fun) bounty
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
— "Squeeze screenshots into the smallest PNG, 27 November 2026".

## What it does

`main.ts` (Node 22, plain JavaScript in a `.ts` file, no dependencies, no
network) reads the eight screenshots of a set from `/input/<id>/image.png`
(1280×720 RGBA, stored PNG) and writes a lossless, much smaller PNG for
each to `/output/<id>/image.png`, in a single run.

## How it works

1. **Decode** the stored input PNG with a small built-in decoder.
2. **Pick the best colour form per image**: a palette (≤256 colours, tried
   in count order and in luminance order), grey, grey+alpha, RGB or RGBA,
   with a `tRNS` key when the image has a single transparent colour.
3. **Choose filters per row**: every fixed filter (None, Sub, Up, Average,
   Paeth) plus the minimum-sum and fewest-pairs heuristics, screened by
   real zlib size; the winning form is refined with brute-force per-row
   filter selection (each row tried with all five filters, kept by its
   actual compressed size given the bytes before it).
4. **Compress with a small optimal-parsing DEFLATE encoder** written for
   this entry: hash-chain LZ77, a backward dynamic-programming parse that
   evaluates every match length (so a match can end early to land on a
   better position), dynamic Huffman with a 15-bit length limit, and
   fixed-Huffman and stored fallbacks per block. Two parse passes with
   fixed work budgets — a cheap first pass to estimate Huffman costs, a
   full second pass for the parse — so the output is fully deterministic
   (two runs write byte-identical files) and stays inside the 60-second
   wall budget for the whole set of eight.
5. The custom stream is kept only when it beats zlib level 9 on the same
   filtered data; otherwise zlib's stream is used.

On the practice set this scores **723,900 of 1,000,000** (house baseline
fixed-paeth: 420,399), answering all 8 instances, in about 37 seconds.

## Run

```sh
node main.ts   # reads /input/<id>/image.png, writes /output/<id>/image.png
```

`MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` override the directories for
local testing.
