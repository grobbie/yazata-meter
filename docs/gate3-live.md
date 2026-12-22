# Gate 3 — the Add-On running against the real engine

Status: **passed.** The install works, the panel agrees with the engine it meters to 0.00 dB, the
true-peak scan runs inside LUNA and agrees with an independent measurement of the same render to
0.01 dB, and the cost is measured. The session under test is `Untitled`
(`0d54044c954e440f9f2000552ab100d5`), 44.1 kHz.

## The install

    npm run install-addon        # npm run build && ua-builder install

    Linked /Library/Application Support/Universal Audio/LUNA/Add Ons/Yazata's Meter
      -> /Users/robgibbon/hermes/yazata_meter/addon/yazata-meter
    LUNA will list: Yazata's Meter (com.grobbie.yazatameter) under Add Ons > Windows

A **symlink**, not a copy: the installed Add-On is the working tree, so a rebuild is picked up
without reinstalling. No administrator password was needed on this machine (the folder already
existed).

## The panel against the real engine — 0.00 dB

`tools/gate3-verify.mjs` plays a known tone through the real session while a probe renders the page
and reads it. One run:

    engine samples      16, median percent 0.4976 -> -16.58 dBFS
    panel needle        rotate(29.18deg) -> -16.58 dBFS at the -18 dBFS calibration
    panel readout       "-16.4"   (the hold, at or above the live level, as a hold must be)
    panel LEDs lit      [0,1,2,3,4]   = thresholds -30, -27, -24, -21, -18

**needle vs engine: 0.00 dB apart.** The chain page → engine → measured scale → needle is
confirmed end to end on real audio, not a fixture.

Note the level: a -18 dBFS tone reads **-16.58 dBFS** at the master. That is correct and expected —
the master bus carries Summing extension, an Tape-machine extension and a bus compressor by default, and
the meter measures what leaves the bus. The Add-On is metering the master, not the tone.

Also confirmed in the same run: the session is 44.1 kHz, so the core oversamples on the true-peak
path there (as it should; oversampling is skipped only at 192 kHz and above).

## The true-peak measurement, on the engine's own render — and inside LUNA

The page's final step cannot run outside LUNA (see below), but everything either side of it can, and
`tools/gate3-scan-measure.mjs` checks it with the Add-On's own reader and core:

    render       /tmp/yzm-truepeak-scan-0d54044c954e440f.wav  (6416102 bytes)
    decoded      float32, 2ch, 44100 Hz, 801992 frames (18.19 s)
    Add-On core  true peak -4.775 dBTP   (sample peak -4.791 dBFS, oversampled)
    ffmpeg       true peak -4.800 dBTP
    difference   0.025 dB                          [ffmpeg prints one decimal]

So the pipeline render → parse → oversampled true peak is verified on real engine output, against an
independent implementation, and the invariant holds (true peak above sample peak).

**Then pressed `SCAN TRUE PK` in LUNA itself**, which reported:

    true peak -4.77 dBTP over 18s of 2ch 44 kHz

That is the same render measured twice by two different routes — the file read by this repo's tooling
and the file read by the page inside LUNA — and they agree to 0.01 dB. It closes the whole chain:
`bounceMain` → `serveMediaFile` → the page's XMLHttpRequest of a `ua-content://` URL → the WAV reader
→ the wasm core → the TP readout. It also settles a long-standing unknown from the design phase:
**WebAssembly instantiates and runs inside LUNA's WebKit view**, not merely under Node.

## What it costs LUNA

`tools/gate3-cost.mjs` samples the WebKit helper processes with the transport stopped and then while
a tone plays, window left as the user has it. The Add-On's own web content process:

    transport stopped   webcontent (pid 5511, the Add-On window)   0.3% mean CPU
    transport playing   webcontent (pid 5511)                      5.8% mean, 7.0% peak
                        GPU process                                0.3% mean, 0.9% peak

Around 5.5% of one core while metering, and essentially nothing on the GPU — which is the
transform-only needle and the changed-LEDs-only ladder doing their job (`docs/DRAWING.md`'s point).
The whole-WebKit difference between the phases is 9.3%, but that is an **upper bound** on this
panel's cost and not an isolation of it: LUNA's own meters draw during playback as well. Isolating
it properly needs the window closed for the idle phase, which is the user's window to close.

## What the checks found — and what the code now does about it

**A render can report success while writing nothing.** `bounceMain()` resolves, and
`render.done()` resolves, even when the output directory does not exist: no file is written and no
error is raised. `serveMediaFile` is then the only thing that complains (`uasrv.filesystem_error`).
The scan therefore renders to a directory that exists and proves the result by having the engine
**serve** it, falling back to the session package root if that fails. "done() resolved" is not
evidence.

**An Add-On cannot delete a file.** There is no delete command anywhere in the SDK — not on the GUI
namespace, not on the workspace. Anything written lingers, so the scan must not write into the
user's session package: this session lives in iCloud Drive, and a 6.4 MB render per scan would sync
every time. The scan writes `/tmp/yzm-truepeak-scan-<session uid>.wav` instead: stable per session
(so scans cannot accumulate), overwritten by the next scan, and outside the project. The Add-On's
manifest description says so.

**`ua-content://` exists only inside LUNA.** `serveMediaFile` returns a URL on a scheme LUNA
registers (`ua-content://<addon>_<session>/<path>`; `file://` on Windows per the SDK). A browser
that is not LUNA — including the headless one behind `ua-builder probe` — has no handler for it, so
an XHR to it fails. That is why the panel's *read* of the served render is the one step that has to
be confirmed in LUNA itself. `fetch()` refuses these URLs by design; XMLHttpRequest is the documented
reader, and byte ranges work, which is what lets a long render be read in blocks.

**Two real bugs, both found by checking rather than assuming.** The readout's accessibility label
published its four glyph slots as the value ("-166" for a display reading "-16.6"), because the
decimal point is a separate SVG element; the label now formats the number properly and the value is
clamped to the same range as the display so the two can never disagree. And the wasm shim passed the
*requested* frame count to the core while staging fewer bytes into the transfer buffer.

## Not yet verified

* The clip indication on a track that actually overloads, and the TP readout against a known
  full-scale render.
* The cost isolated from LUNA's own meter drawing (needs the window closed for the idle phase).
* Whether the readout should survive a page reload. It deliberately does not: a true-peak number
  belongs to the render it was measured from, and restoring it after the mix has changed would
  present a stale measurement as current.

## One thing left in the user's session

`wsm-scan-debug.wav` (~6.4 MB) sits in the session package from a diagnostic bounce, named before the
project became Yazata's Meter. It cannot be removed from a shell — iCloud's `Mobile Documents` is
protected — and the SDK has no delete, so it needs deleting in Finder:
`~/Library/Mobile Documents/com~apple~CloudDocs/Luna Projects/Untitled/Untitled.luna/`.
No further renders will be written there.
