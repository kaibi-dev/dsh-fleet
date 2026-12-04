# DSH Fleet

this is a slopjob heavily inspired by t3code re-written in zig and adapted to primarily support deepseek harness

---

> **Note:** Everything below this line is AI-generated documentation describing the architecture, features, and self-hosting setup of DSH Fleet.

## Overview

DSH Fleet is a self-hosted, tailnet-first **control plane** for coding and cloud agents, inspired by [t3code](https://github.com/pingdotgg/t3code): one web UI (desktop and mobile) that drives every [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/dsh) host you run, alongside multi-harness CLIs (Codex, Claude Code, Antigravity, Cursor CLI, ACP), Cursor Cloud Agents, and Grok Bot chats.

| Part | Where | Language |
|---|---|---|
| `hub/` | Always-on Linux host (`dsh-fleet.service`) | **Zig 0.17** (`std.Io`, `std.http`, SQLite C ABI) |
| `agent/` | Cordis plugin inside each DSH host (`dsh web` on Linux, DSH Desktop on macOS/Windows) | JS (ESM, zero build step) |
| `ui/` | Served directly by the hub | JS: Preact + `htm`, vendored, no build step |
| `install/` | Per-machine installers served by the hub | `sh` / PowerShell |

## What it does

- **Fleet overview**: every enrolled machine, its DSH surface and version, load, memory and uptime, plus session, running and waiting counts.
- **Every DSH session on every machine**, grouped by workspace: live streaming transcripts, tool cards, reasoning, subagents, queue (steer/remove), session-scoped model & reasoning-effort picker, **access picker** (read-only / workspace / full access), goal chip, slash-command palette, rename, fork (from any completed turn), archive, and stop.
- **Multi-harness & Orchestrator V2**: run and monitor Codex, Claude Code, Antigravity (with optional managed installer), Cursor CLI, and ACP agents across enrolled machines with per-plan credential isolation, delegation, handoffs, and schedules (see [docs/MULTIHARNESS-SPEC.md](docs/MULTIHARNESS-SPEC.md)).
- **Workbench beside every session**: file browser (highlighted code, rendered Markdown with clickable file links, image preview), git diff viewer & write ops, PR create/review, remote dev-server preview tunnel, bidirectional side chats, and persistent WebAssembly terminals (`ghostty-web`).
- **Full-text search across the fleet**: global search (`/` or `Ctrl/⌘+Shift+F`) plus in-chat search (`Ctrl/⌘+F`) across all DSH sessions (via each agent's incremental SQLite FTS5 index) and all Grok Bot chats (via the hub's SQLite FTS5 index).
- **Discord-style keyboard navigation**: `Ctrl/⌘+K` quick switcher (`@` machines, `#` sessions, `>` pages, `*` bots), `Alt+↑/↓` through sessions, `Alt+Shift+↑/↓` through unread ones, `Esc` / `Shift+Esc` to mark read, `Ctrl/⌘+I` inbox, `Ctrl/⌘+/` for the full shortcuts sheet.
- **Usage & cost tracking**: per-session token/cache/context/cost pills and a fleet-wide Usage page powered by OpenRouter's public pricing catalog plus custom overrides.
- **Unified Inbox & notifications**: answer approvals and questions from any device (optional ntfy push notifications), with full audit logging.
- **Repositories & ClickUp links**: automatic cross-machine git checkout discovery, upstream/PR/CI tracking across multiple GitHub accounts, worktree creation for new sessions, and optional ClickUp task ID detection (`CU-<id>`, `#<id>`, custom prefixes like `PROJ-42`).
- **Grok Bot chats & MCP Apps**: real-time chat bridge for Grok Bot (live streaming transcripts, questions/widgets, approvals, attachments, rendered interactive MCP Apps inside CSP-sandboxed iframes, and OAuth connector status/sign-in).
- **Cursor Cloud Agents**: list, stream SSE runs, follow up, cancel, archive, and launch cloud agents.
- **Optional media side panels**: Spotify Connect remote (PKCE with your own Spotify developer app), YouTube & Shorts panel (with Work Mode), and X/Twitter panel.
- **MCP endpoint (`/mcp`) & optional Public MCP bridge**: bearer-token-protected Model Context Protocol server (`read` / `operate` scopes, per-token tool allowlists, and an optional isolated public listener for Tailscale Funnel or Cloudflare Tunnel) so external editors or cloud agents can query and drive the fleet.

## Architecture & Security Model

1. **Hosts own their conversations.** DSH transcripts stay on each owning DSH host. Every action tunnels through the host's own typed Remote API, so the fleet UI and the host's native UI always agree.
2. **Agents dial out.** Enrolled machines listen on nothing; each agent opens `wss://<hub>:8460/agent` and enforces a strict endpoint allowlist on both sides.
3. **Approvals fail closed.** The hub never auto-answers approvals or questions; a dropped link leaves prompts untouched.
4. **Automatic hot-swappable agent updates.** `agent/index.mjs` is a small stable loader; `agent/runtime.mjs` and `agent/cursor.mjs` are pushed over the authenticated agent socket with SHA-256 verification and automatic rollback on failure — no reinstall or DSH restart needed.
5. **Tailnet perimeter.** Expose the hub strictly over Tailscale (`tailscale serve --https=8460 http://127.0.0.1:8463`), never directly to the public internet. The hub trusts `Tailscale-User-Login` on `:8463` **only** when the peer socket is owned by `root` (`tailscaled`, verified via `/proc/net/tcp`) and matches `allowedLogins` / `--owner`. Plain loopback (`:8460`) requires the 0600 bearer token (`~/.dsh-fleet/admin.token`). Browser mutations require `X-Fleet-Request: 1` and same-origin checks.

See [docs/PROTOCOL.md](docs/PROTOCOL.md) for the wire and API contract.

## Quick Start (Self-Hosting)

### Prerequisites
- **Hub host (Linux)**: [Zig 0.17](https://ziglang.org/), `libsqlite3` dev headers, Node.js 22+ (24 recommended), and [Tailscale](https://tailscale.com/).
- **Enrolled machines (Linux / macOS / Windows)**: DeepSeek Harness (`dsh web` or DSH Desktop) on the same tailnet.

### 1. Build and run the hub

```sh
cd hub
zig build --release=safe
zig build test
```

Pack the agent tarball and start the hub (example systemd user unit):

```sh
./hub/scripts/pack-agent.sh ~/.dsh-fleet
./hub/zig-out/bin/dsh-fleet \
  --state ~/.dsh-fleet \
  --root "$(pwd)" \
  --port 8460 \
  --callback-port 8462 \
  --public-url https://fleet.tailnet.ts.net:8460 \
  --owner you@example.com
```

Publish the tailnet proxy listener (`:8463`) via Tailscale Serve:

```sh
tailscale serve --bg --https=8460 http://127.0.0.1:8463
```

### 2. Enroll machines

Open `https://fleet.tailnet.ts.net:8460` from a non-tagged device on your tailnet, go to **Settings → Machines → Add machine**, and run the generated one-liner (`curl ... | bash` on macOS/Linux, `irm ... | iex` in PowerShell on Windows). See [install/README.md](install/README.md) for manual installation and troubleshooting.

### 3. Run tests

```sh
cd hub && zig build test
node --test ui/lib/*.test.mjs
```

## Optional / Unofficial Integrations Disclaimer

Several optional panels and bridges in this repository interact with third-party or undocumented endpoints using credentials/cookies you supply locally on your own hub host:

- **Grok Bot** (`hub/src/grokbot.zig`, [install/grok-bot/README.md](install/grok-bot/README.md)) uses the desktop app's Connect API (`api2.cursor.sh`) with credentials exported from your own logged-in installation. It is disabled until you import credentials.
- **X / Twitter** (`hub/src/twitter.zig`) and **YouTube** (`hub/src/youtube.zig`) use web endpoints with your own optional cookies/session.
- **Spotify** (`hub/src/spotify.zig`) uses the official Spotify Web API via PKCE with your own Spotify developer app.

All optional integrations are off by default until configured in Settings, and all tokens/cookies remain stored locally in `~/.dsh-fleet/fleet.db`.

## License

[MIT](LICENSE). Third-party vendored frontend libraries in `ui/vendor/` retain their respective licenses.
