# Changelog

## 0.8.4: in-progress task lists on overview cards

- **Overview and machine session rows show live task progress while a session is in progress**
  (running or waiting on you). Displays the summary counts, progress bar, active task(s) and next
  pending tasks (up to 3, with a `+N more` count), and hides automatically once the turn finishes so
  idle and finished rows stay uncluttered.

## 0.8.3: Discord-style keyboard shortcuts

Ctrl on Windows/Linux, ⌘ on macOS. **Ctrl/⌘+/** lists them all.

- **Ctrl/⌘+K quick switcher**: jump to any session, machine, page or Grok bot. Without a query it lists
  what needs you (waiting on you, finished and unread) and then what you opened recently. Discord-style
  prefixes: `@` machines, `#` sessions, `>` pages, `*` Grok bots. ↑/↓ (or Tab, Ctrl+N/P) to move,
  Enter to open, Ctrl/⌘+Enter for a new tab. Keys typed right after Ctrl/⌘+K are never lost.
- **Alt+↑/↓** previous/next session in sidebar order (also from the composer), **Alt+Shift+↑/↓**
  previous/next unread, **Ctrl/⌘+Shift+Alt+↑/↓** previous/next waiting on you, **Ctrl/⌘+Alt+↑/↓**
  previous/next machine, **Alt+←/→** back/forward.
- **Ctrl/⌘+I** inbox, **Ctrl/⌘+,** settings, **Ctrl/⌘+Shift+N** new session, **Ctrl/⌘+Shift+F** search.
- **Esc** marks the open session read (and leaves the composer), **Shift+Esc** marks everything read,
  **Ctrl/⌘+Shift+E** marks the next unread session read.
- **Ctrl/⌘+B** hides/shows the sidebar (remembered), **Ctrl/⌘+Shift+O** toggles the workbench, and
  typing anywhere on a session or chat page goes straight into the composer.
- The single-key shortcuts (`/`, `n`, `c`, `g`-chords) still work. Reopened dialogs now mount fresh.

## 0.8.2: agent task lists; new-session fixes

- **Task lists from DSH's todo_write show in the session view**, docked above the composer like DSH's own
  panel: progress ("3 done · 1 active"), the current task and a progress bar; expand for the whole list.
  The hub now forwards the live `todos` projection on session rows, so it updates as the agent works.
- **Choosing Full access in the new-session dialog no longer throws the dialog away.** Confirms now stack
  over the dialog that asked (which stays mounted, so the folder, prompt and other choices survive);
  Cancel or Esc returns to it unchanged.
- **The machine's default model is shown as it is now.** The new-session dialog fetches the default fresh
  for the chosen machine and names it ("deepseek-v4.1-flash · host default"); the session header names the
  default for sessions that have not picked a model instead of "Default model". The cached catalog expires
  after a minute and after every model pick. Note: DSH saves any session's model pick as the machine's
  default for new sessions, which is why it seemed to drift; the picker now says so.

## 0.8.1: now playing lives in the top bar

- The separate now-playing banner is gone: the track, artist, device, progress line and play/pause/skip
  now sit in a compact chip inside the existing top bar, between search and the inbox. On phones the
  chip replaces the page title (previous is hidden there). Hover for the × to hide it; the toggle on the
  Spotify page and in Settings → Spotify works as before.

## 0.8.0: Spotify remote

- **Control Spotify from the fleet.** A Spotify page (sidebar, `g m`) shows what is playing on any of the
  account's Spotify Connect devices: cover, track, progress (scrub to seek), play/pause, previous/next,
  shuffle, repeat and volume. *Devices* moves playback to a phone, computer, speaker or TV; *Up next* shows
  the queue; *Search* plays songs, albums and playlists or adds songs to the queue.
- **Now-playing bar**: a slim bar under the top bar on every page with the track, the device and
  play/pause/skip. Toggle it on the Spotify page, in Settings → Spotify, or with its ×; the choice is
  remembered per browser.
- **Setup (Settings → Spotify)**: create a Spotify developer app, add the shown redirect URI
  (`<public URL>/api/v1/spotify/callback`), paste its client ID and press Connect. Sign-in uses PKCE (no
  client secret); tokens live in fleet.db and never reach the browser.
- The hub polls the player only while a browser shows the bar or the page (heartbeats), at most every 10 s
  while playing (sooner just before a track ends), 15 s while paused, and backs off on Spotify's 429s
  (Development-mode apps share a small quota).

## 0.7.2: outbound HTTPS survives long uptimes; quieter log

- **TLS no longer breaks after the hub has run for a while.** Zig's `std.http.Client` freezes the
  clock it validates certificates against (and its CA bundle) at its first HTTPS request. Once a
  server renewed its certificate after that moment, every handshake failed with
  `TlsInitializationFailed`: OpenRouter pricing stopped refreshing (450+ warnings) and GitHub polls
  failed. `net.refreshTls` moves the clock forward and rescans the bundle hourly for every
  client (shared, GitHub, pricing, ClickUp, Cursor Cloud, Grok Bot).
- **Repository scanning no longer switches itself off.** The agent took `spawn git ENOENT` from a
  session whose folder was deleted as "git is not installed" and stopped scanning that machine until
  restart (the Linux host showed no checkouts). It now checks that the folder exists first.
- The `machines.sort` migration checks for the column instead of logging
  `duplicate column name: sort` on every boot.

## 0.7.1: forks are ordinary sessions; fork from any turn

- **Forks are no longer mistaken for subagents.** DSH stamps a fork with `parentSessionId` (its source)
  but no `origin`; the fleet treated any parent as a subagent, so forks were hidden from the sidebar,
  read-only, never "ready", silent on finish and excluded from usage. Subagents are now only
  `origin: "subagent"` or rows with the `subagent` projection (UI and hub notifications).
- **Fork from any completed turn**, like DSH's branch action: every ended turn has *Fork from here*
  (always shown on the latest turn, on hover for earlier ones), sending `session/fork` with `atSeq`.
  The header Fork button forks the latest completed turn.
- Forks inherit the source title with a bumped number ("Title" → "Title (1)" → "Title (2)"), and the
  fork's header links back to its source.

## 0.7.0: Grok Bot as real chats

- **Grok Bot chats replace the one-way webhook dispatch as the main surface.** The hub now speaks the
  Grok Bot desktop backend's own Connect API (`api2.cursor.sh/aiserver.v1.GrokBotService`) with the
  app's exported credentials, so every Bot appears as a chat: a bot list with unread counts, live
  activity ("Searching the web", "Running commands"…), transcripts with markdown bubbles, and a
  composer. One `WatchGrokBotTranscripts` stream covers every bot and is fanned out to the browser,
  so replies stream in as they are written.
- **More than text**: questions (widgets) with their option buttons and free-form answers, auto-review
  approvals (approve / deny / always), secret requests, cloud-agent cards that link to the fleet's
  Cursor page, file and image attachments (proxied from the bot's store), replies, reactions, answer
  feedback, read receipts, stop, and a Details drawer with the bot's todos, routines and computer state.
- **Attachments both ways**: images/files are uploaded to the bot (single-PUT to its attachment store,
  chunked upload into its box as a fallback) and previewed from the transcript; pasting an image in the
  composer uploads it.
- **Settings → Grok Bot**: import `~/.grokbot/credentials.json` or paste the JSON, see the account,
  team, token expiry and stream state, reconnect or disconnect. Credentials live in fleet.db and never
  reach the browser; the desktop app's own token refresh is left untouched.
- **The overview is about conversations now.** A slim stats strip, then pinned bots, *Ready to read* and
  *Recent activity* take the main column; machines (and Cursor Cloud) became a compact side list with
  state, surface, load and memory, running/waiting and session counts. The full machine card stays on each
  machine's page. Below 1100 px the side list drops under the conversations.
- **Pinned bots**: pin any bot (pin button on its row or in its chat header) and it gets a card on the
  overview showing whether it is working, unread messages and the latest message. Pins are stored on the
  hub and shared across devices.
- **Grok chats are part of the fleet**: unread bots appear in *Ready to read* (Mark all read covers them),
  bots appear in *Recent activity*, and the counts include them — *Running now* adds Cursor CLI runs,
  active cloud agents and working bots; *Ready to read* adds unread Grok messages; the subtitle counts cloud
  agents and bots.
- Previews on the overview strip markdown (links, emphasis, heading markers).
- **MCP**: `list_grok_bots`, `read_grok_chat`, `send_grok_message` — an outside agent can read and
  drive the same chats. `dispatch_grok_task` remains for the legacy routine webhooks.
- Hub: `grokbot.zig` (REST `/api/v1/grokbot/*`, the live watcher), `grokChat` in the state snapshot,
  live deltas `grok-status` / `grok-rows` / `grok-reset` / `grok-turn-failed`.
- The routine-webhook bridge (`/api/v1/grok/*`, `/hooks/grok/*`) is unchanged and still available,
  folded into a "Routine webhooks" section of the Grok Bot page.

## 0.6.1: images in prompts; file viewer on DSH 0.2 hosts

- **Images in prompts.** Paste (⌘V/Ctrl+V), drop, or pick images in the composer; previews with remove, image-only
  prompts allowed, host limits (PNG/JPEG/WebP/GIF, 20 per message). Sent images and images in tool results show as
  thumbnails; click for a viewer with fit/actual size, wheel and pinch zoom, pan, arrows between images, download.
  The hub forwards `images:[{mediaType,data,name?}]` on `POST …/sessions/{s}/prompt` as session/prompt image
  parts; the body limit is 64 MB.
- **Fix: image and binary previews in the workbench on DSH 0.2 hosts (Windows, macOS)** failed with
  `workspaceFiles/readBytes: args fields do not match the descriptor: missing "options"; unexpected "range"`.
  - 0.2 takes `{options:{range}}` instead of `{range}`. The UI picks the shape by host version, and retries the
    other shape once on a descriptor mismatch.
  - 0.2 also answers binary calls as multipart/form-data with the bytes in a separate part. Agent 0.6.1 decodes
    that and puts the bytes back inline as base64, so the hub link stays JSON.

## 0.6.0: worktree session presets and ClickUp task links

- **New session → Start from → New worktree.** When the working folder is a git checkout, the dialog can
  create a fresh worktree on that machine and open the session there:
  - **New branch** from the default branch, the checked-out branch, or any base name, with a new branch name;
  - **Pull request**: pick one of the repository's open PRs; the agent fetches `pull/<n>/head` (fork PRs
    included) and creates the local branch at that head.
  - The folder defaults to `<repo>-wt/<branch>` beside the checkout and is editable. Nothing is committed;
    a failure (branch exists, bad name, folder taken) is shown in the dialog and no session is created.
  - Agent `git/worktree` (write, audited) and `POST /api/v1/machines/{m}/git/worktree`; read-only machines refuse.
- **ClickUp task links (Settings → ClickUp).** Link a ClickUp API token and the hub matches the references
  ClickUp's GitHub integration already understands — `CU-<id>`, `#<id>`, and configured custom task ID
  prefixes such as `PROJ-42` — in open PR titles, bodies and head branches, plus local branch names. Each
  referenced task is fetched from api.clickup.com (workspace selected once, 3-minute cache) and shown as a
  status-coloured chip on PR rows, checkout rows and the session repository chip, with name, status,
  assignee and list. Tokens are stored write-only in fleet.db; the browser sees only a hint.
- Hub: `GET /api/v1/clickup`, `POST /api/v1/clickup/account {token}`, `POST /api/v1/clickup/config`,
  `DELETE /api/v1/clickup/account`, `POST /api/v1/clickup/refresh`; live delta `{t:"clickup"}` and the
  snapshot's `clickup` document. Pull facts now carry the PR body (first 4000 chars).

## 0.5.4: readable failure reasons

- **Failed turns show why they failed.** The old "Turn ended: error" line is now a card with:
  - a title such as Context window exceeded, Request timed out, Connection error, Blocked by content filter, or
    Provider error 429;
  - the provider's actual message, unwrapped from OpenRouter/Bedrock envelopes, e.g. "prompt is too long: 1000143
    tokens > 1000000 maximum" rather than "400: {"message":"Provider returned error"…";
  - the provider name and DSH's error code;
  - a hint on what to do (run /compact, retry, check the API key, wait out a rate limit);
  - a copy button, and the full provider response on demand.
- Stopped turns show a quiet "Stopped" line.
- **Failed tool calls show the reason without being opened.**
  - A collapsed card shows its error line under the header, e.g. "cannot modify …: file has not been read — read the
    file, then retry". For run_code it names the failed sub-call, e.g. "grep: regex parse error".
  - Failed sub-calls show their reason inline, and edit cards show theirs above the diff.
- Stream error notices show the error message, not raw JSON.
- ui/lib/errors.js parses errors, with tests in ui/lib/errors.test.mjs.

## 0.5.3: tool results on DSH 0.2 hosts, readable shell cards

- **Fix: tool calls on DSH 0.2 hosts (DSH Desktop 0.2.x on Windows and macOS) never got their result.** 0.2 writes one
  `tool/result` per call with `toolCallId` on the message and the output directly in `message.content`. The transcript
  only understood 0.1's wrapped `tool-result` blocks, so every pwsh, edit and read card there kept spinning as
  "running" and its output never showed. Both shapes are now read, and result `meta` (a shell's cwd, an edit's
  applied diffs) is kept. A regression test covers the 0.2 shape.
- **Shell cards (bash, pwsh, persistent terminals)** show:
  - the command, syntax-highlighted (PowerShell or bash), with its working folder and its timeout, background and
    sandbox flags;
  - output and stderr as separate panes;
  - the exit status: DSH's `[exit code: N]`, `[timed out after …]`, `[killed by …]` and sandbox markers become a
    status tag, and a non-zero exit also shows in the card header.
  - PowerShell's ErrorRecord decoration on native stderr (`python.exe : …`, `At line:1 char:…`, `+ CategoryInfo …`)
    is folded away, with a "raw" toggle.
  - Truncated output links its spill file. Shell sub-calls inside run_code open the same view.
- ui/lib/shell.js parses the result envelope, with tests in ui/lib/shell.test.mjs.

## 0.5.2: Usage page

- **New Usage page** (sidebar, or g u) for token and cost statistics, replacing the spend figures on the overview:
  - estimated cost, tokens, cache hit with the amount saved, and sessions/turns;
  - the token mix (uncached input, cache reads, cache writes, output);
  - breakdowns by model (with the price each model is matched to), by machine and by folder, plus the top sessions by cost or tokens.
  - Choose a window (24 h, 7 d, 30 d, all), a machine, and whether subagents count. A session's totals are not split by
    day, so a window selects sessions by their last activity.
- The overview no longer shows a spend tile or per-machine spend. Cost stays per chat: the session header pill and each
  activity row.

## 0.5.1: DSH-style usage display and chat costs

- **The session header reports usage the way DeepSeek Harness does.**
  - **Usage pill** (tokens · cache hit · estimated cost): opens a breakdown with exact counts for uncached input, cached
    input, cache writes and output, each bucket's cost, the total, what the cache saved, the price used, and the rates.
  - **Stats pill** (turns · steps · tok/s): LLM time, tool time, average time to first token, and output speed.
  - **Context ring**: the share of the context window in use, with a bar split into system prompt, tools and conversation
    (from DSH's contextBreakdown projection, which the hub now forwards). It turns amber at 75% and red at 90%.
- **Chat costs.** Each session is priced from its token buckets times list prices. Cache reads and writes use their own
  rates, and long-context tiers apply when the average prompt per step crosses the tier. A session is priced at the
  model it used last.
  - Activity rows show each session's cost.
  - Everything is labelled as an estimate.
- **Prices**: the hub fetches OpenRouter's public model list every 12 hours and keeps the last good copy (GET
  /api/v1/pricing, POST /api/v1/pricing/refresh). **Settings → Pricing** covers:
  - every model your sessions use and how it is priced (exact, alias, name match, custom, or none);
  - aliases from DSH ids (presets, other routers' bare names) to priced ids, e.g. @preset/opus-5-5-bedrock to
    anthropic/claude-opus-5.5;
  - custom per-1M prices, which win over OpenRouter's (use 0 for local or prepaid models);
  - a lookup over the whole price list.
- ui/lib/usage.js is pure and covered by ui/lib/usage.test.mjs: DSH cache-hit rounding, compact and exact counts, price
  matching, tiers, and cost.

## 0.5.0: workbench (files, diffs, terminals) and markdown documents

- **Session workbench.** A resizable side panel next to the transcript (a full-screen sheet on phones), opened from the
  Files / Changes / Terminal toggles in the session header. It remembers its tab, width and open state.
  - **Files**: lazy tree of the session workspace with highlighted code (highlight.js, about 55 languages), line numbers,
    wrap, paging for large files, images, download, and copy path. Markdown opens as a rendered document with a
    Preview/Source switch, heading anchors, task checks and front matter. Relative images load through the host and
    relative links open in the viewer. Reads go through the host's own workspaceFiles Remote, the same API its file
    sidebar uses.
  - **Changes**: the repository's working tree against HEAD (staged, unstaged and untracked), with a file list, +/− counts,
    unified or split view, word-level change highlights, hunk headers, and collapsed large files.
  - **Terminal**: real PTY shells on the machine (node-pty in the agent, python pty fallback), rendered with ghostty-web
    (Ghostty's VT parser compiled to WebAssembly). Shells start in the session folder, keep running when you leave,
    and replay their scrollback on reattach from any device. Tabs, resize, theme-matched colours. There is also a
    machine-wide page at #/m/<id>/terminal (Machine → Terminal).
- **Edit diffs in the transcript.** edit/write/str_replace_editor calls, both top-level and inside run_code (PTC) sub-calls,
  show an inline highlighted diff with +/− counts. The path opens the file in the workbench, and "git diff" jumps to
  the file's uncommitted changes. read results render as highlighted code at their real line numbers.
- Chat markdown highlights fenced code once a message settles.
- Agent 0.5.0 (hot-updated): workspaceFiles/list|read|readBytes|stat passthrough, git/diff, term/list|create|close|input|resize
  and the term/attach stream. Hub: live-socket term-attach/term-input/term-resize (keystrokes and resizes are not audited;
  create and close are). CSP adds 'wasm-unsafe-eval', and .wasm is served as application/wasm. Read-only machines get
  no shells. See docs/PROTOCOL.md.
- Vendored: ghostty-web 0.4.0 (MIT; inline base64 wasm replaced by vendor/ghostty-vt.wasm) and highlight.js 11.11.1 (BSD-3).
- Tests: ui/lib/diff.test.mjs (Myers diff, patch parsing, intraline, tool edits), highlight.test.mjs, workbench.test.mjs,
  and hub/test/e2e-term.mjs (passes on Linux, macOS, and Windows).


## 0.4.5: subagents are never "ready to read"

- Subagent sessions (parentSessionId, origin "subagent", or the subagent projection) no longer turn green, count toward
  the ready pills and the overview tile, or put a number in the title. Their result goes to the parent session, which turns
  ready itself when its own turn ends. A subagent that waits on you still shows as pending, and a running one still spins.
- The hub's ntfy "session finished" push skips subagents too, matching the browser notification.
- ui/lib/seen.test.mjs covers the ready rules. ui/lib/test-importmap.mjs lets node tests import modules that use the
  browser importmap (preact, htm).

## 0.4.4: read state shared across devices

- **"Ready to read" now follows you, not the browser.** The hub stores when your login last viewed each session
  (session_seen, max-merged) and returns it in the snapshot. A read on one device is pushed live ({t:"seen"}) to your
  other open devices, so opening a session on the laptop clears its green dot on the phone. Mark all read syncs too.
- The "new since you started" cutoff is shared as well: the earliest first-use time any of your devices reports.
  Opening the fleet on a new phone therefore doesn't light up history you already handled elsewhere.
- localStorage is now only a cache and an offline outbox. On first load each browser uploads its existing read history
  once, so nothing you read before this change comes back as unread. Older hubs (404) keep the old per-browser behaviour.
- API: POST /api/v1/seen {items:[{machineId,sessionId,at}], epoch?}. The snapshot and /api/v1/state carry seen and
  seenEpoch for the requesting login.

## 0.4.3: GitHub poller fix

- **Fix: the GitHub poller could freeze.** It reused keep-alive connections from the shared HTTP client with no read
  timeout, so one silently dropped GitHub socket blocked it indefinitely (14 minutes on the hub), and new pushes never
  arrived. It now has its own client, a fresh connection per request, and 20 s send/receive socket timeouts, and it
  logs any round slower than 30 s.
- **Fix: a stale snapshot no longer reads as "behind".** If a checkout's upstream commit is missing from the GitHub
  snapshot but the local HEAD is newer than the snapshot's tip (just pushed), the count is unknown instead of "N+ new".

## 0.4.2: the repo in the chat

- **The session header shows the repository the chat works in.** A chip near the top shows owner/name, the branch, and live
  markers: ↓ new on GitHub or behind, ↑ unpushed, ± uncommitted, the PR number for this branch, and a CI dot. Clicking it opens
  a popover with the upstream, folder (worktree flagged), HEAD, PR, checks and the new commits, plus Repository and Fetch buttons.
- A session in a subfolder resolves to the deepest repository root containing its cwd (Windows paths too). The folder chip is
  hidden when it would repeat the repo root. On mobile the repo chip comes first in the badge row.

## 0.4.1 — session access

- **Change a session's access from the fleet.** The session header has an access chip (Read only / Workspace /
  Full access) that switches the DSH permission preset, which is sandbox mode plus approval policy. It runs the host's own
  /permission command, so the host UI and the session log agree. Full access asks for confirmation, as the host UI does.
- **Bulk:** each folder on the machine page has an access control that applies one preset to every idle session in it
  (running sessions are left alone). **At creation:** the New session dialog has an Access field.
- Sessions with full access get a small marker in the sidebar and activity lists.
- Hub: POST /api/v1/machines/{m}/sessions/{s}/permission {preset}, POST /api/v1/machines/{m}/permission
  {preset, sessionIds}, permission on POST /api/v1/sessions, and the MCP tool set_session_access (start_session takes
  permission too). Unknown presets come back as 400 permission/rejected with the host's list. Every change is audited.

## 0.4.0 — repository linking and a design system

- **Repositories.** Agents gain `git/status` (read-only: branch, upstream, ahead/behind, dirty counts,
  HEAD, remotes, worktree, last fetch) and `git/fetch`. The hub (`hub/src/repos.zig`) scans each machine's
  workspaces and recent session folders on connect, on new workspaces, when a turn finishes and every
  2 minutes, and pushes `{t:"repos"}` to live clients.
- **GitHub, several accounts.** `github_accounts` table (tokens never serialized); `/api/v1/github/accounts`
  (link token, import from `gh`, order, owner routing, unlink). A poller resolves each GitHub remote through
  the first account that can see it and records repo facts, open PRs, recent commits and check status for the
  default branch and every locally tracked branch, using ETags (`{t:"github"}`). Public repos without an
  account are polled anonymously at most every 10 minutes.
- **UI.** Repositories page (`#/repos`, `#/repos/<owner>/<name>`, `g r`), Settings → GitHub, sidebar
  workspace markers, update toasts. `ui/lib/repo-model.js` is unit-tested (`node lib/repos.test.mjs`).
- **Design system.** `ui/styles.css` is rebuilt on tokens (type, spacing, radii, elevation, motion, z-index,
  semantic colour roles for dark and light) with one primitive set: Badge (counts), Tag (labels), Pill
  (status), Chip (metadata), cards, stats, lists, tables, notices, skeletons; visible focus everywhere,
  reduced motion, ≥36px touch targets. New `Tag`, `Chip`, `Skeleton` exports; the overview gets a stat strip.
- Fix: `update.reportedVersion` returned a slice of freed JSON (garbled versions in hub.log).

## 0.3.1 — automatic agent updates

- **Hot agent updates.** `agent/index.mjs` is now a stable loader and `agent/runtime.mjs` is the
  implementation. The hub pushes runtime files over the authenticated agent socket
  (`{t:"update",version,files:[…]}`), the loader verifies SHA-256, stages them under
  `$DSH_HOME/fleet/agent-runtime/<version>/`, and swaps them in without a reinstall or DSH restart.
  If the new runtime fails to apply, the previous version is restored.
- **Automatic on reconnect**, plus **Settings → Machines → Update now** for an immediate push. Agents
  older than 0.3.0 are detected and told to run the installer once.
- Hub: new `POST /api/v1/machines/{m}/update`, `capabilities` in the machine object, update audit
  entries, and `agent.update` framing documented in `docs/PROTOCOL.md`.
- `hub/scripts/stage-agent.sh` stages a versioned agent copy for the hub host's live Cordis row.
- `hub/test/e2e-update.mjs` proves the full loader → stage → reconnect path against a real hub.
- Repo: CI, MIT license, changelog, and a private GitHub remote.

## 0.2.1

- Session list: subagents from the parent's `subagentCatalog` projection on DSH 0.2 (0.1.x still uses
  `subagents/list`); follow children by durable parent address.
- Transcript: label tool results whose call is in unloaded history; strip ANSI from orphan previews.
- Machine/workspace ordering, ready status, notifications, 0.2.x Peer API, Cursor agent-transcripts
  store, upgrade-safe installers, update notice.

## 0.1.0

- First complete fleet: Zig hub, DSH/Cursor agent, Preact UI, installers, Grok Bot and Cursor Cloud
  bridges.