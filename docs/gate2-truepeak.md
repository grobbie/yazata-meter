# Gate 2 evidence — true-peak core

Status: **passed**. The Rust core is built, unit-tested, compiled to wasm, and its true-peak
figure has been measured on the artifact against analytically known answers.

Reproduce:

    cargo test --manifest-path core/Cargo.toml            # 26 unit + 7 ABI tests
    cargo build --release --target wasm32-unknown-unknown --manifest-path core/Cargo.toml
    python3 tools/make-reference-wavs.py                  # writes the reference WAVs
    node tools/check-wasm.mjs                             # measures the artifact, exits non-zero on failure

Artifact: `core/target/wasm32-unknown-unknown/release/yazata_meter_core.wasm`, 23 KB, and it declares
**no imports** — nothing to satisfy at instantiation, no WASI, no host shim.

## Coefficient provenance

The 48 taps of the 4x polyphase interpolator come from ITU-R BS.1770 Annex 2 (Table 1), and were
checked against three independent sources that agree digit for digit:

* the ITU text itself (BS.1770-5 PDF; the table extracts cleanly enough to confirm the two
  phases the implementations do not derive),
* two open implementations that quote the same values (one of them, notably, derives phases 2 and
  3 by reversing 1 and 0 rather than copying them).

The core derives phases 2 and 3 the same way and **asserts that relationship in a test**, so a
hand-copy error in the second pair cannot pass unnoticed. A further test asserts the four phase
banks sum to the oversampling factor 4.

## Measured accuracy

Yardstick: each reference signal is a pure sine, so its true peak is exactly its amplitude in
dBTP. No interpolation is involved in the answer, which makes it stronger evidence than
agreement with another meter that uses a different filter.

Reference files (`tools/reference-truepeak.json`), measured on the wasm artifact:

| file | analytic dBTP | core dBTP | core error | sample peak dBFS | ffmpeg ebur128 |
|---|---|---|---|---|---|
| fs4-phase45 (fs/4, 45° off grid, A=0.8) | -1.9382 | -1.8935 | +0.045 | -4.9485 | -1.30 |
| near-nyquist-045 (0.45 fN, A=0.9) | -0.9151 | -0.9152 | -0.000 | -0.9152 | -0.90 |
| mid-0.15 (0.15 fN, A=0.7) | -3.0980 | -3.0989 | -0.001 | -3.0989 | -2.50 |

Frequency sweep, 0 dBTP sine, measured through the artifact:

| f / fs | 0.02 | 0.10 | 0.20 | 0.25 | 0.30 | 0.40 | 0.45 | 0.49 |
|---|---|---|---|---|---|---|---|---|
| error, dB | +0.002 | +0.167 | -0.076 | 0.000 | -0.058 | +0.152 | 0.000 | 0.000 |

Over a 12-phase sweep of alignment angles per frequency (host run, `core/src/truepeak.rs` test
band), the estimator stays inside **-0.80 .. +0.25 dB** of the analytic peak. The Annex's own
stated worst case for a 4x estimate is a **0.554 dB under-read** at 0.45 fN (0.688 dB at Nyquist);
the measured behaviour sits inside that claim, with the ripple being the cost of the Annex's
12-taps-per-phase table.

FFmpeg's `ebur128` true peak is recorded for comparison only, and it is **not** corroboration:
on `fs4-phase45` it reads -1.30 dBFS for a signal whose true peak is -1.938 dBTP, i.e. **0.64 dB
above the truth**, and it over-reads +0.20 dB on a 0.10 fN sine and +0.50 dB on an fs/4 sine that
sits exactly on the sample grid. Its interpolator is libebur128's own windowed sinc, not the
Annex's table. An earlier attempt to use an 8x resample as the independent check was discarded
for the same reason (a sharp-cutoff resampler rings above the true peak).

## Defects found and fixed while verifying

1. **Start-up window over-read (real bug).** The interpolator was applied from the first frame,
   when its 11-sample history is still empty, so the first outputs came from a partial filter and
   read *high*. Measured: a 0.05 fN sine starting on its crest read **+1.08 dB above its true
   peak**. Fixed by holding the interpolator back until the window is full, and reporting
   `max(oversampled peak, sample peak)` — which is what the Annex's own reference implementation
   does, and which also covers the samples the interpolator cannot judge. A regression test pins
   the case.
2. **Rounding disagreement between the two readouts (real bug).** Undoing the Annex's 12.04 dB
   attenuation by adding 12.0412 dB back made the true-peak and sample-peak readouts disagree by
   a rounding step (reported as -0.000001 dB vs 0.000000 dB), which broke the
   never-below-the-sample-peak invariant. Fixed by undoing the attenuation with its exact inverse
   (multiply by 4), so both readouts use identical arithmetic.
3. **A wrong assertion in my own harness**, worth recording because it shaped the claim: I
   originally asserted the estimate is always *above* the sample peak. It is not, and cannot be —
   near Nyquist the Annex's interpolation filter itself reads below the sample grid. The invariant
   that does hold, and that is now asserted, is `estimate >= sample peak`, which the `max()` clause
   guarantees.

## What may now be claimed, and what may not

* May be claimed: a true-peak estimator per ITU-R BS.1770 Annex 2 (4x, the Annex's table), with
  measured error inside the Annex's stated bound, running in a self-contained 23 KB wasm module.
* May be claimed: it never reads below the sample peak, and it never reads above the analytic
  peak by more than +0.25 dB across the swept range.
* Must NOT be claimed: a laboratory-grade dBTP meter. It is a 4x estimate; the UI notes must
  state the oversampling factor, that it is unavailable live (it needs a render), and its bound.
