#!/usr/bin/env bash
# Enroll THIS machine (the hub host) without printing any secret: rotates the
# machine token, fetches the loopback config, and writes $DSH_HOME/fleet-agent.json (0600).
# usage: enroll-local.sh <machineId> [dsh_home]
set -euo pipefail
mid="$1"; dsh_home="${2:-$HOME/.dsh}"
admin="$(cat "$HOME/.dsh-fleet/admin.token")"
umask 077
tmp="$(mktemp)"; trap 'rm -f "$tmp" "$tmp.cfg"' EXIT
curl -fsS -m 15 -X POST -H "Authorization: Bearer $admin" "http://127.0.0.1:8460/api/v1/machines/$mid/enroll" -o "$tmp"
code="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).enroll.code)' "$tmp")"
curl -fsS -m 15 "http://127.0.0.1:8460/install/$code/config.json?local=1" -o "$tmp.cfg"
node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!c.token||!c.hubUrl||c.machineId!==process.argv[2]) process.exit(1)' "$tmp.cfg" "$mid"
mv "$tmp.cfg" "$dsh_home/fleet-agent.json"
chmod 600 "$dsh_home/fleet-agent.json"
echo "wrote $dsh_home/fleet-agent.json for $mid"
