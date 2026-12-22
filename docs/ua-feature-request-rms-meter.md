## What I'd like

A per-stream RMS (or momentary-loudness) value on `Meter`, alongside `level`, `peak` and `clip`.

## Why

`meter.level` is documented as "Current level per stream", but it measures peak-like, not average. I
measured it in LUNA 3.1.3 with two 1 kHz reference files at −18.00 dBFS RMS, each solo'd, master
chain in place:

| file         | file peak | file RMS | meter.level | meter.peak |
| ------------ | --------- | -------- | ----------- | ---------- |
| 1 kHz sine   | −14.99    | −18.00   | −13.90      | −13.89     |
| 1 kHz square | −18.00    | −18.00   | −10.55      | −10.39     |

`level` tracks `peak`. For the sine, the chain's level gain is +1.1 dB (file peak −14.99 → `peak`
−13.89), so an RMS `level` would have read −16.9 dBFS, not −13.90. (The square sits 7.6 dB above its
own file peak on both meters — the band-limited, saturating master chain ringing on its edges, which
is expected.)

So there is no live, average-responding number available to an Add On:

- `level` and `peak` are both peak-like; `clip` is a flag.
- RMS cannot be derived from block peaks: waveforms with the same block peak differ by tens of dB in
  RMS (a square, a sine and a 100 µs pulse at the same peak read 0 / −3 / −26 dB relative to it).
- `source.analysis.loudness` is a stored, per-source, pre-master result — not live, and not the master.
- The only sample-bearing path today is a bounce to a file (which is how our true-peak scan works);
  a live average needs the field.

## Impact

A VU-style meter (ANSI C16.5-1942 / IEC 60268-17 ballistics) fed by a peak reads about +3 dB high on
a sine and more on transients — a kick loop read +3 to +6 dB against an opto compressor's output VU
on the same signal. Any live loudness or average-responding meter in an Add On has the same problem.
LUNA already computes loudness for source analysis, so the engine side exists; the ask is to publish
it on the meter.

## Suggest

`meter.rms` (or `meter.loudness`) per stream, 0..1 like `level`/`peak` (or in dBFS), pushed at the
same rate as `level`. A momentary (400 ms) or short-term (3 s) loudness would also suit loudness
tools if RMS is not something the meter has.

## Environment

LUNA 3.1.3 (build 4723), macOS 27 arm64, SDK 3.1.3, Add On: Yazata's Meter (`com.grobbie.yazatameter`).

LUNA BUILDER SDK IMPROVEMENT: a live RMS / loudness value on `Meter`.
