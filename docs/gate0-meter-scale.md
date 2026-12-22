# Gate 0 evidence — the master bus meter's scale

Status: **passed**. The 0..1 the engine publishes for a meter is now a measured, exact quantity
rather than an assumption, and the true-peak calibration that depended on it can be trusted.

Measured on **LUNA 3.1.3 (build 4723)**, macOS 27.0.1, arm64, engine on port 4718.

Reproduce (LUNA running with a scratch session open):

    node tools/gate0-probe.mjs         # what the meter nodes are, read-only
    node tools/gate0-dynamics.mjs      # steady-state behaviour + the meter's own ballistics
    node tools/gate0-table.mjs         # the 1 dB table and the validation points
    node tools/gate0-masterclean.mjs   # master scale == track scale, with extensions stripped

## What the engine publishes

Every meter is a node with `level`, `peak` and `clip` arrays (one entry per stream), plus
`num_streams`, `enabled`, `description`, `name` and an undocumented **`units`** property.

`units` reads `"percent"` on the main bus meters and `"level"` on the console input meter. The
typed SDK surface (`Luna.Meter`) exposes only level/peak/clip and says the values are `0..1`; it
does not mention `units`, and the value is not a linear amplitude — it is LUNA's meter bar.

The master bus (`bus_type: master`, "Main Output") has **three** meters under
`outputs/main/meters/`: `level`, `tape` and `sidechain`. The typed surface reaches only the first.
The `tape` one is the tape machine's own output meter — it reads exactly `0.0` when the tape slot
is bypassed — so `outputs/main/meters/level` is the node the Add-On subscribes to. The bus also
carries its own `meters/level`, a `ConsoleInput` meter for the Apollo console input.

## The scale (the point of Gate 0)

Measured on a path whose level at the meter is exactly known: one audio track, fader at unity, no
summing, tape bypassed, tones played ascending with silence between them (a meter decays slowly,
so measuring quiet tones straight after loud ones reads high).

The relation is **exact** from 0 down to -20 dBFS:

    percent = (33 + dBFS) / 33            i.e.   dBFS = percent * 33 - 33

Below that the ruler tapers. Read off 60 measured points, the scale is piecewise linear in dB with
breakpoints on whole elevenths of the bar:

| dBFS | percent of the bar | exact | segment slope |
|---|---|---|---|
| 0 | 1.000000 | 33/33 | — |
| -21 | 0.363636 | 12/33 | 1/33 of the bar per dB (7 elevenths × 3 dB) |
| -27 | 0.272727 | 9/33 | 1/66 per dB (1 eleventh × 6 dB) |
| -36 | 0.181818 | 6/33 | 1/99 per dB (1 eleventh × 9 dB) |
| -46 | 0.090909 | 3/33 | 1/110 per dB (1 eleventh × 10 dB) |
| -60 | 0.000000 | 0/33 | 1/154 per dB (1 eleventh × 14 dB) |

The four lower segments each cover exactly one eleventh of the display; the top segment covers the
remaining seven at 3 dB per eleventh. Total span: exactly -60..0 dBFS. dB per eleventh, top to
bottom: 3, 3, 3, 3, 3, 3, 3, 6, 9, 10, 14.

This lives in `core/src/meter_scale.rs` as six breakpoints, and the 60 measured points are a test
that the model reproduces every one of them to within 0.001 percent.

## Evidence

* **60/60 measured points** reproduced by the model (`the_ruler_reproduces_every_measured_point`).
* **Validation on unseen levels**: ten further levels at half-dB offsets, absent from the table.
  Nine of the ten were recovered to **0.000 dB**; the tenth (a -57.5 dBFS tone played straight
  after a -1 dBFS one, a 56 dB drop the meter's fall time had not covered in 1.5 s) read a decay
  artefact. That outlier is a property of my capture method, not of the scale: the same region
  measured ascending reads cleanly.
* **One scale for every meter**: with every master extension disabled, the master meter read
  0.454545, 0.818182 and 0.984848 for -18, -6 and -0.5 dBFS tones — identical to the track's
  meter and to the formula, to six decimals. In silence both read exactly `0.0`.
* The bottom of the bar is true zero: no floor, no noise between tones.

## The confound that had to be removed first

A default LUNA session puts extensions on the master bus. On this machine the engine reported:

    master effects/tape         Tape-machine extension Master Tape Recorder   enabled
    master effects/bus_input    Summing extension                          enabled
    master effects/console      Bus compressor              enabled

They change the level *before* the master meter, which is correct behaviour for a meter and
useless for measuring its scale. The the bus compressor's makeup gain is why a **-60 dBFS tone read -16.5
dBFS** at the master while the track meter read silence — a compression artefact that would
otherwise have been indistinguishable from a scale error.

This matters for the Add-On beyond calibration: the master meter is post-compression, so the VU
will follow the compressed signal — which is what the user hears, and therefore what a
master-bus meter should show.

Two more engine properties were found on the bus node and are worth knowing:
`post_console_metering` and `post_tape_metering` (which side of each extension the meters sit on),
and `skip_plugin_processing` (a whole-channel bypass).

## Pre-fader, not post

With a tone playing, moving the master gain to -20 dB did **not** move the meter (0.66564 ->
0.66513). The cause is the documented preference `monitor_post_fader_metering`, which is off by
default. The Add-On must therefore not assume it is metering the post-fader signal, and must not
try to compensate for the fader — it meters what LUNA's own master meter shows.

## Update rate

The SDK documents about 30 pushes per second while playing. My polling was 25 Hz, so it could not
measure the push rate independently; nothing in the design depends on the exact figure because the
VU ballistics interpolate between pushes regardless.

## What may now be claimed

* The master bus meter's scale is known exactly, measured, and reproduced by a five-segment model
  with an exact formula in its upper 21 dB.
* The -18 dBFS VU reference can be implemented as a real dBFS value rather than a guess.
* The engine publishes no dB, no RMS and no LUF; everything dB-shaped in this Add-On derives from
  this scale, and it must be re-measured if a LUNA update changes the meter (the procedure is
  scripted in `tools/gate0-table.mjs`).
