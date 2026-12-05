#!/bin/sh
# Builds Kansei's server as one program with Bun inside it, so it runs on a Mac that has neither Bun nor this
# repository. The Mac app packs it (apple/project.yml); `bun run build:server` makes one to try by hand.
#
#   scripts/build-server.sh <output file> [arm64] [x86_64]
#
# With no architecture it builds for this machine; with both, one program that runs on either. Next to the program
# it writes <output file>.build: an id of what the server was built from, which the server also reports as `build`
# in /api/state.
set -eu

cd "$(dirname "$0")/.."
out=${1:?"Usage: scripts/build-server.sh <output file> [arm64] [x86_64]"}
shift
archs=${*:-$(uname -m)}

# Xcode runs scripts with a bare PATH, so look where Bun is usually installed too.
bun=${BUN:-$(command -v bun || true)}
for candidate in "$HOME/.bun/bin/bun" /opt/homebrew/bin/bun /usr/local/bin/bun; do
  [ -n "$bun" ] || { [ -x "$candidate" ] && bun=$candidate; } || true
done
[ -n "$bun" ] || { echo "error: Bun is needed to build Kansei's server. Install it from https://bun.sh" >&2; exit 1; }
[ -d node_modules ] || { echo "error: run 'bun install' in app/ first." >&2; exit 1; }

version=${KANSEI_VERSION:-}

# The same sources, packages and Bun give the same id, so an app update that did not touch the server does not
# restart it. release-private/ (the dev keys, src/server/dev-keys.ts) is written into the program too, when it is there.
id=$( { "$bun" --version; cat package.json bun.lock scripts/build-server.sh; [ -n "$version" ] && printf '%s\n' "$version"; find src release-private -type f 2>/dev/null | LC_ALL=C sort | while read -r file; do echo "$file"; cat "$file"; done; } | shasum -a 256 | cut -c1-16)

os=$(uname -s | tr '[:upper:]' '[:lower:]')
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
built=""
for arch in $archs; do
  case $arch in
    arm64|aarch64) target=arm64 ;;
    x86_64|x64) target=x64 ;;
    *) echo "error: cannot build for $arch." >&2; exit 1 ;;
  esac
  # Always a production build, whatever NODE_ENV the caller has: the web UI is bundled into the program here, and
  # with NODE_ENV=production in the environment but not --production, Bun compiled its JSX for React's development
  # runtime while picking React's production build, which has no jsxDEV, so the page stayed blank.
  set -- --compile --production --target="bun-$os-$target" --no-compile-autoload-dotenv --no-compile-autoload-bunfig --define "KANSEI_BUILD=\"$id\""
  if [ -n "$version" ]; then
    set -- "$@" --define "KANSEI_VERSION=\"$version\""
  fi
  # The storage worker (src/server/storage.ts) is its own entry point, so the program can start it.
  NODE_ENV=production "$bun" build "$@" src/server/index.ts src/server/storage-worker.ts --outfile "$work/kansei-server-$target" >&2
  # Development JSX calls jsxDEV(...); Bun's own runtime in the program never does.
  if grep -aq 'jsxDEV(' "$work/kansei-server-$target"; then
    echo "error: the web UI was bundled with development JSX (jsxDEV), which a production React cannot run." >&2
    exit 1
  fi
  built="$built $work/kansei-server-$target"
done

mkdir -p "$(dirname "$out")"
rm -f "$out"
# shellcheck disable=SC2086
if [ "$(echo $built | wc -w)" -gt 1 ]; then lipo -create $built -output "$out"; else mv $built "$out"; fi
chmod 755 "$out"
printf '%s\n' "$id" > "$out.build"
echo "Built $out ($archs, build $id)"
