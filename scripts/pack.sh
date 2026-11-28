#!/usr/bin/env bash
# Build the lens app and pack it into an .ehpk file.
# Usage: bash scripts/pack.sh <output path>   (the path must be outside this repository)
set -euo pipefail
if [ $# -ne 1 ] || [ -z "$1" ]; then
  echo "usage: bash scripts/pack.sh <output .ehpk path outside the repository>" >&2
  exit 2
fi
root="$(cd "$(dirname "$0")/.." && pwd -P)"
out_dir="$(dirname "$1")"
mkdir -p "$out_dir"
out="$(cd "$out_dir" && pwd -P)/$(basename "$1")"
case "$out" in
  "$root"|"$root"/*)
    echo "refused: the output path is inside the repository: $out" >&2
    exit 2
    ;;
esac
sdk="$(node -p "require('$root/app/node_modules/@evenrealities/even_hub_sdk/package.json').version")"
cd "$root/app"
npm run build
node_modules/.bin/evenhub pack app.json dist -o "$out" --sdk-ver "$sdk"
