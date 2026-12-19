#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

cmp LICENSE plugins/fallback/LICENSE
version=$(node -p "require('./plugins/fallback/package.json').version")
tag="fallback-v$version"
if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ || ${1-$tag} != "$tag" ]]; then
    echo "Expected release tag $tag, got ${1-<none>}" >&2
    exit 1
fi
if ! grep -Fxq "version = \"$version\"" plugins/fallback/src/plugin.toml; then
    echo "GUI version must match $version" >&2
    exit 1
fi

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/fallback/src/lib" dist
cp plugins/fallback/{README.md,LICENSE,CHANGELOG.md,package.json} "$stage/fallback/"
cp plugins/fallback/src/{plugin.toml,*.ts} "$stage/fallback/src/"
cp plugins/fallback/src/lib/*.ts "$stage/fallback/src/lib/"
awk -v heading="## $version" '
    /^## / { if (active) exit; active = ($0 == heading); next }
    active { print }
' plugins/fallback/CHANGELOG.md > "$stage/notes.md"
if ! grep -q '^- ' "$stage/notes.md"; then
    echo "Missing changelog entries for $version" >&2
    exit 1
fi
cp "$stage/notes.md" "dist/$tag.md"
archive="$tag.tar.gz"
COPYFILE_DISABLE=1 tar -czf "dist/$archive" -C "$stage" fallback
cd dist
shasum -a 256 "$archive" > "$archive.sha256"
shasum -a 256 -c "$archive.sha256"
