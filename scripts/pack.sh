#!/usr/bin/env bash
# Build the lens app and pack it into an .ehpk file.
# Usage: bash scripts/pack.sh <output path>   (the path must be outside this repository)
set -euo pipefail
if [ $# -ne 1 ] || [ -z "$1" ]; then
  echo "usage: bash scripts/pack.sh <output .ehpk path outside the repository>" >&2
  exit 2
fi
root="$(cd "$(dirname "$0")/.." && pwd -P)"
arg="$1"
if [ -L "$arg" ]; then
  echo "refused: the output path is a symbolic link: $arg" >&2
  exit 2
fi
# Find the nearest folder that exists, without making anything yet.
dir="$(dirname "$arg")"
rest=""
while [ ! -d "$dir" ]; do
  rest="$(basename "$dir")${rest:+/$rest}"
  dir="$(dirname "$dir")"
done
case "/$rest/" in
  */../*)
    echo "refused: the output path goes through .. in a folder that does not exist yet: $arg" >&2
    exit 2
    ;;
esac
out_dir="$(cd "$dir" && pwd -P)${rest:+/$rest}"
out="$out_dir/$(basename "$arg")"
case "$out" in
  "$root"|"$root"/*)
    echo "refused: the output path is inside the repository: $out" >&2
    exit 2
    ;;
esac
mkdir -p "$out_dir"
sdk="$(node -p 'require(process.argv[1]).version' "$root/app/node_modules/@evenrealities/even_hub_sdk/package.json")"
cd "$root/app"
npm run build
node_modules/.bin/evenhub pack app.json dist -o "$out" --sdk-ver "$sdk"
