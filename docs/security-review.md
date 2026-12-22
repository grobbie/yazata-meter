# Security review — Yazata's Meter

A security assessment of the Add-On's whole codebase, written after the feature work was complete.
Installed LUNA 3.1.3 (build 4723), macOS, arm64. Reviewed at commit `9868db1` plus the dependency
and fuzz-test changes recorded below.

Method: (1) a static sweep of the tree and of git history for secrets and key-like files, (2) an
adversarial reading of every trust boundary, (3) targeted checks on the three input shapes the
project actually consumes (engine values, a rendered WAV, SDK-provided paths), (4) a fuzz suite
against the hand-written parser, and (5) an independent review by two fresh-context agents given
only the code and the scan results — no shared context with the author.

## Threat model

What this is: a web page loaded by LUNA into its own WebKit view, plus a WebAssembly DSP core it
loads from its own directory. It has no network server, no credentials, no privileged helper, and
no runtime package dependencies.

What the page trusts, and what it does not:

| Input | Source | Trust |
|---|---|---|
| Master-bus meter percentages | LUNA engine, local service | Untrusted *shape* — treated as arbitrary floats, clamped at the core |
| The rendered WAV | Written by the engine to `/tmp`, read back | Untrusted bytes — parsed defensively, fuzzed |
| Session uid, name, package path | Engine | Untrusted strings — sanitised before any use in a path, never rendered as markup |
| Calibration | The user, and persisted | Untrusted *range* — clamped in both the UI and the core |
| Its own wasm and font | Its own install directory | Trusted (loaded from `'self'`) |

Realistic attacker: the machine's own user, or anything that can put bytes in the paths above. This
is a local-first Add-On, not a service with remote users, so the interesting failures are
*self-inflicted* (a bad render, a hostile session name, a corrupt file) rather than remote
exploitation. The review is still written adversarially: "what could this input do" rather than
"who would send it".

## Findings

Severity is about real impact in the deployment above, not about the abstract class of bug.

| # | Finding | Severity | Disposition |
|---|---|---|---|
| 1 | 3 advisories in dev tooling (vite ≤8.3.6: dev-server RCE when network-exposed, `server.fs.allow` bypass, `?vite-wasm-instance` file exposure; @vitest/mocker: mock-registration code injection) | Low (dev-only) | **Fixed** — bumped to vite 8.4.5 / vitest 5.1.2; `npm audit` now reports 0 |
| 2 | The scan render accumulates in `/tmp` and the SDK has no file-deletion API, so it cannot be removed by the page | Informational | **Accepted** — one file per session, overwritten on each scan; `/tmp` is cleaned by the OS. Deliberately *not* in the session package, which is in iCloud Drive and would sync |
| 3 | Error messages for a failed read name the URL that failed | Informational | **Accepted, deliberate** — the URL is shown to the user who owns the machine, and it is the difference between "it failed" and a diagnosable report. It contains no credential |
| 4 | `innerHTML` is used to build the meter faces and the LED ladder | Not a finding, verified | **Cleared** — every interpolation is a numeric value from the core or a literal from the source; no string that originates outside the page reaches it. Confirmed independently (§ Verdicts) |
| 5 | The page runs under a CSP that permits `'unsafe-inline'` and `'unsafe-eval'` | Informational | **Accepted** — set by LUNA for Add-On pages, not by this project. The page itself uses neither: no `eval`, no `new Function`, no inline event handlers. `'wasm-unsafe-eval'` is what makes the wasm core possible at all |
| 6 | `cargo clippy` is not installed, so that lint tier did not run | Process gap | **Accepted, noted** — `cargo build --release` reports 0 warnings across the workspace, and the review covered the same concerns by reading the source. Installing clippy is a toolchain change pending the owner's agreement |

Nothing was found at Medium or above. The two classes that would matter most here — a
memory-safety failure at the wasm boundary, and a page that can be driven to hang or corrupt its
own state by a hostile render — were attacked directly and held.

## Controls verified present (not merely claimed)

Each of these was checked in the source, and where possible exercised:

- **The Rust core has no dependencies at all** — no `[dependencies]` section, nothing vendored,
  not even `wasm-bindgen`. There is no Rust supply chain to compromise. This is unusual and
  deliberate: the ABI is hand-written for exactly that reason.
- **The page ships no runtime packages.** `npm ls --omit=dev` is empty and `npm audit --omit=dev`
  reported 0 even before the bump. The shipped bundle is `dist/main.js` plus LUNA's own
  `vendor/luna.global.js` and a local font; nothing is fetched from a remote origin at runtime.
- **`panic = "abort"` on the release profile**, so a panic cannot unwind across the FFI boundary —
  which would be undefined behaviour rather than a crash.
- **The FFI is the only `unsafe` in the crate** (`#![allow(unsafe_code)]` is scoped to `ffi.rs`),
  and it validates before it dereferences: null handles on every entry point, `saturating_mul` for
  `frames × channels`, `usable = min(wanted, bytes / 4)` before any `slice::from_raw_parts`, an
  allocation ceiling (`MAX_TRANSFER_BYTES`, 64 MiB), and null-safe free.
