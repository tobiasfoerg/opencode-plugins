#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

vp check --deny-warnings
vp test
vp run test:tear --seed 19

# Test the exact archive from this run, even if dist/ has older versions.
version=$(node -p "require('./plugins/fallback/package.json').version")
tag="fallback-v$version"
if [[ ${GITHUB_REF_TYPE:-} == tag ]]; then
    tag=${GITHUB_REF_NAME:?Missing GitHub tag}
fi
bash scripts/package.sh "$tag"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
tar -xzf "dist/$tag.tar.gz" -C "$stage"
FALLBACK_PLUGIN_DIR="$stage/fallback" vp run test:fallback:live
