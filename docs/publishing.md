# Publishing to the LUNA Add-On Marketplace

Publishing goes through **UA Universe** and lands in the marketplace, which is a GitHub registry:
`uaudio-labs/marketplace` holds one file per listed repository, and LUNA reads that to list Add-Ons
under **Settings > ADD ONS > MARKETPLACE**.

## Releasing

Tagging *is* the release. Pushing a `v*` tag runs `.github/workflows/release.yml`, which tests the
core and the page, builds both, packs the `.lunaaddon` with `tools/pack-release.sh`, checks the
manifest inside it, and publishes a GitHub release with the artifact attached. That release — not a
tag, and not a build anyone does by hand — is what the marketplace downloads.

```sh
# 1. write and commit the notes for this version
$EDITOR docs/release-notes-<version>.md
git add -A && git commit -m "Release <version>"
# 2. tag and push; CI does the rest
git tag -a v<version> -m "Yazata's Meter <version>"
git push origin main v<version>
```

Two rules the marketplace enforces, both of which the workflow assumes:

- The release must not be a draft or a pre-release.
- **Never replace files inside a release that has already been checked.** Publish a new release
  instead. LUNA lists each repository's latest release, so later versions appear without resubmitting.

## Submitting (first time, and after a change of publisher)

1. The repository must be **public**.
2. In LUNA: **Settings > ADD ONS > MARKETPLACE > SUBMIT**, enter the repository address. LUNA opens a
   submission issue, pre-filling the contact e-mail from the manifest's `"contact"` — ours is
   `rob@wildstareurope.com`, and it is public in that issue.
3. **Tick the Rights box**: you made everything in the Add-On or may share it.
4. The automated check runs. Findings that need judgement — a brand in a name, a confidentiality
   notice, bundled media, third-party terms — hold the submission for a UA maintainer rather than
   failing it. Everything else is merged automatically via a pull request adding
   `add_ons/<owner>.<repo>.json` (tag plus the SHA-256 of each `.lunaaddon`).

Check it locally first, with UA's own tooling — the same script the marketplace runs:

```sh
git clone https://github.com/uaudio-labs/marketplace-tools
python3 marketplace-tools/scripts/check_add_on.py <repo-url> [--contact <e-mail>]
```

Against `v1.0.0` this reported:

    ✅ **grobbie/yazata-meter** (v1.0.0) passed the marketplace checks.
    `yazata-meter.lunaaddon` (SHA-256 9df0ed21...):
    | Name           | ID                        | Version | Manufacturer |
    | Yazata's Meter | `com.grobbie.yazatameter` | 1.0.0   | Yazata       |

That is the pass that lets a submission merge without a maintainer reading it. Re-run it after any
change to the manifest, the icon, or anything inside the `.lunaaddon`.

## Checking before submitting

`tools/preflight-marketplace.mjs` runs the marketplace's own rule files (brands, blocked words,
third-party terms, hardware ids, media, notices) over the packed `.lunaaddon` and this repository, so
a submission can be checked without sending one. It reports nothing on a clean tree — which is only
worth believing because a deliberately bad fixture has been shown to trip every rule:

```sh
node tools/preflight-marketplace.mjs              # this repository and its packed artifact
node tools/preflight-marketplace.mjs --zip <file> --rules <dir>
```

The parts that need GitHub — the release, its assets, their digests — are the real checker's job.

## What the repository description and release notes may say

The check reads the repository description, the release name and notes, and the Add On names. It holds
a submission that names another company's brand in a *name*, and one whose text carries a
confidentiality notice or bundled media. Our own rule is stricter: no other company's trademarked
product names anywhere in the Add-On or its documentation — describe the era or the kind of processor
instead. The gate notes were written that way deliberately.