- **Channels are clamped in both meters** (`1..=MAX_CHANNELS`, 8) and out-of-range channel indices
  in `step` are ignored rather than indexed, so no caller value can index an array.
- **The WAV reader validates before it allocates**: RIFF size field checked against the bytes that
  actually arrived, format tag *including* the `WAVE_FORMAT_EXTENSIBLE` sub-format GUID, sample-rate
  and channel bounds, and the data chunk clamped to the bytes present. Frame count is bounded by
  `LIMITS.maxFrames`.
- **Paths**: the only page-chosen path component is the session uid, sanitised to
  `[a-zA-Z0-9]` and truncated before use, and the fallback filename is a constant. No path from
  outside the page can introduce a separator or a `..`.
- **No credentials exist.** A sweep of every tracked file (vendored SDK excluded, since it is
  third-party source) found no keys, tokens or passwords; a sweep of the entire git history found
  no key-shaped file ever added and no token-shaped string ever committed. The only matches were
  the SDK's own `luna.secrets` API bindings and UUID-shaped constants in its codec.
- **The wasm artifact is verified after every build** (`tools/check-wasm.mjs`): exports, ABI
  version, no imports, and measured agreement with reference values.

## Fuzzing the parser

`addon/yazata-meter/tests/wav-fuzz.test.ts` throws damaged input at the hand-written WAV reader,
because that is where a read past the end of a buffer would live if one existed:

- every truncation of a valid render (all ~556 byte lengths),
- every single-byte corruption at four values (~2,200 inputs),
- 2,000 randomly damaged variants,
- 500 random garbage buffers, half of them wearing a valid `RIFF`/`WAVE` signature,
- a 2 GB size claim inside a 556-byte file.

Each input must satisfy one contract: **refuse with a real `Error`, or return a coherent result**
(frame count consistent with the samples, channel count and sample rate in range, every sample
finite). All ~3,100 inputs pass, in about one second, with no hang.

## Verdicts from the independent review

Two fresh-context subagents — one on the Rust core and the wasm ABI, one on the page's TypeScript,
HTML and tooling — were given the code paths, the controls above as *claims to verify*, and the
instruction to attack rather than confirm. Both returned a strict JSON verdict.

- **Rust core and wasm ABI: failed** (one failure per its rules). The core itself was reported sound
  against all five focus areas; every defect it found was on the JS side of the boundary.
- **Page, HTML and tooling: passed**, with no logic errors, and three caveats that were really
  hardening opportunities rather than exploits.

### What was found, and what was done

| Finding (as reported) | Verified? | Disposition |
|---|---|---|
| The VU bank's handle had no disposal guard while the true-peak handle did, so a second `dispose()` would free the same box twice — heap corruption in the wasm instance | Confirmed in the source | **Fixed** — `createVuBank` now sets `freed` and every method checks it; a regression test disposes twice and then proves the instance still works |
| `step`/`dbfs`/`reset` on the VU bank and `dbtp`/`samplePeakDbfs`/`oversampled` on the true-peak meter did not check `disposed`, so calls after disposal read a freed box | Confirmed | **Fixed** — all accessors answer from the guard; tested |
| The FFI bounds the slice with `min(frames × channels, bytes / 4)` but never validates the caller's `bytes` against the real allocation | True, and inherent | **Accepted** — a raw-pointer C ABI cannot learn an allocation's size portably. Mitigations: wasm's linear memory is bounds-checked, so a lie traps the instance rather than corrupting anything outside it; the only caller derives `bytes` from the sample count; and the staging count is now clamped |
| The JS closure used the raw `channels` while the core clamps to 1..=8, so a wider count would misalign frames and report a wrong measurement | Confirmed (latent — the only callers cap at 8) | **Fixed** — both sides clamp identically, and the shim rejects a non-finite or negative frame count |
| Extreme finite magnitudes make the reading fold to the silence floor, i.e. an overload reads as -120 dBFS | **Confirmed, and reproduced** — but the mechanism was *not* the one reported. The stored level for a sample at `f32::MAX` is finite (8.52e37); the overflow happens in the dB conversion, which multiplies by `ATTENUATION_INVERSE` on the way out, so 8.52e37 × 4 becomes +inf and folds to -120. The finding was right; the cause was one step further out | **Fixed** at the conversion, with a clamp to the largest level whose conversion stays finite. Verified in the **shipped artifact**, not only the source: `tools`-style probe feeding `f32::MAX` now reads **770.637 dBTP**, equal to the sample peak, where it read -120 before |
| Resource exhaustion: the scan downloads, decodes and measures a whole render synchronously on the panel's thread, with no bound | Confirmed (engine-controlled rather than attacker-reachable) | **Fixed by streaming** — see below. The first fix was a ten-minute cap, which the owner rejected as unacceptable, rightly: it refused to measure any session longer than ten minutes. The scan now reads a header probe, then the audio in ranged blocks fed to the core, which is built for it — one block in memory regardless of the render's length, and control handed back to the view every ~12 ms so LUNA keeps painting while a long render is measured. The cap is gone; a thirty-minute render is covered by a test |
| The channel limit was checked *after* decoding, so a 9–32 channel render was allocated before being rejected | Confirmed | **Fixed** — the reader takes the limit and refuses from the header, so nothing is allocated for a render it will not measure |
| The page relies on `'unsafe-inline'` for its CSS | Confirmed | **Fixed** — the 7.7 kB inline `<style>` moved to a same-origin `styles.css`. The page now uses no inline scripts, no inline event handlers and no `eval`, so it needs neither `'unsafe-inline'` nor `'unsafe-eval'`; only `'wasm-unsafe-eval'` remains, and even that degrades to the TypeScript core if it were ever denied |

