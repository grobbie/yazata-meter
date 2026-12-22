# Working on Yazata's Meter

A LUNA Add-On that meters the master bus: a pair of VU movements and an LED peak ladder, with an
on-demand true-peak scan. This file is for anyone — person or agent — changing this repository.

The *platform* guide is a Hermes skill, `luna-addon-development` (loaded for any LUNA Add-On work).
It holds the SDK contract, the verify-before-designing rule and the panel-drawing traps. This file is
about **this** codebase: what is where, how to check a change, and the things that have already bitten
us here.

---

## What is here

| Path | What it is |
|---|---|
| `core/` | The DSP in Rust: VU ballistics, the measured meter scale, an ITU-R BS.1770-4 true-peak estimator. Compiled to `wasm32-unknown-unknown`. **No dependencies at all** — not even `wasm-bindgen`. The ABI is hand-written in `core/src/ffi.rs`, the only `unsafe` in the crate, so the artifact has no supply chain and no import surface. |
| `addon/yazata-meter/` | The page. Strict TypeScript, bundled by Vite. `index.html`, `styles.css`, `manifest.json`, `vendor/luna.global.js` (the SDK's own global, vendored), and the built `yazata_meter_core.wasm` beside it. |
| `docs/` | `DESIGN.md`, the gate records (`gate0-meter-scale.md`, `gate2-truepeak.md`, `gate3-live.md`), `DRAWING.md`, `security-review.md`. |
| `tools/` | The measurement harnesses: `gate0-*.mjs` (scale), `gate3-*.mjs` (live), `check-wasm.mjs`, `measure-render.mjs`, `probe-fixture.js`, `luna-connect.mjs`, `preflight-marketplace.mjs` (the marketplace's own rules, run locally), `pack-release.sh` (the release build). `tools/luna-builder-sdk/` is a local SDK clone and is **gitignored** — the tools accept either it or the installed dependency. |

Environment this was built and measured on: LUNA 3.1.3 (build 4723), macOS 27 arm64, engine on
`localhost:4718`, Node 26, `ua-builder` 3.1.3, Rust stable with `wasm32-unknown-unknown`.

The Add-On is **installed by symlink**:

    /Library/Application Support/Universal Audio/LUNA/Add Ons/Yazata's Meter -> addon/yazata-meter

so a rebuild is live, but LUNA lists an Add-On at launch: **reopen the Add-On window** to see a
change. The Add-On id is `com.grobbie.yazatameter`; its VU calibration lives in that id's storage
context, so changing the id resets the calibration.

---

## Commands

```sh
cd addon/yazata-meter
npm install            # the SDK comes from its public repository (it is not on npm), pinned to a tag
npm run build:core     # Rust -> wasm, then copy the artifact beside the page. AFTER ANY core change.
npm run build          # tsc && vite build. The typecheck is the gate vitest does not provide.
npm test               # vitest: the page, the reader, the scan, the fake engine.

cd ../../core
cargo test                                     # 46 tests
cargo clippy --all-targets -- -D warnings      # must be silent

cd ../..
node tools/check-wasm.mjs                      # asserts the ARTIFACT: exports, ABI, no imports,
                                               # reference values, and the overload clamp
node tools/measure-render.mjs [file]           # measures a scan render offline; defaults to the
                                               # newest /tmp/yzm-truepeak-scan-*.wav
node tools/preflight-marketplace.mjs           # the marketplace's own rules over the packed
                                               # artifact and this repository, before submitting
tools/pack-release.sh                          # the release build; needs no browser, so CI runs it
npx ua-builder serve                           # http://localhost:8790/
npx ua-builder probe "http://localhost:8790/" --mock tools/probe-fixture.js \
    --screenshot shot.png --expr "(() => ({...}))()"       # DOM evidence, mock engine
npx ua-builder probe "http://localhost:8790/?port=4718"    # DOM evidence, the real engine
npx ua-builder install                         # relink into LUNA (needed after a rename)
```

`probe --expr` is the evidence channel: it prints a JS expression's value as JSON. Prefer an
expression that *measures* the thing (a `getBBox()`, a `dataset` value, an overlap predicate) over one
that reports a flag.

---

## How to check a change (in this order)

1. `cargo test` **and** `cargo clippy --all-targets -- -D warnings`.
2. `npm run build:core` then `node tools/check-wasm.mjs` — the artifact, not the source.
3. `npm test` in `addon/yazata-meter/`.
4. `npm run build` — typechecks. **Vitest does not typecheck**: it has passed 77 tests while the
   bundle failed to compile.
5. `ua-builder probe` against the mock fixture, then against `?port=4718` for the real engine.
6. Anything touching the scan's *read* step needs a click on `SCAN TRUE PK` in LUNA itself. That one
   step loads a `ua-content://` URL, which only LUNA's own web view can do — see below.

---

## Platform facts that shape the code

Learned by measurement, not from the docs — each one changed a design.

- **No audio reaches the page.** Nothing can be analysed as it plays. Live level/peak is all the
  engine offers, and it offers it as a **percent of a bar, ~30 Hz while playing, nothing at all
  during silence** (so a meter movement must be time-driven, not push-driven).
- **The meter scale is measured, and it is not linear.** `percent = (33 + dBFS) / 33` from 0 down to
  -20 dBFS, then a piecewise taper to -60. Exact table and method: `docs/gate0-meter-scale.md`.
  Re-measure after a LUNA update with `tools/gate0-table.mjs`.
- **A render is 32-bit float `WAVE_FORMAT_EXTENSIBLE`** (format tag `0xFFFE`, real format in the
  sub-format GUID at `fmt+24`), with `JUNK`, `fact` and `LIST` chunks around the audio. Measured
  from a real render — see `tools/measure-render.mjs`. A reader that trusts the format tag rejects
  every render the engine produces.
- **There is no file-deletion API.** A scratch render therefore goes to `/tmp` (keyed by session,
  overwritten by the next scan), never into the session package — which lives in iCloud Drive here
  and would sync.
- **A render reporting itself finished is not evidence that a file exists.** `bounceMain`'s
  `render.done()` resolves even when nothing was written. Prove a render by asking the engine to
  **serve** it.
- **`fetch()` refuses `ua-content://`; `XMLHttpRequest` loads it** — and the handler answers a
  single `bytes=` range with `206` (+`Content-Range`), a range past the end with `416`, and
  anything else with `200` and the whole file. That is what makes the scan stream.
- **The CSP allows `'wasm-unsafe-eval'`** (so the Rust core runs) and localhost, but **no remote
  origin** — so every asset is bundled: the wasm, and the script font with its OFL licence in
  `assets/fonts/`. The page itself uses no inline styles, no inline handlers and no `eval`.

---

## Conventions in this codebase

- **Comments say why, with the measurement that established it.** Where a number is chosen, the
  reasoning or the measurement is in the comment ("measured from the rendered text, not assumed from
  the font's nominal size"), not just the effect.
- **The core is block-oriented on purpose.** `yzm_true_peak_add` takes a caller-owned buffer and
  keeps its filter history across calls, so a long render streams. Do not refactor it into a
  one-shot whole-buffer API.
- **The reader is split** into `parseWavHeader` (format, where the audio starts) and
  `decodeWavFrames` (a block into samples), with `decodeWav` as those two composed. One parser, and
  a stream can start before the audio arrives.
- **The scan never holds a whole render.** One 64 kB header probe, then 8192-frame ranged blocks,
  with control returned to the view on a ~12 ms budget.
- **Geometry is a contract, not a drawing.** `FACE_GEOMETRY` in `src/ui/face.ts` is exported and
  `tests/face-geometry.test.ts` asserts the whole sweep: everything inside the frame, everything
  outside the tick ring, the needle never crossing the signature. The rule that makes the signature
  placement safe is arithmetic: the needle reaches no higher than `pivot.y - needleLength`.
- **Every wasm handle: idempotent `dispose()`, and every accessor returns from a `freed` flag.**
  The shim clamps channel width and frame counts to exactly what the core clamps.
- **No other company's trademarked names** in the Add-On's text, docs or comments — describe the era
  or the style instead. The face carries the maker's signature ("Yazata", Sacramento, OFL 1.1).
- **Look at the panel.** `vision` on a probe screenshot has caught defects that both the tests and
  the geometry arithmetic passed: a label hidden behind the pivot, unlit LEDs reading as lit.

---

## Pitfalls that have already bitten us here

1. **Renaming the project broke 19 string literals.** `Yazata's` inside single-quoted TS/JS literals
   closes the string: the build and 13 tools `*.mjs` failed to parse. Use double quotes for any
   string carrying the name.
2. **An SVG has no intrinsic width.** As a flex item it took the replaced-element default (300 px)
   and ran underneath the readout and the buttons. The peak panel is a grid with an explicit column.
3. **The needle was longer than the frame.** At the sweep's extremes (±45°) a 160-unit needle on that
   pivot crosses the metal; so do the red band and the outer ticks. The bound is arithmetic — nothing
   may reach past `105 × cos 45°`. Screenshots do not catch a few units of overhang.
4. **Vitest does not typecheck.** 77 tests passed while `tsc` refused the bundle (an export used but
   not declared on the shim's interface). Run `npm run build`.
5. **A stale `.wasm` passes every source test.** After any core change, rebuild and assert the
   artifact — `check-wasm.mjs` now includes the artifact-level overload check for exactly this reason.
6. **A header probe can land mid-chunk.** That must read as "incomplete, read more", not "malformed
   file" — otherwise a long render fails instead of reading on.
7. **A truncated render is refused, not clamped.** Clamping decoded the part that arrived and
   reported a true peak from an unfinished render: a number lower than the truth with nothing saying
   so. A partial render is a failed measurement.
8. **An extreme level folded to silence.** `-120 dBTP` for an overload, because the dB conversion
   multiplies by `ATTENUATION_INVERSE` on the way out and overflowed to infinity for levels above
   `f32::MAX / 4`. The clamp is in `attenuated_to_dbtp`; do not remove it.
9. **The engine's `realTime` flag was an implicit default.** Both modes must produce the *same*
   measurement — asserted as an equality of every reported field, not as "both paths ran".
10. **Never symlink the project into LUNA's Add Ons folder.** LUNA loads every manifest it finds
    there, and the project's `node_modules` contains the SDK's own examples project, whose manifest
    declares UA's developer Add Ons under `com.uaudio.builder.*` — several hundred
    "duplicate Add On id" warnings per launch, and a `com.uaudio.builder.import` that may not be the
    real one. Use `tools/install-dev.sh`: it packs first, so LUNA sees only what ships. The symlink
    had been there for the whole project — it only became a problem once `npm install` put the SDK
    into `node_modules`.

---

## Releasing

Tagging *is* the release: push a `v*` tag and CI tests the core and the page, builds both, packs the
`.lunaaddon`, checks the manifest inside it, and publishes a GitHub release with the artifact
attached. The release — not the tag, and not a build someone does by hand — is what the marketplace
downloads. The notes come from `docs/release-notes-<version>.md`, so the text a UA maintainer reads is
reviewed in the repository. **[`docs/publishing.md`](docs/publishing.md) has the whole process**, the
submission steps, and the marketplace's own requirements.

Two things it enforces that are easy to get wrong: the release must not be a draft or a pre-release,
and **never replace files inside a release that has already been checked** — publish a new release
instead.

## Do not

- Relabel a sample peak as a true peak. The two are labelled `PK` and `TP` deliberately, and the
  limitation is stated in the Add-On's own copy.
- Use `decodeAudioData` on a render: it resamples to the audio context's rate, and resampling changes
  peaks — the number would be a different number.
- Write a scan render into the session package, or expect to delete one.
- Add a runtime dependency to the page, or fetch anything remote. The artifact is self-contained by
  design.
- Raise the ABI without bumping `yzm_abi_version` **and** the shim's `EXPECTED_ABI`.
- Weaken the boundary guards: the clamp in `attenuated_to_dbtp`, the disposal flags, `panic = "abort"`,
  or the reader's bounds-before-allocation ordering.

---

## State of the world

Verified end to end: the VU scale (measured on LUNA 3.1.3), the true-peak estimator against analytic
references and ffmpeg, the panel in LUNA (needle, LEDs, readout, holds, calibration persistence), the
render and serve steps against the real engine, and both bounce modes measuring identically.

Not yet verified, and worth doing first: **a full scan inside LUNA** — the read of the served
`ua-content://` URL. Everything around it is tested against the real artifact with a fake engine, and
a live run reaches the read step; that step needs a click in LUNA. A scan render's number can then be
checked independently with `node tools/measure-render.mjs`.

Also outstanding: `docs/security-review.md` records two accepted items (a raw-pointer ABI cannot
validate a caller's byte count; `/tmp` scratch files are reaped by the OS, not deleted by the page).
