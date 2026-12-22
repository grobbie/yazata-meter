# Yazata's Meter 1.0.0

First public release. Master-bus metering for LUNA: two vintage-style VU movements and an LED peak
display, with a true-peak scan for when you want the number rather than the needle.

## What it does

- **VU** — two stereo movements, calibrated to a reference you choose: −10 to −22 dBFS, default −18.
  The movement is ballistic and time-driven, so it falls back to rest in silence instead of freezing
  at its last reading.
- **PK** — an LED ladder and an orange 7-segment readout, live from LUNA's master meter. It holds its
  maximum; click the display to reset it.
- **TP** — true peak to ITU-R BS.1770-4, measured on demand from an offline render of the main bus,
  4× oversampled, with the sample peak shown beside it for comparison.

## About the true-peak number, honestly

No LUNA Add-On can analyse audio as it plays — the platform sends meters, not samples. So TP is a
**measurement, not a meter**: press `SCAN TRUE PK`, the main bus is rendered, the render is measured,
and the result is held. It is labelled `TP` precisely because it is not a live reading, and it is not
a relabelled sample peak.

The scan streams the render in blocks, so a long session is measured without holding the whole file
in memory, and the panel stays responsive while it works. With a timeline selection, that selection
is what gets rendered. The scan writes its scratch render to the system temporary folder and leaves
nothing in your session package.

## Install

Open `yazata-meter.lunaaddon` — LUNA installs Add-Ons by double-clicking the file — then open
**Yazata's Meter** from **Add Ons**.

## Requirements

LUNA 3.1.2 or later (the release that introduced the Add-On runtime). Built and measured on LUNA
3.1.3, macOS, Apple silicon. The code is portable; Windows is untested.

## Credits

- The signature on the meter face is set in **Sacramento** by Brian J. Bonislawsky DBA Astigmatic,
  SIL Open Font License 1.1; the licence ships with the Add-On.
- Built with the **LUNA Builder SDK** (Apache-2.0, with its Supplemental Terms).
- Not affiliated with or endorsed by Universal Audio. LUNA and UA are their marks.
