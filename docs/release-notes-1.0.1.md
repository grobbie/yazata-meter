# Yazata's Meter 1.0.1

The LUNA Add-On is unchanged in this release (its version is raised to 1.0.1 to match the tag).
What is new is **Yazata's Meter as a native VST3 / CLAP plug-in**.

## Why a plug-in

The LUNA Add-On can only read the host's master meter, which reports peak-like values — not the
audio itself. A VST3/CLAP plug-in receives the samples, so this release adds a meter that does
the maths properly.

## What's new

- **VST3 and CLAP**, universal for macOS (Apple Silicon and Intel), with packages built for
  Linux (x86_64, aarch64) and Windows (x64, arm64) attached to this release.
- **A true average-responding VU** — full-wave rectified, 300 ms ballistics, calibrated to a
  reference you choose (−10 to −22 dBFS, default −18). It is not peak-fed: RMS and average
  readings are measured from the signal.
- **Stereo peak LED ladder** — two columns (L and R), 18 LEDs at 3 dB steps from −48 to +3
  dBFS, scale labels 0, −3, −6, −12, −18, −24, −36, −48.
- **Readout** — a 7-segment display switchable between **VU / PK (held sample peak) / RMS /
  TP (true peak, 4× oversampled)**, with a reset for the holds.
- **The face** — an aluminium frame and cream dial with gradients, scale arc, two-tier numerals
  with the red band from 0 VU up, red needle tips with a drop shadow, an internal lamp glow, the
  **Yazata** signature in Sacramento, and a clickable yazata.be link.

## Install

- macOS: open `Yazata-Meter-1.0.1.pkg` (signed with a Developer ID and notarised by Apple).
  It installs the VST3 and CLAP bundles for all users, and shows the Apache 2.0 licence to
  accept. Or take `Yazata-Meter-1.0.1-macOS.zip` and copy the two bundles into
  `~/Library/Audio/Plug-Ins/`.
- Linux / Windows: unzip the platform package into your plug-in folder.

## Unchanged (the LUNA Add-On 1.0.0 → 1.0.1)

Two vintage-style VU movements driven by LUNA's master meter, the LED peak ladder and the
orange 7-segment readout, and the on-demand true-peak scan from an offline render of the main
bus. The Add-On's own notes are in `docs/release-notes-1.0.0.md`.

## Requirements

macOS 12 or later (the pkg is notarised); LUNA 3.1.2+ for the Add-On. Built and measured on
macOS, Apple silicon. The plug-in builds for Linux and Windows through the repository's
workflow; those builds have not been run on this machine.

## Licence

Apache License 2.0 — see `LICENSE`.
