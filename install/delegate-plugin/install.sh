#!/usr/bin/env bash
# Safe auto-installer for the dsh-fleet-delegate Cordis plugin.
# Stages a versioned copy under ~/.dsh-fleet/delegate-plugin/<ver>/, writes
# ~/.dsh/fleet-delegate.json (0600), appends a single - insert: row to the
# target DSH profile's cordis.patch.yml, and validates with dsh --dump-config.
# Never modifies existing rows and never restarts dsh-web automatically.
set -euo pipefail

PROFILE="${1:-web}"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
FLEET_STATE="${FLEET_STATE:-$HOME/.dsh-fleet}"
HERE="$(cd "$(dirname "$0")/../.." && pwd)"
VER="$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).version)" "$HERE/agent/package.json")"
DEST="$FLEET_STATE/delegate-plugin/$VER"
PATCH="$DSH_HOME/profiles/$PROFILE/cordis.patch.yml"

if [ ! -f "$PATCH" ]; then
  echo "Profile patch not found: $PATCH" >&2
  exit 1
fi

mkdir -p "$DEST"
cp "$HERE/agent/delegate-plugin.mjs" "$DEST/index.mjs"

# Write ~/.dsh/fleet-delegate.json if missing (prefers local hub + admin/operate token)
CFG="$DSH_HOME/fleet-delegate.json"
if [ ! -f "$CFG" ]; then
  TOK=""
  if [ -f "$FLEET_STATE/admin.token" ]; then TOK="$(tr -d '\r\n' < "$FLEET_STATE/admin.token")"; fi
  HUB_URL="${FLEET_HUB_URL:-http://127.0.0.1:8460}"
  MID="${FLEET_MACHINE_ID:-}"
  umask 077
  node -e "require('fs').writeFileSync(process.argv[1], JSON.stringify({ hubUrl: process.argv[2], token: process.argv[3], machineId: process.argv[4] }, null, 2) + '\n')" "$CFG" "$HUB_URL" "$TOK" "$MID"
  echo "Wrote $CFG (0600)"
fi

BAK="$PATCH.bak-delegate-$(date +%Y%m%d%H%M%S)"
cp "$PATCH" "$BAK"

if grep -q "id: dsh-fleet-delegate" "$PATCH"; then
  node -e 'const fs=require("fs"); let s=fs.readFileSync(process.argv[1],"utf8"); s=s.replace(/(id:\s*dsh-fleet-delegate\s*\n\s*name:\s*)[^\n]+/, "$1"+process.argv[2]); fs.writeFileSync(process.argv[1], s);' "$PATCH" "$DEST/index.mjs"
else
  cat >> "$PATCH" <<YAML

# DSH Fleet Orchestrator V2 delegation tools (fleet_delegate_task, fleet_list_providers, ...)
- insert:
    - id: dsh-fleet-delegate
      name: $DEST/index.mjs
      config: {}
YAML
fi

if dsh --profile "$PROFILE" --dump-config >/dev/null 2>&1; then
  echo "Installed dsh-fleet-delegate $VER into $PATCH (verified with dsh --dump-config)."
  echo "Backup saved at $BAK"
else
  echo "Validation failed; restoring $BAK" >&2
  cp "$BAK" "$PATCH"
  exit 1
fi
