# Yazata's Meter

A master-bus meter for [LUNA](https://www.uaudio.com/luna.html): a pair of vintage-style VU
movements and an LED peak display, with a true-peak scan for when you want the number rather than
the needle.

![Yazata's Meter](addon/yazata-meter/screenshot.png)

## What it does

- **VU** — two stereo movements, calibrated to a reference you choose: −10 to −22 dBFS, default
  −18. The movement is time-driven and ballistic, so it falls back to rest in silence rather than
  freezing at its last reading.
- **PK** — an LED ladder and an orange 7-segment readout, live from LUNA's master meter. It holds
  its maximum; click the display to reset it.
- **TP** — true peak to ITU-R BS.1770-4, measured on demand from an offline render of the main bus.
  4× oversampled, with the sample peak shown beside it.

The meter face carries the maker's signature, and the VU scale is printed from the same numbers the
movement uses, so face and needle cannot disagree.

## About TP, honestly

No LUNA Add-On can analyse audio as it plays — the platform sends meters, not samples. So TP is a
**measurement, not a meter**: press `SCAN TRUE PK`, LUNA renders the main bus, and the render is
measured and the result held. It is labelled `TP` precisely because it is not a live reading, and it
is not a relabelled sample peak.

The scan streams the render in blocks, so a long session is measured without holding the whole file
in memory, and the panel stays responsive while it works. If your session has a timeline selection,
that is what gets rendered.

## Install

Grab `yazata-meter.lunaaddon` from the [latest release](../../releases/latest) and open it — LUNA
installs Add-Ons by double-clicking the file. Then open it from **Add Ons** in LUNA.

Requires LUNA 3.1.2 or later (the release that introduced the Add-On runtime). Built and measured on
LUNA 3.1.3, macOS, Apple silicon; the code is portable but Windows is untested here.

For development: clone this repository and see [`AGENTS.md`](AGENTS.md), which has the commands, the
check order and the platform facts the code is built around.

## Credits and licence

Yazata's Meter is released under the **Apache License 2.0** — see [`LICENSE`](LICENSE).

- The DSP core is Rust — VU ballistics, the meter-scale mapping and an ITU-R BS.1770-4 true-peak
  estimator — compiled to WebAssembly, with no dependencies. The page is strict TypeScript.
- The signature on the face is set in **Sacramento** by Brian J. Bonislawsky DBA Astigmatic, under
  the SIL Open Font License 1.1; the licence ships beside the font in
  `addon/yazata-meter/assets/fonts/`.
- Built with the **LUNA Builder SDK**, fetched from its public repository as a dev dependency
  (Apache-2.0 with its Supplemental Terms). It is not published on npm, so the dependency is a git
  reference pinned to a release tag.

**Not affiliated with or endorsed by Universal Audio.** LUNA and UA are their marks; this is an
independent Add-On built with their published SDK.

---

By **Yazata** — <https://yazata.be>