Both reviewers also confirmed as sound, unprompted: the staging arithmetic (`samples ≤ capacity`,
`staged = floor(samples / channels)`), the inner frame loop's break-before-overflow, the allocation
ceiling with layout checks on alloc and free, non-finite audio being replaced before it reaches the
filter, the WAV reader's bounds-before-allocation ordering, the uid sanitisation, the DOM writers,
the error paths, and the absence of credentials.

### The fixes, re-checked

A third fresh-context reviewer verified the five fixes specifically — judging the code on its own
rather than against this document's account of it — and returned **passed**, with no security
concerns and no logic errors. It reproduced the artifact-level overload result itself (770.637 dBTP
and 770.637 dBFS, never below the sample peak), confirmed the clamp cannot overflow and cannot move
a normal reading (`f32::MAX / 4` and `× 4` are exact power-of-two steps, and a real peak sits about
38 orders of magnitude below the clamp), checked that no call site relies on post-disposal use,
and confirmed the stylesheet link, the absence of inline scripts and handlers, and that the
reader's limits are enforced before allocation.

Its three suggestions and what became of them:

- *The `channels > 8` check in the scan became unreachable once the reader enforced the limit.*
  **Acted on** — the number is now one named constant (`MAX_RENDER_CHANNELS`), and the unreachable
  check is gone rather than left looking like a guard that can never fire.
- *An explicit byte limit would express the intent more directly than a time limit.* **Considered,
  not needed** — memory is bounded linearly by the bytes actually downloaded (a float32 render
  allocates roughly one byte per byte of file, a 16-bit render about two), so a lying header cannot
  amplify an allocation; the time limit bounds the *work*, which was the freeze risk. Recorded here
  rather than changed.
- *Assert the overload clamp against the artifact, since a stale `.wasm` would pass every
  source-level test and still meter wrongly inside LUNA.* **Acted on** — `tools/check-wasm.mjs` now
  pushes `f32::MAX` through the shipped artifact and asserts the reading. That is the only check that
  catches a stale build, and it is exactly how this defect was found.

## Process gaps

- **`cargo clippy` is not installed**, so that lint tier did not run. `cargo build --release`
  reports zero warnings, and both reviews covered the same ground by reading the source, but the
  lint is worth having. Installing it is a toolchain change, so it waits on the owner.
- The reviewers ran against the working tree, not a frozen commit; the fixes above were applied
  after their verdicts, and every one of them is covered by a test that fails without it.
- **The tests were green while the bundle did not compile, and that is worth remembering.** One of
  these fixes called `yzm_max_channels()` through the shim without declaring it on the shim's
  `WasmExports` interface. Vitest does not typecheck, so all 77 tests passed against the real
  artifact while `tsc` refused the build. Running the build — not only the tests — is what caught
  it. The artifact itself was fine throughout; the shim's type for it was not.

## Residual risk

- The read step of the scan — an XMLHttpRequest against a `ua-content://` URL — cannot be executed
  outside LUNA, so it is verified by construction and by the serve step succeeding on real
  hardware, not by an end-to-end test in this repo. Everything around it is tested against the real
  wasm artifact with a fake engine, including the ranged reads (`bytes=` ranges, which the engine's
  handler answers with `206`, or with `200` and the whole file, which the reader slices) and the
  header probe's doubling when a `fmt ` chunk sits behind a long `LIST`.
- The VU meter scale was measured on LUNA 3.1.3. If a future LUNA changes the master meter's
  published percentages, the calibration drifts silently; `tools/gate0-table.mjs` exists to
  re-measure it after an update.
- `/tmp/yzm-truepeak-scan-*.wav` files persist until the OS cleans `/tmp`. They are renders of the
  user's own session on the user's own machine, and no code path makes them readable by anything
  else.
- `tools/*.mjs` are development scripts that run with the user's privileges and write fixtures
  inside the repository. They are not shipped to LUNA and are not part of the Add-On's attack
  surface, but they are not sandboxed either.
