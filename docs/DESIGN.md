# Yazata's Meter — design and decisions

LUNA Add-On: master-bus VU + peak metering. Built with the LUNA Builder SDK 3.1.3
(web page + `manifest.json`, loaded into LUNA's WebKit view; engine over localhost WebSocket).

## Approved decisions (from the design review)

1. Target **LUNA 3.1.3** (build 4723, installed). Add-Ons need 3.1.2+; 3.1.0 is out.
2. **Option C** for true peak: live PEAK ladder from the engine meter, plus a real dBTP
   measurement on demand from a main-bus render. PK and TP are labelled differently and never
   conflated.
3. DSP core in **Rust → wasm32** if the WASM spike passes inside LUNA's web view; strict
   TypeScript core as the documented fallback.
4. Host: floating **window**, with **browser** docking if the manifest's `targets` behaves.
5. Rust toolchain install and LUNA launches approved.

## Platform contract (what the Add-On can and cannot do)

- Add-On = web page, no native/AU/VST3 path. Rust can only exist as WASM inside the page.
- **No audio ever reaches the page.** Meters only: per-stream `level` (current), `peak` (held),
  `clip` (0/1), all `0..1`. Master meter lives at
  `/sessions/<uid>/buses/<master>/outputs/main/meters/`.
- ~30 pushes/second while playing; nothing during silence; a meter subscribes only while it has
  a listener (plus a ~2 s lease after a raw read).
- The `0..1` meter value has **no documented dB mapping** — must be measured (Gate 0).
- True peak needs samples, so it needs a render:
  `session.bounceMain({ outputPath, range })` → 32-bit float WAV at engine rate →
  `luna.gui.serveMediaFile()` + `XMLHttpRequest` (`fetch()` fails in LUNA) →
  `AudioContext.decodeAudioData` → Float32Array → DSP core.

## Architecture

    addon/yazata-meter/          the Add-On (strict TypeScript, Vite build)
      src/logic.ts           testable logic, no DOM
      src/main.ts            DOM binding, subscription lifetime
      src/ui/                VU faces (SVG), LED ladder, 7-segment readout
      src/core/              WASM bridge + typed-TS fallback core
    core/                    Rust DSP crate (wasm32-unknown-unknown)
    tools/luna-builder-sdk/  vendored SDK + ua-builder CLI (3.1.3)
    docs/                    this file + Gate evidence

DSP core (Rust, `#![deny(unsafe_code)]`, f32, no allocation after init):

- `linear_to_dbfs(v, calibration_dbfs)` — the single place the measured mapping lives.
- VU ballistics: 300 ms integration ⇒ single-pole `tau = 300/ln(100) ≈ 65.1 ms`, per channel,
  interpolated between 30 Hz pushes. Output is VU-**style**, calibrated to LUNA's meter.
- `true_peak_scan(channels, rate)` — ITU-R BS.1770-4 Annex 2: attenuate 12.04 dB, oversample
  (4× at 44.1/48 kHz, less at higher rates), optional emphasis, absolute, max → dBTP.
  4× under-reads by at most 0.554 dB near Nyquist; stated in the UI notes.
- Hold/reset state: monotonic max until reset; reset clears hold and clip together.

## Gates

- **Gate 0** — calibrate the meter: prove the add-on loads in LUNA, dump the master meter node,
  play a known reference, log raw `0..1` values against known dBFS, fit the relation.
- **Gate 1** — WASM inside LUNA's web view (decides Rust vs typed-TS core).
- **Gate 2** — Rust core proven standalone: ballistics, taper, true-peak against synthetic
  intersample-overload signals and an independent cross-check of the same WAV (±0.1 dB).
- **Gate 3** — live VU on the master bus, verified in LUNA (DOM probe + screenshots + GPU check).
- **Gate 4** — true-peak scan, hold and click-to-reset.
- **Gate 5** — package, docs, icon, screenshot; optional UA Universe publish.

## Non-negotiables

- Never label an engine sample-peak value "true peak".
- Render rules: `transform` only, ≤1 redraw per frame, no timers, write `textContent` only when
  the string changed, release meter listeners on hide/rebuild/session switch.
- No `network` in the manifest: the page reaches nothing but LUNA.
- Calibration clamped to -10..-22 dBFS in **both** the UI and the core.
