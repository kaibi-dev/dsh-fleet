# DSH Fleet — Multi-Harness & Orchestrator V2 Specification (DSH-Primary)

This document specifies how **DSH Fleet** integrates multi-harness execution (Antigravity CLI, Codex CLI, Claude Code, Cursor CLI, generic ACP agents), multi-plan/multi-account isolation, subscription quota pooling, and Orchestrator V2 patterns inspired by `pingdotgg/t3code`, while keeping **DeepSeek Harness (DSH)** first-class and primary.

## 1. Core Invariants

1. **DSH stays native.** DSH sessions continue to run directly through each host's `ctx.connection` Remote API with zero hub transcript shadow.
2. **Route by Provider Instance, never bare driver.** Every account/plan is an explicit `ProviderInstance` on a machine (`{ id, driver, label, binaryPath, dataDir, shadowHome, authMethod, ... }`). Two plans on the same CLI never share credentials or ambient environment variables.
3. **Host-local secrets (Option A).** Provider instance definitions and secrets (API keys, OAuth tokens) live on the owning machine in `$DSH_HOME/fleet/providers.json` (`0600`). The hub and browser receive only sanitized metadata, model lists, availability, and quota state.
4. **Zero-reinstall hot-swap compatibility.** Existing installed agent loaders (`agent/index.mjs` v0.3.1+) accept `runtime.mjs` and `cursor.mjs`. All multi-harness drivers ship inside `cursor.mjs` (imported by `runtime.mjs`) so all enrolled Linux, macOS, and Windows machines hot-update automatically over the agent socket without reinstalling.
5. **Unified workspace-first UX.** External-harness threads group together with DSH sessions under the same workspace folder in the sidebar, identified by crisp provider icons (`dsh`, `antigravity`, `codex`, `claude`, `cursor`), and share the exact same Workbench (Files, Changes + Git writes, Terminal, Preview, Side chat) and Fleet Inbox.

## 2. Multi-Plan Isolation & Managed Runtimes

| Driver | Protocol | Multi-Plan Isolation | Managed Install |
|---|---|---|---|
| `dsh` | Native Cordis Remote API | OpenRouter presets / host profiles | Host-managed |
| `antigravity` | ACP stdio (`agy acp`) & `agy --print --output-format stream-json` | Per-instance `GEMINI_HOME` / `--app-data-dir`; ambient Google/Gemini env vars stripped | Official Google manifest (`antigravity-cli-auto-updater`), SHA-512 verified, Linux/macOS/Windows |
| `codex` | `codex exec --json` / `resume` / `fork` | `CODEX_HOME` (isolated) or shared `CODEX_HOME` + `shadowHome` (`auth.json` overlay for lossless mid-thread plan switch) | System / user binary |
| `claude` | `claude -p --output-format stream-json --verbose` | Per-instance `CLAUDE_CONFIG_DIR` (preserving `HOME` for OS keychains) | System / user binary |
| `cursor` | `cursor-agent` stream-json + native stores | Local Cursor CLI login | System / user binary |
| `acp` | Strict JSON-RPC 2.0 ACP stdio client | Per-instance env + dataDir | Custom binary |

## 3. Agent Wire Contract (`harness/*`)

- **Read calls**: `harness/instances`, `harness/list`, `harness/transcript`, `harness/models`, `harness/quota`
- **Write calls**: `harness/saveInstance`, `harness/deleteInstance`, `harness/install`, `harness/authStart`, `harness/authSubmit`, `harness/authCancel`, `harness/cancel`, `harness/answer`
- **Streams**: `harness/run` (emits normalized `start`, `delta`, `reasoning`, `tool-call`, `tool-result`, `todo`, `usage`, `interaction`, `limit`, `exit` frames)

## 4. Hub Orchestrator V2 (`hub/src/harness.zig`, `orchestrate.zig`, `schedules.zig`)

### Durable Tables (`fleet.db`)
- `harness_threads`: lightweight hub index, `limited_until`, `limited_reason`, `auto_resume`, `handoff_from`, `parent_key`.
- `delegations`: cross-harness and cross-machine parent↔child runs with `wake_parent` auto-delivery.
- `schedules`: one-time, interval, cron, and GitHub PR/CI event triggers.
- `mcp_events`: monotonic event log powering `GET /mcp/events` SSE and `poll_events` MCP tool.

### DSH-Primary Orchestration
- **`delegate_task`**: Callable via `/mcp` AND via the optional auto-installable DSH Cordis plugin (`agent/delegate-plugin.mjs`). A DSH parent can delegate to Antigravity, Codex, Claude Code, Cursor, or another DSH machine (optionally in a fresh git worktree). Children appear in the parent's unified Lineage bar, child approvals bubble up into the parent session + Fleet Inbox, and finished children automatically wake/steer the DSH parent with a structured `<delegation_result>`.
- **Plan Pool Routing**: Targeting `<driver>:any` selects the enabled, logged-in, non-limited instance on the machine with the most quota headroom.
- **`Limited` State & Failover**: Rate-limited runs record `limited_until` + reason; UI offers **Switch plan & continue** (lossless for Codex `shadowHome`, portable handoff otherwise), **Hand off to DSH**, and **Auto-resume at reset** (hub background timer).
- **Portable Handoffs**: `POST /api/v1/harness/handoff` transfers budgeted conversation context + git status between any pair of DSH / Antigravity / Codex / Claude / Cursor in the same workspace.
- **Automations / Schedules**: Hub ticker executes due one-time/interval/cron schedules and GitHub PR/CI event triggers against any machine + harness/plan.
