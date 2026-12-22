# What the VU reads, measured

The needle is a VU *movement* driven by a peak-like level, not an average-responding VU. This records
the measurement behind that, because it is the thing a careful user notices: a reference VU (or any
average-responding VU plug-in, e.g. an opto compressor's output meter) will sit lower than this
Add-On's needle on anything but a sine.

## The engine's two numbers

    meter.level   "Current level per stream"   -> drives the VU needle
    meter.peak    "Held peak per stream"       -> drives the LED ladder and the readout

Neither is an RMS/average value. Measured with `tools/probe-levels.mjs` on a 1 kHz sine at
-18 dBFS RMS (sample peak -15.0 dBFS), master chain in place:

    level   -13.90 dBFS      (1.1 dB above the sine's peak)
    peak    held, not moving during a steady tone

An RMS meter would have read about -16.9 dBFS. It read -13.90, so `level` is peak-like, and the
master chain was adding about +1.1 dB.

## The consequence

VU ballistics are the standard's: 99% of a step in 300 ms, a time constant of 300/ln(100) = 65 ms.
Applied to a peak-like input, the needle reads high by roughly the crest factor:

- a sine reads +3.01 dB high (its crest factor), by construction;
- a percussive signal reads more (after the 300 ms smoothing, a kick loop read +3 to +6 dB);
- plus master-bus gain the track meter does not see (the +1.1 dB measured above).

0 VU is still exactly -18 dBFS of the value the needle is fed — the calibration is right; the input
is a peak.

## Why it is not fixed in the live path

The engine publishes only `level`, `peak` and `clip` per stream — no RMS — and no audio reaches the
page, so an average-responding reading cannot be derived live. The options are:

1. Describe it as VU-style (peak-fed, standard ballistics) in the UI and README.
2. Add a *measured* average level from the same offline render the true-peak scan already makes
   (rectified average, 300 ms window, 0 VU = -18 dBFS RMS) — a held reading, the "measure, don't
   meter" approach used for TP.
3. Ask UA for an RMS field on the meter; the SDK types at time of writing expose none.

Changing the integration time is not a fix: a longer window lowers transient readings but lags
steady ones and stops being a VU movement.
