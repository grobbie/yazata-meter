# Draft for review — repository blurb and 1.0.0 release

Everything below is ready to paste. It is brand-free on purpose: the marketplace check reads the
repository description and the release notes, and holds a submission that names another company's
product. Review, then use it.

---

## Repository description (About, top right of the repo)

> A master-bus meter for LUNA: two vintage-style VU movements and an LED peak display, with a
> true-peak scan measured from an offline render of the main bus. By Yazata.

Suggested **Topics**: `luna` `universal-audio` `addon` `metering` `vu-meter` `true-peak`
`loudness` `rust` `wasm` `typescript`

Set **Website** to `https://yazata.be`.

---

## Release title

    Yazata's Meter 1.0.0

## Release notes

### Yazata's Meter 1.0.0

First public release. Master-bus metering for LUNA: two vintage-style VU movements and an LED peak
display, with a true-peak scan for when you want the number rather than the needle.

**What it does**

- **VU** — two stereo movements, calibrated to a reference you choose: −10 to −22 dBFS, default −18.
  The movement is ballistic and time-driven, so it falls back to rest in silence instead of freezing
  at its last reading.
- **PK** — an LED ladder and an orange 7-segment readout, live from LUNA's master meter. It holds its
  maximum; click the display to reset it.
- **TP** — true peak to ITU-R BS.1770-4, measured on demand from an offline render of the main bus,
  4× oversampled, with the sample peak shown beside it for comparison.

**About the true-peak number, honestly**

No LUNA Add-On can analyse audio as it plays — the platform sends meters, not samples. So TP is a
**measurement, not a meter**: press `SCAN TRUE PK`, the main bus is rendered, the render is measured,
and the result is held. It is labelled `TP` precisely because it is not a live reading, and it is not
a relabelled sample peak. The scan streams the render in blocks, so a long session is measured
without holding the whole file in memory, and the panel stays responsive while it works. With a
timeline selection, that selection is what gets rendered.

The scan writes its scratch render to the system temporary folder and leaves nothing in your session
package.

**Install**

Open `yazata-meter.lunaaddon` — LUNA installs Add-Ons by double-clicking the file — then open
**Yazata's Meter** from **Add Ons**.

**Requirements**

LUNA 3.1.2 or later (the release that introduced the Add-On runtime). Built and measured on LUNA
3.1.3, macOS, Apple silicon. The code is portable; Windows is untested.

**Credits**

- The signature on the meter face is set in **Sacramento** by Brian J. Bonislawsky DBA Astigmatic,
  SIL Open Font License 1.1; the licence ships with the Add-On.
- Built with the **LUNA Builder SDK** (Apache-2.0, with its Supplemental Terms).
- Not affiliated with or endorsed by Universal Audio. LUNA and UA are their marks.

---

## Remaining steps (for you, or for me with a token)

1. **The repository must be public.** `https://github.com/grobbie/yazata-meter` answers 404 to an
   anonymous request, which is what a private *or* absent repository returns; the marketplace check
   requires a public one. It also needs a release — not a draft, not a pre-release — with
   `yazata-meter.lunaaddon` attached.
2. **Push** this repository to it (`git push -u origin main`).
3. **Publish the release** with the notes above and the `.lunaaddon` attached.
4. **Submit**: in LUNA, Settings > ADD ONS > MARKETPLACE > SUBMIT, enter the repository address (or
   open the submission issue yourself). The contact e-mail `rob@wildstareurope.com` is already in the
   manifest, so LUNA pre-fills it — it is public in the issue.
5. **Tick the Rights box** — everything in the Add-On is ours or licensed to share: our own Rust and
   TypeScript, the script font under the OFL with its licence bundled, and the UA SDK bundle shipped
   as instructed.
6. Optionally check it first, with UA's own tooling:
   `python3 marketplace-tools/scripts/check_add_on.py https://github.com/grobbie/yazata-meter`
