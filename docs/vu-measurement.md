# What the VU reads, measured

The needle is a VU *movement* driven by a peak-like level, not an average-responding VU. This records
the measurement behind that, because it is the thing a careful user notices: a reference VU (or any
average-responding VU plug-in, e.g. an opto compressor's output meter) will sit lower than this
Add-On's needle on anything but a sine.

## The engine's two numbers

    meter.level   "Current level per stream"   -> drives the VU needle
    meter.peak    "Held peak per stream"       -> drives the LED ladder and the readout

Neither is an RMS/average value.

## The square-wave test (which settled it)

Two reference files at -18.00 dBFS RMS, each solo'd, master chain in place, measured with
`tools/probe-levels.mjs`:

    file                file peak   file RMS   meter.level   meter.peak
    1 kHz sine          -14.99      -18.00     -13.90        -13.89
    1 kHz square        -18.00      -18.00     -10.55        -10.39

- `level` and `peak` agree on steady signals, so `level` is peak-like, not RMS. `peak` is documented
  as the held sample peak, and it reads -13.89 for a sine whose file peaks at -14.99, so the chain's
  level gain is +1.1 dB. An RMS `level` would then have read -18.0 + 1.1 = -16.9, not -13.90.
- The square reads 7.6 dB above its own sample peak on *both* meters. That is the master chain, not
  the meter: a square is a train of sharp edges and the band-limited, saturating console/tape chain
  rings on them. The peak meter is reporting a real peak; the chain created it.
- Therefore the needle is a VU movement fed by a peak detector: +3.01 dB on a sine by construction
  (crest factor), more on a kick, plus any master-bus gain a track meter does not see.

Note: bypassing the master chain did not change the sine reading (-13.90 before and after), so the
bypass likely did not engage; the deduction does not depend on it.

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
