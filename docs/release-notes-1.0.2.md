# Yazata's Meter 1.0.2

The LUNA Add-On and the VST3/CLAP plug-in are functionally unchanged from 1.0.1. This release
exists to give the LUNA Add-On a clean, immutable tag: 1.0.1's tag was re-pointed and its
`.lunaaddon` asset re-uploaded after the marketplace had already read them, so the marketplace's
checksum no longer matched and the Add-On refused to install.

## The LUNA Add-On (unchanged)

Master-bus metering for LUNA: two vintage-style VU movements driven by LUNA's master meter, an
LED peak ladder and orange 7-segment readout that holds its maximum and resets on click, and a
true-peak scan (ITU-R BS.1770-4) measured on demand from an offline render of the main bus.
See `docs/release-notes-1.0.0.md` for the original notes.

## The VST3 / CLAP plug-in (unchanged from 1.0.1)

- **True average-responding VU** — full-wave rectified, 300 ms ballistics, calibrated to a
  reference you choose (−10 to −22 dBFS, default −18), measured from the signal itself.
- **Stereo peak LED ladder** — L and R columns, 18 LEDs at 3 dB steps from −48 to +3 dBFS,
  scale labels 0, −3, −6, −12, −18, −24, −36, −48.
- **Readout** — 7-segment display switching between VU / PK (held sample peak) / RMS / TP
  (true peak, 4× oversampled), reset for the holds.
- **The face** — aluminium frame and cream dial with gradients, scale arc, two-tier numerals
  with the red band from 0 VU up, red needle tips with a drop shadow, an internal lamp glow, the
  **Yazata** signature in Sacramento, and a clickable yazata.be link.
- Editor repaints are driven from the audio thread, so the picture keeps up in hosts that
  throttle the editor's own repaint requests.
- Packages: macOS universal `.pkg` (signed with a Developer ID and notarised by Apple) and
  `-macOS.zip`, Linux x86_64/aarch64, Windows x64/arm64.

## Install

- LUNA Add-On: open `yazata-meter.lunaaddon` (LUNA installs Add-Ons on double-click), then open
  **Yazata's Meter** from **Add Ons**.
- macOS plug-in: open `Yazata-Meter-1.0.2.pkg`, or copy the bundles from the zip into
  `~/Library/Audio/Plug-Ins/`.

## Requirements

LUNA 3.1.2 or later for the Add-On; macOS 12 or later for the pkg. Built and measured on LUNA
3.1.3, macOS, Apple silicon.

## Licence

Apache License 2.0 — see `LICENSE`.
