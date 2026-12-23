# Yazata's Meter 1.0.3

A VST3/CLAP fix; the LUNA Add-On is unchanged from 1.0.2.

## VST3 / CLAP

- **Mono tracks now move both needles.** On a mono track the host hands the plug-in a single
  channel, and the per-channel VU and RMS detector state was sized to the host's channel count.
  The right meter therefore had no state to read and sat at the bottom of the scale (the LED
  ladder already mirrored the live peak, which is why only the needle was affected). The VU and
  RMS detectors now always carry both channels, and a mono block is mirrored into the right
  channel; the true-peak meter keeps the host's channel count since it reads interleaved data.
  Stereo behaviour is unchanged.
- Everything else is as in 1.0.2: average-responding VU (300 ms ballistics, calibration −10 to
  −22 dBFS, default −18), stereo 18-LED peak ladder (−48 to +3 dBFS), 7-segment readout with
  VU / PK / RMS / TP, the Sacramento signature and clickable yazata.be link, audio-thread
  repaints.

## LUNA Add-On

Unchanged from 1.0.2 (the `.lunaaddon` here differs from 1.0.2's only in its version strings).

## Packages

macOS universal `Yazata-Meter-1.0.3.pkg` (Developer ID signed, notarised by Apple) and
`Yazata-Meter-1.0.3-macOS.zip`; Linux x86_64/aarch64 and Windows x64/arm64 archives from CI.
