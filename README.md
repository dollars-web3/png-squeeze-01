# png-squeeze-01 — lossless PNG recompressor

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/dollars-web3/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/dollars-web3/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

`main.ts` (Node 22, built-in modules only) reads each screenshot at
`/input/<id>/image.png` — a stored, unfiltered RGBA PNG — and writes the same
image back as the smallest valid PNG it can find, losslessly: every pixel,
including the RGB of fully transparent pixels, decodes exactly as before.

How it squeezes:

- **Own PNG decoder**: parses the chunks, inflates the IDAT stream and undoes
  any of the five row filters to recover raw RGBA pixels.
- **Exact representation choice**: counts distinct RGBA colours and checks the
  grey / opaque properties, then races every representation that reproduces
  the image exactly — palette (colour type 3, two palette orders:
  most-frequent-first and packed-value order, `tRNS` for translucent entries
  with trailing opaque alphas trimmed), grey (0), grey+alpha (4), RGB (2) or
  RGBA (6) — and keeps the smallest file.
- **Filter race**: per representation it builds six filtered streams — three
  per-row adaptive ones (scored by MSAD, by a histogram sum that favours
  LZ77-matchable rows, and by true histogram cost) and three fixed ones
  (Sub, Up, Paeth) — deflates each at zlib level 9, then races the winner
  across `Z_FILTERED` and memLevel 8/9 parameter sets. Smallest IDAT wins.
- **Deterministic**: the output is a pure function of the input bytes — no
  clock, no environment, no randomness — so repeated runs are byte-identical.

On the kit's practice set it averages ≈687 points per screenshot against the
house baseline fixed-paeth's ≈420, in about 20 seconds of the 60-second
whole-set budget.
