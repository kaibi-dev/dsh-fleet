#!/usr/bin/env bash
# Stage this checkout's agent into a versioned directory for a live Cordis patch row.
# Node caches ES modules by URL, so a new directory makes a live reload import new code.
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
state="${1:-$HOME/.dsh-fleet}"
version="$(node -p "require('$here/agent/package.json').version")"
dest="$state/agent-releases/$version"
rm -rf "$dest"
mkdir -p "$dest"
cp "$here"/agent/index.mjs "$here"/agent/runtime.mjs "$here"/agent/cursor.mjs "$here"/agent/package.json "$here"/agent/cordis.patch.yml "$dest"/
echo "$dest/index.mjs"
