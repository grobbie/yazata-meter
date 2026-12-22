#!/usr/bin/env bash
# Attach build artefacts to the GitHub release for this tag.
#
# The Add-On release job (release.yml) creates the release; the plugin jobs run in parallel and
# finish later. This waits for the release to exist, then uploads the given files to it.
set -euo pipefail

tag="${GITHUB_REF_NAME:?GITHUB_REF_NAME is not set}"

if [ "$#" -eq 0 ]; then
    echo "usage: attach-release.sh <file>..." >&2
    exit 2
fi

for attempt in $(seq 1 60); do
    if gh release view "$tag" >/dev/null 2>&1; then
        gh release upload "$tag" "$@" --clobber
        exit 0
    fi
    echo "waiting for release $tag (attempt $attempt)"
    sleep 10
done

echo "release $tag did not appear within 10 minutes" >&2
exit 1
