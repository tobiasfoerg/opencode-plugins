#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# == 0 || $1 == --all || $1 == --repo ]]; then
    vp check --deny-warnings
    vp test ./tests/*.test.ts
    if [[ ${1:-} == --repo ]]; then exit 0; fi
fi
if [[ ${1:-} == --plugin ]]; then
    [[ $# == 2 ]] || exit 1
    shift
fi
exec node scripts/plugin.ts verify "$@"
