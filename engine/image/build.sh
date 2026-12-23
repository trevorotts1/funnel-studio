#!/usr/bin/env bash
# Builds and pushes the F101 worker image from an unpacked pinned pack.
#
#   engine/image/build.sh <unpacked-pack-dir> <image-ref>
#
# The pack is fetched and checked first by F95's fetch_pack.py against
# engine/pin.json; this script only puts the pack, the host code and the
# Dockerfile in one build context and hands it to the Vercel Container Registry.
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo "usage: engine/image/build.sh <unpacked-pack-dir> <image-ref>" >&2
  exit 64
fi

pack_dir="$1"
image_ref="$2"
repo_root="$(cd "$(dirname "$0")/../.." && pwd)"

if [ ! -d "$pack_dir/86-ultimate-funnel-ai" ]; then
  echo "the pack folder does not look like the unpacked pinned pack" >&2
  exit 65
fi
if [ ! -f "$repo_root/engine/pin.json" ]; then
  echo "engine/pin.json is missing; fetch and check the pinned pack first" >&2
  exit 66
fi

: "${TMPDIR:?TMPDIR must point at the build scratch folder}"
context="$(mktemp -d "$TMPDIR/ufa-image-XXXXXX")"
trap 'rm -rf "$context"' EXIT

mkdir "$context/engine"
cp "$repo_root/engine/image/Dockerfile" "$context/Dockerfile"
# engine/api/command.py imports fetch_pack.py when it loads.
cp -R "$repo_root/engine/api" "$repo_root/engine/host" "$repo_root/engine/fetch_pack.py" \
  "$repo_root/engine/requirements.txt" "$context/engine/"
cp -R "$pack_dir" "$context/pack"

# Vercel Container Registry (linux/amd64 is what Vercel Sandbox runs).
vercel vcr build docker "$context" "$image_ref" --push
