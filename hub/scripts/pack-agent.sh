#!/usr/bin/env bash
# Build the agent npm tarball the hub serves at /install/<code>/agent.tgz.
set -euo pipefail
here="$(cd "$(dirname "$0")/../.." && pwd)"
state="${1:-$HOME/.dsh-fleet}"
mkdir -p "$state"
tmp="$(mktemp -d)"
( cd "$here/agent" && npm pack --silent --pack-destination "$tmp" >/dev/null )
mv "$tmp"/dsh-fleet-agent-*.tgz "$state/dsh-fleet-agent.tgz"
rmdir "$tmp"
echo "$state/dsh-fleet-agent.tgz"
