# Yazata's Meter 1.0.4

VST3/CLAP changes; the LUNA Add-On is unchanged from 1.0.2/1.0.3 (version strings only).

## VU reference level is now dBFS of a sine (was 3.01 dB low)

A reader comparing against TBProAudio's mvMeter2, both at reference −18 dBFS, saw −3 VU where
mvMeter2 read 0 VU on a −18 dBFS test tone. Cause: we treated the reference as the RMS of a
sine; meters, AES17 and mvMeter2's own manual ("Readout values for 1 kHz sinus −18 dBFS Peak")
take the dBFS reference as the peak of a sine. Every VU reading was therefore 3.01 dB low. The
reference is now the RMS of a sine peaking at the calibration level.

- A −18 dBFS peak sine reads 0.00 VU (RMS −21.01 dBFS; mvMeter2's "RMS" mode reads the same).
- A square at that same RMS still reads +0.918 VU (the sine form factor is unchanged).
- The RMS, PK and TP readouts are unchanged in convention: RMS is dBFS RMS (0 dBFS = RMS 1.0),
  PK is sample peak dBFS, TP is true peak dBTP.

## New MAX readout

A held VU maximum alongside VU, PK, RMS and TP (the mode row is now VU / PK / RMS / TP / MAX).
It shows the highest VU deflection since the last Reset, labelled "VU max" on the display, and
is cleared by the same Reset button as the PK and TP holds. This is the number to compare with
another meter's held VU reading.

## Notes on agreement with other meters

Steady signals agree exactly with mvMeter2 at the same reference (sine, pink noise). On a kick
drum our MAX read 2.9 VU against mvMeter2's 3.2 VU — 0.3 dB — which is the expected spread
between two implementations of the 300 ms ANSI C16.5 movement (the standard's deflection point
is ±10%, and overshoot and filter shape vary). Ours is the standard's 2nd-order response
(ζ = 0.82, ωn = 13.7588 rad/s: 99% of a step at 300 ms, 1.11% overshoot) and is not tuned to
match another meter's approximation.

## Packages

macOS universal `Yazata-Meter-1.0.4.pkg` (Developer ID signed, notarised by Apple) and
`Yazata-Meter-1.0.4-macOS.zip`; Linux x86_64/aarch64 and Windows x64/arm64 archives from CI.
