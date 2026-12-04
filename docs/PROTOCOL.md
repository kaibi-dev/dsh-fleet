# DSH Fleet: wire and API contract (v1)

DSH Fleet is a tailnet control plane for DeepSeek Harness hosts, comparable in purpose to t3code: one UI
that drives every agent on every machine. It has three parts:

| Part | Language | Runs on | Role |
|---|---|---|---|
| **hub** (dsh-fleet) | Zig 0.17 | hub host (always-on Linux box) | registry, live fleet mirror, REST + live WebSocket, MCP endpoint, Grok Bot bridge, installer |
| **agent** (dsh-fleet-agent) | JS (Cordis plugin) | inside every DSH host: dsh web on Linux, DSH Desktop on Mac and Windows | dials OUT to the hub and tunnels an allowlisted subset of the host's own typed Remote API |
| **ui** | JS (Preact + htm, no build step) | served by the hub | the control surface in any browser on the tailnet |

## Core invariants

1. **The DSH host owns all conversation state.** The hub never stores transcripts, settings, or
   conversation shadows. It keeps a *derived, in-memory* mirror of live host state (session list,
   projections, queues, pending interactions) that is rebuilt from host baselines on every reconnect.
   The only things persisted in the hub's SQLite are those it owns: machines, tokens, Grok bots and tasks,
   hub settings, and the audit log.
2. **Every action goes through the host's own Remote API**, the same /api/<ns>/<method> calls and
   Remote streams DSH's own web UI uses. A prompt sent from the fleet UI is indistinguishable from one
   typed in the host's UI, and both UIs see it live.
3. **Session-scoped model changes use session/selectModel** and never touch global defaults.
4. **Approvals and questions fail closed.** The hub joins the host's $events stream as one more client.
   It *holds* pending approval/question waterfalls (never answers "next" on its own), so a human can answer
   from either the host UI or the fleet UI, and the first answer wins. A dropped link answers nothing.
5. **The tailnet is the perimeter.** The hub is reachable only via tailscale serve (HTTPS, tailnet only)
   plus a loopback port. Identity comes from Tailscale's identity headers, trusted only on the hub's
   private Unix socket that tailscale serve proxies to.

## Topology

    Mac (DSH Desktop) ── agent ──wss──┐
    Windows (DSH Desktop) ─ agent ─wss┤  https://fleet.tailnet.ts.net:8460  (tailscale serve, tailnet only)
    any browser on tailnet ───https───┤            │
                                      │            ▼  unix:~/.dsh-fleet/run/hub.sock  (identity headers trusted)
    hub dsh web ── agent ── ws://127.0.0.1:8460 ──► dsh-fleet hub (Zig)  ── SQLite ~/.dsh-fleet/fleet.db
                                                   │
    Grok Bot (cloud) ◄── routine webhook POST ─────┘   (optional result callback only via an explicitly funneled path)

## Authentication

| Listener | Who | Credential |
|---|---|---|
| Unix socket (via tailscale serve) | browsers / users | Tailscale-User-Login must be in the allowedLogins setting (defaults to the hub owner's login, discovered at first boot via tailscale status) |
| either | agents (/agent) | machine token in the hello frame |
| either | scripts / CLI (/api/...) | Authorization: Bearer <admin token> (~/.dsh-fleet/admin.token, 0600) |
| either | MCP clients (/mcp) | Authorization: Bearer <mcp token> with scope read or operate |
| TCP loopback | anyone without a bearer | rejected (identity headers are ignored on TCP) |

**CSRF:** every browser /api request that is not a GET must carry X-Fleet-Request: 1, and any
Origin header present must match the request Host. The live WebSocket requires Origin == Host.
Cross-site requests (Sec-Fetch-Site: cross-site) are refused.

## Agent ⇄ hub link (WebSocket /agent)

Each WS text message is one *header line* (single-line JSON), optionally followed by "\n" and a raw JSON
*body*. Bodies are opaque to the router, so large frames pass through without re-encoding.

agent → hub

| header | body | meaning |
|---|---|---|
| {"t":"hello","token","label","info","capabilities"} | — | first message; info = host facts |
| {"t":"reply","id":N,"status":200,"ok":true} | value | unary call succeeded |
| {"t":"reply","id":N,"status":S,"ok":false} | {"code","message","details"} | unary call failed |
| {"t":"frame","id":N} | stream item | one Remote stream item |
| {"t":"end","id":N,"error"?:string,"code"?:string} | — | stream ended |
| {"t":"stats"} | {"load","mem","uptime","procUptime"} | every 30 s |
| {"t":"update-ack","version","ok","error"?} | — | staged (ok) or refused (error) a hub-pushed runtime |
| {"t":"pong","ts"} | — | reply to ping |

hub → agent

| header | body | meaning |
|---|---|---|
| {"t":"welcome","machineId","label"} | — | accepted |
| {"t":"reject","reason"} | — | refused (agent backs off 5 min) |
| {"t":"call","id":N,"method":"ns/method"} | {"args":{...}} | unary Remote call |
| {"t":"open","id":N,"endpoint":"ns/method"} | {"args":{...}} | open Remote stream |
| {"t":"close","id":N} | — | cancel stream |
| {"t":"update","version","files":[{"name","sha256","content"}]} | — | hot-swap the agent runtime (agents that advertise capabilities.update = 1) |
| {"t":"ping","ts"} | — | keepalive every 20 s |

The hello `capabilities` object includes `update: 1` when the agent is the loader/runtime pair. The hub
pushes `agent/runtime.mjs` + `agent/cursor.mjs` whenever the reported `info.agentVersion` differs from
`agent/package.json`; the loader checks each sha256, stages the files under
`$DSH_HOME/fleet/agent-runtime/<version>/`, and reloads without reinstalling or restarting DSH. Agents
without the capability are left alone and need the one-time installer.

The agent's allowlist is defense in depth. Reads: session/list, session/search, session/modelCatalog,
session/page, session/attachment, skills/list, directoryPicker/list, $events/result. Writes (absent when the
agent is read-only): session/create, selectModel, rename, fork, prompt, updateQueue, cancel,
workspace/create, rename, archiveSession, insertSessionBefore, directoryPicker/createDirectory.
Streams: session/follow, session/control, workspace/follow, $events.
Also allowed (0.5.0, see "Files, diffs and terminals"): reads workspaceFiles/list|read|readBytes|stat (host passthrough),
git/diff, term/list; writes term/create, term/close, term/input, term/resize; agent stream term/attach.
Also allowed (v1.1): reads subagents/list {parentSessionId}, commands/list {agentId}, goals/get {agentId},
agentPresets/list {}; writes subagents/prompt {request}, subagents/interruptByParent {childSessionId,parentSessionId,mode},
commands/execute {agentId,line,submittedAttachments?} (slash commands such as "/compact"), goals/create {agentId,request},
goals/edit|pause|resume|complete|clear {agentId,ref,...}, agentPresets/select {agentId,agentPreset}.

**Remote argument names** are the wire names from the generated descriptors. Most methods take
{"request": {...}}; session/list takes {"_request": {}}; session/modelCatalog, session/control,
workspace/follow and $events take {}; directoryPicker/list takes {"path"}; $events/result takes
{"clientId","eventId","outcome"}.

## Hub REST API (/api/v1, JSON)

All responses are JSON. Failures return {"error": {"code","message"}} with a 4xx/5xx status.

### Fleet state
- GET /api/v1/state returns {"me","hub","machines":[Machine],"sessions":[Session],"workspaces":{machineId: Workspaces},"interactions":[Interaction],"grok":{"bots":[Bot],"tasks":[Task]},"grokChat":GrokChat}
- GET /api/v1/search?q=TEXT returns {"items":[{"machineId","sessionId","snippet"}],"errors":[{"machineId","message"}]} (fan-out of session/search)

### Generic host passthrough
- POST /api/v1/machines/{m}/rpc/{ns}/{method}, body = the Remote args object (e.g. {"request":{...}}).
  Returns {"ok":true,"value":...} or {"ok":false,"error":{"code","message","details"}}. Status 200 either
  way when the host answered; 502/504 when the machine is offline or the call timed out. Write methods are
  audited. Both the hub and the agent apply the allowlist.

### Interactions (approvals / questions)
- POST /api/v1/machines/{m}/update pushes the hub's agent runtime to a connected agent
  ({"ok":true,"mode":"hot"}); 409 agent/needs-bootstrap means the agent predates hot updates.
- POST /api/v1/machines/{m}/interactions/{eventId} with body {"value": "allowed-once" | "rejected"} for an approval,
  {"value": {"answers":[{"id","selected":[...],"custom"?}]}} for a question, or {"next": true} to delegate.

### Convenience
- POST /api/v1/sessions with {"machineId","cwd","prompt"?,"model"?:{"provider","model","reasoningEffort"?},"agentPreset"?}
  returns {"machineId","sessionId"}. Runs workspace/create, session/create, the optional selectModel, and prompt.
- POST /api/v1/machines/{m}/sessions/{s}/prompt with {"text","mode"?:"queue"|"steer"} returns {"ok":true}

### Machines (enrollment)
- GET /api/v1/machines lists the registry, including offline machines.
- POST /api/v1/machines with {"label","readOnly"?,"color"?} returns {"machine","enroll":{"code","expiresAt","sh","ps1","manual"}}.
  sh and ps1 are copy-paste one-liners that fetch /install/{code}/install.sh|ps1.
- POST /api/v1/machines/{m}/enroll issues a fresh enroll code and rotates the token.
- PATCH /api/v1/machines/{m} with {"label"?,"color"?,"readOnly"?}
- DELETE /api/v1/machines/{m}

### Grok Bot chats (the desktop backend, mirrored)
Credentials live in fleet.db (kv "grokbot"): {"accessToken","machineId","teamId","refreshToken"?,"source"}.
The hub never refreshes them (the app's refresh rotates the shared refresh token). Responses are the
backend's own JSON with transcript bodies decoded to objects.
- GET /api/v1/grokbot: GrokChat {"configured","pins":[agentId],"source","tokenExpiresAt","account","agents":[Agent],"statuses":{agentId:Status},"box","error","connected"}
- GET|POST /api/v1/grokbot/pins {"agentIds":[...]} — bots pinned to the overview (ordered, at most 24, kv "grokbot.pins"); a change pushes grok-status
- POST /api/v1/grokbot/account {"accessToken","machineId","teamId","refreshToken"?} — verified with GetMe, then stored
- POST /api/v1/grokbot/account/import — adopt ~/.grokbot/credentials.json on the hub host
- DELETE /api/v1/grokbot/account, POST /api/v1/grokbot/refresh
- GET /api/v1/grokbot/agents/{agentId}/entries?limit=60&beforeSeq=N&sessionId= — {"entries":[{seq,entryKind,entryId,updatedSeq,body}],"generation","unreadAnchor"}
- POST /api/v1/grokbot/agents/{agentId}/messages {"text","messageId"?,"replyToId"?,"sessionId"?,"attachmentPaths"?,"attachmentNames"?}
- POST /api/v1/grokbot/agents/{agentId}/interrupt | /read {"markUnread"?} | /react {"entryId","emoji"}
  | /feedback {"entryId","up"}
- POST /api/v1/grokbot/agents/{agentId}/widgets/{entryId} {"value"} (or .../dismiss)
- POST /api/v1/grokbot/agents/{agentId}/approvals/{requestId} {"resolution":"approve"|"deny"|"always"}
- POST /api/v1/grokbot/agents/{agentId}/secrets/{entryId} {"value"} (never audited)
- GET /api/v1/grokbot/agents/{agentId}/todos | /tasks | /subagents | /automations | /sessions
- GET /api/v1/grokbot/attachment?path=/home/box/... — bytes of a bot attachment
- POST /api/v1/grokbot/upload {"agentId","fileName","data"(base64)} → {"alias","fileName","sizeBytes","route"}

### Grok Bot routine webhooks (legacy)
- GET|POST /api/v1/grok/bots: POST takes {"name","webhookUrl","webhookKey","description"?}; keys are write-only.
- PATCH|DELETE /api/v1/grok/bots/{id}
- POST /api/v1/grok/tasks with {"botId","prompt","payload"?,"origin"?:{"machineId","sessionId"},"relay"?:bool} returns Task
- GET /api/v1/grok/tasks
- POST /api/v1/grok/tasks/{id} with {"status"?,"result"?,"relay"?:bool} for a manual completion; relay prompts the origin session with the result
- POST /hooks/grok/{taskId}: callback from the Grok Bot, Authorization: Bearer <per-task token>, body {"status"?,"result"}

### MCP tokens, settings, audit
- GET|POST /api/v1/mcp/tokens: POST takes {"label","scope":"read"|"operate"} and returns {"token","record"} (shown once)
- DELETE /api/v1/mcp/tokens/{id}
- GET|PATCH /api/v1/settings takes {"allowedLogins":[...],"ntfyUrl"?,"grokCallbackBase"?,"notifyOn":{"interaction","finished","offline"}}
- GET /api/v1/audit?limit=N

## Live WebSocket (/api/v1/live)

The server sends {"t":"hello","me","hub"}, then {"t":"snapshot", ...same shape as /state}, then deltas:

| message | meaning |
|---|---|
| {"t":"machine","machine":Machine} | upsert |
| {"t":"machine-remove","machineId"} | |
| {"t":"session","session":Session} | upsert (coalesced, at most every 250 ms per session) |
| {"t":"session-remove","machineId","sessionId"} | |
| {"t":"workspaces","machineId","workspaces":Workspaces} | full replacement |
| {"t":"interaction","interaction":Interaction} | pending approval/question added |
| {"t":"interaction-remove","machineId","eventId","answeredBy"?} | settled anywhere |
| {"t":"grok-task","task":Task} / {"t":"grok-bots","bots":[Bot]} | legacy routine webhooks |
| {"t":"grok-status","doc":GrokChat} | bot roster, statuses, box state, connection |
| {"t":"grok-rows","agentId","sessionId","replay","entries":[...],"deletes":[...]} | live transcript rows (bodies decoded) |
| {"t":"grok-reset","agentId"} | transcript generation changed; reload the page |
| {"t":"grok-turn-failed","agentId","summary","code"?,"turnId"?} | a bot turn failed |
| {"t":"toast","level","message"} | |

Session follow (live transcript), client → server:
- {"t":"follow","sub":"<client id>","machineId","sessionId","address"?,"maxMessages"?}. address defaults to
  {"kind":"session","sessionId"}; pass a subagent address to follow a child. The hub opens session/follow with
  assistantStream: true.
- {"t":"unfollow","sub"}

server → client:
- {"t":"frame","sub","data": SessionFollowFrame} (raw DSH frame, see below)
- {"t":"control","sub","queue":[SessionQueuedItem],"jobs":[SessionJob]}, sent once on follow and on every change
- {"t":"end","sub","error"?}

## Shapes

    Machine = {"id","label","color","readOnly","online","connectedAt","lastSeenAt","createdAt",
               "info": {"hostname","platform","arch","osRelease","node","pid","home","dshHome","cwd",
                        "dsh":{"surface":"web"|"desktop","version","electron"?}, "agentVersion"} | null,
               "stats": {"load":[1,5,15],"mem":{"total","free","rss"},"uptime","procUptime"} | null,
               "sessionCount","runningCount","pendingCount","lastError"?}

    Session = {"machineId","sessionId","title":string|null,"cwd":string|null,"running":bool,"updatedAt":ms,
               "blank":bool,"parentSessionId":string|null,"origin":"subagent"|null,"agentPreset":string|null,
               "archived":bool,"queue":N,"jobs":N,"pending":N,
               // raw DSH projection values, passed through verbatim (null when absent):
               "model":      {"lastUsed":ModelSel|null,"next":ModelSel|null},   ModelSel = {"provider","model","reasoningEffort"?}
               "tokens":     {"uncachedInputTokens","outputTokens","cacheReadTokens","cacheWriteTokens"},
               "stats":      {"turns","steps","llmMs","toolMs","ttftMs","ttftSteps","decodeMs","decodeTokens"},
               "context":    {"pressureTokens"?,"projectedTokens"?,"contextWindow"?},
               "permissions":{"options":[{"value","name"}],"currentValue"},
               "goal":       any,
               "outline":    [{"turn","seq","prompt","response"}]   // last 3 turns only
              }

    Workspaces = {"items":[{"workspaceId","path","title","sessionIds":[...],"createdAt","updatedAt"}],"archived":[sessionId]}

    Interaction = {"machineId","eventId","sessionId","kind":"approval"|"question","request":{...},"receivedAt"}
      approval request = {"toolName","callId"?,"reason"?}
      question request = {"questions":[{"id","question","header"?,"detail"?,"options"?:[{"label","description"?}],"multiSelect"?}]}

    Bot  = {"id","name","webhookUrl","description","keyHint","createdAt"}
    Task = {"id","botId","prompt","payload","status":"pending"|"dispatched"|"failed"|"done","httpStatus","result","error",
            "actor","origin":{"machineId","sessionId"}|null,"createdAt","updatedAt"}

### SessionFollowFrame (DSH 0.1.5, verbatim)

- {"type":"snapshot","header":{...},"cursor":N,"records":[{"type":"event","event":Ev}],"hasMore","projections":{...},"assistantStream"?:{"revision","activeAttempt"?}}
- {"type":"event","event":Ev} where Ev = {"type","seq","time","data","surfaceOp"?}
- {"type":"assistant-stream","frame": {"type":"start",...} | {"type":"chunk","chunk":{...}} | {"type":"end","outcome":{"kind":"committed"|"abandoned"}}}

Event types that matter to a transcript: user/message (data.content blocks, data.source.kind user|plugin|...;
runtime-context snapshots are user/message rows with source.kind plugin, or text starting "Current runtime context"),
assistant/message (data.message.content: text, reasoning, tool-call {id,name,arguments}),
tool/result (data.message.content[0] = tool-result {toolCallId, content:[text|image...], isError}),
turn/start, turn/end (data.reason.kind), approval/asked, approval/decided, session/title,
system/message (hide), request/header (hide). Stream chunks: block-start {index, blockType},
text-delta {index,text}, reasoning-delta {index,text}, tool-call-delta {index,id,name,argumentsDelta},
block-end {index,block}, usage, finish.

Real captured examples live in docs/dsh-wire-fixtures.jsonl (one {"kind","data"} per line, captured from a
live 0.1.5-rc.2 host: calls, $events, session/control, workspace/follow and session/follow including an
ask_user_question round-trip and a bash tool call).

## Cursor (v1.1 addition)

Two independent surfaces:

### A. Cursor local / remote CLI chats (per machine, via the agent)

The fleet agent handles cursor/* methods ITSELF (they are not DSH Remote calls). It drives the machine's
own cursor-agent CLI (Linux/macOS: ~/.local/bin/cursor-agent or agent on PATH; Windows: cursor-agent.cmd /
agent.exe on PATH, or %LOCALAPPDATA%\cursor-agent). It reads chat history from the CLI's store at
~/.cursor/chats/<workspaceHash>/<chatId>/{meta.json, store.db}. store.db is SQLite with
meta(key='0', value=hex(JSON {agentId, latestRootBlobId, name, mode, createdAt, ...})) and blobs(id, data). The root blob
is protobuf whose field-1 entries are 32-byte blob ids in conversation order. Each such blob is JSON
{role: system|user|assistant|tool, content: string | [{type:text|reasoning|tool-call|tool-result, ...}]}.
Chats run in a remote-SSH Cursor IDE on the Linux box are stored by the IDE on the client machine and are
reported read-only through cursor/ide.

Unary (call; body {"args":{...}}):

| method | args | value |
|---|---|---|
| cursor/status | {} | {"installed","binary","version","loggedIn","account"?,"chatsDir","ideStateDb"?} |
| cursor/list | {"limit"?:100} | {"items":[CursorChat]} newest first |
| cursor/transcript | {"chatId","limit"?:400} | {"chat":CursorChat,"messages":[CursorMsg]} |
| cursor/models | {} | {"items":[{"id","name"}]} |
| cursor/ide | {"limit"?:50} | {"items":[{"composerId","name","updatedAt","createdAt","mode"?,"workspace"?}]} (best effort; empty when the IDE is not installed) |
| cursor/cancel | {"runId"} | {"cancelled":bool} |

Stream (open):

| endpoint | args | frames |
|---|---|---|
| cursor/run | {"runId","chatId"?,"cwd","prompt","model"?,"mode"?:"agent"\|"plan"\|"ask","force"?:bool} | {"type":"spawned","pid","runId","argv"} then every NDJSON line of cursor-agent -p --output-format stream-json --stream-partial-output verbatim (system/init carries session_id = chatId), then {"type":"exit","code","signal","stderr"} |

    CursorChat = {"chatId","name","cwd","createdAt","updatedAt","mode"?,"messageCount"?,"running":bool}
    CursorMsg  = {"role":"user"|"assistant"|"tool","content":[{"type":"text","text"} | {"type":"reasoning","text"} |
                  {"type":"tool-call","id","name","args"} | {"type":"tool-result","id","name","text","isError"?}]}
                 (system prompts and injected <user_info>/<timestamp> context are dropped; user text is the inner <user_query> when present)

The hub owns each run: POST /api/v1/machines/{m}/cursor/runs {"chatId"?,"cwd","prompt","model"?,"mode"?,"force"?}
returns {"runId"}. The hub opens cursor/run, keeps the last 4000 frames in memory, and broadcasts them. Runs
outlive the browser. POST /api/v1/machines/{m}/cursor/runs/{runId}/cancel. Read-only methods go through the
generic passthrough: POST /api/v1/machines/{m}/rpc/cursor/{list|transcript|models|status|ide}.

Live WS additions:
- {"t":"cursor-run","run":{"runId","machineId","chatId"|null,"cwd","prompt","status":"running"|"done"|"failed"|"cancelled","startedAt","endedAt"?,"exitCode"?}}
- {"t":"cursor-run-frame","runId","frame":<raw NDJSON object>}
- client → server {"t":"cursor-run-replay","runId"} makes the server resend the buffered frames as cursor-run-frame messages

### B. Cursor Cloud Agents (account-wide, via the hub)

The hub talks to https://api.cursor.com directly with a user API key (from the Cursor dashboard, under API Keys),
which is stored write-only in hub settings (cursorApiKey; GET returns only cursorApiKeyHint). This includes the cloud agents
**Grok Bot spawns**: they run in the same Cursor account, so they appear in GET /v1/agents.

- The hub polls GET /v1/agents?limit=50 every 15 s while a key is set, and every 5 s for agents with status ACTIVE.
- Live WS: {"t":"cursor-cloud","agents":[CloudAgent],"error"?} (full list on change) and {"t":"toast"} for a newly
  seen agent ("New Cursor cloud agent: <name>").
- REST (all proxy api.cursor.com, adding auth):
  - GET  /api/v1/cursor/cloud/agents returns the hub's cached list
  - GET  /api/v1/cursor/cloud/agents/{id} returns {"agent", "runs":{"items":[Run]}} (GET /v1/agents/{id} and /v1/agents/{id}/runs)
  - GET  /api/v1/cursor/cloud/agents/{id}/conversation proxies GET /v0/agents/{id}/conversation → {"messages":[{"id","type":"user_message"|"assistant_message","text"}]}
  - GET  /api/v1/cursor/cloud/agents/{id}/runs/{runId}/stream returns the SSE stream verbatim (text/event-stream: status, assistant, thinking, tool_call, result, error, done)
  - POST /api/v1/cursor/cloud/agents with the Cursor v1 create body ({"prompt":{"text"},"repos":[{"url","startingRef"?}],"model"?:{"id"},"autoCreatePR"?,"name"?,"mode"?})
  - POST /api/v1/cursor/cloud/agents/{id}/runs {"prompt":{"text"},"delivery"?:"steer"} (follow-up or steer)
  - POST /api/v1/cursor/cloud/agents/{id}/runs/{runId}/cancel
  - POST /api/v1/cursor/cloud/agents/{id}/archive
  - GET  /api/v1/cursor/cloud/models proxies GET /v1/models

    CloudAgent = {"id","name","status":"ACTIVE"|"IDLE"|"ARCHIVED","url","createdAt","updatedAt","latestRunId","env":{"type"},"firstSeenAt"}

## v1.2 additions (ordering and "ready")

- Machine objects carry "sort" (int or null). PUT /api/v1/machines/order {"ids":[...]} saves the full display order
  (hub-persisted, so every browser and phone shares it). Unsorted machines follow by label.
- Workspace order is the HOST's order (workspace/follow items), changed with rpc workspace/insertBefore
  {"request":{"workspaceId","beforeWorkspaceId"?}} (omit beforeWorkspaceId = move to end). Writing to the host keeps
  DSH's own sidebar in the same order. Requires fleet agent >= 0.2.1 on that machine.
- Session objects carry "finishedAt" (ms or null): the hub records every running -> idle transition it observes
  (persisted in session_marks, so it survives hub restarts). A session is "ready" in the UI when finishedAt is later
  than the browser's last-viewed time for it (browser-local, like DSH's own "unread completion"). Opening a session,
  or the tab regaining focus on it, marks it read.


## Repositories and GitHub (0.4)

Agent calls (not DSH Remote endpoints; served by the agent itself, advertised in `capabilities.calls`):

| call | args | value |
|---|---|---|
| `git/status` | `{paths:[...]}` | `{items:[{path, inputs, oid, branch, detached, upstream, upstreamBranch, upstreamOid, ahead, behind, staged, unstaged, untracked, conflicts, stashes, head:{sha,subject,author,date}, remotes:[{name,url}], github:{owner,name,remote}|null, worktreeOf, lastFetchAt, error, at}], git}` |
| `git/fetch` (write) | `{path}` | the refreshed item for that repository |
| `git/worktree` (write, 0.6.0) | `{path, branch, base?, pr?, dir?}` | `{path, branch, repo, base, pr, item:<repo item>}` — creates a worktree (new branch from `base`, or `pr`'s `pull/<n>/head`). `dir` defaults to `<repo parent>/<repo>-wt/<branch slug>` and must not exist. |

Git runs with `GIT_TERMINAL_PROMPT=0`/`GCM_INTERACTIVE=never` and `GIT_OPTIONAL_LOCKS=0`, so it never prompts or
takes index locks; credentials embedded in remote URLs are stripped before they leave the machine.

Hub REST: `GET /api/v1/repos`, `POST /api/v1/repos/refresh`, `POST /api/v1/machines/{m}/git/fetch {path}`,
`POST /api/v1/machines/{m}/git/worktree {path, branch, base?, pr?, dir?}` (0.6.0; read-only machines refuse; audited as `git.worktree`),
`GET|POST /api/v1/github/accounts` (`{token}`), `POST /api/v1/github/accounts/import`,
`PUT /api/v1/github/accounts/order {ids}`, `PATCH /api/v1/github/accounts/{id} {owners:[...]}`, `DELETE /api/v1/github/accounts/{id}`.
Account objects carry login, source, scopes, owners, rate limit, repo count, last error and a token hint, never the token.

Live: the snapshot gains `repos` (machine id → git/status value), `reposScannedAt`, `github`
(`{repos:{"owner/name": facts|null}, checkedAt, accounts}`) and `clickup` (the document above); deltas are
`{t:"repos",machineId,repos,scannedAt}`, `{t:"github",repos,checkedAt,accounts}` and
`{t:"clickup", ...the document}`. GitHub facts per repo: owner, name, account (login used), error,
needsAccount, fullName, private, archived, htmlUrl, description, defaultBranch, pushedAt, permission,
pulls[{number,title,body,draft,author,headRef,headSha,baseRef,createdAt,updatedAt,htmlUrl}],
branches{name: {commits[{sha,message,author,date,htmlUrl}], checks{state,total,passed,failed,pending,failing,url}} | {error}}.
"New on GitHub" for a checkout = commits above its `upstreamOid` on its upstream branch.

## Worktree session presets (0.6.0)

When the chosen folder belongs to a scanned git checkout, the New session dialog offers **Start from → New
worktree**. The UI derives the folder (`<repo parent>/<repo>-wt/<branch slug>`) and calls
`git/worktree`; it then creates the session at the returned `path`. PR mode passes `pr`; the agent fetches
`pull/<n>/head` from the GitHub remote (origin first) so fork PRs work. The local branch defaults to
`pr-<n>`; in PR mode an existing local branch is an error. In branch mode an existing branch is checked out
as-is. Failures arrive as `{ok:false,error:{code,message}}` with HTTP 200:
`git/branch-exists`, `git/worktree-exists`, `git/bad-branch`, `git/bad-base`, `git/bad-dir`,
`git/worktree-failed`, `git/fetch-failed`.

## ClickUp task links (0.6.0)

`GET /api/v1/clickup` returns the public document:

    {"configured","teamId","teamName","teams":[{"id","name"}],"tokenHint","taskPrefixes":[prefix],
     "tasks":{"<ref lower>":TaskFact},"checkedAt","error"}

`POST /api/v1/clickup/account {token, teamId?, prefixes?}` validates the token with GET /team, picks a
workspace and stores `{apiKey, teamId, teamName, teams, prefixes}` in kv `clickup`; the token never leaves
the hub. `POST /api/v1/clickup/config {teamId?, teamName?, prefixes?}` changes the workspace/prefixes;
`DELETE /api/v1/clickup/account` clears everything; `POST /api/v1/clickup/refresh` pokes the poller. The
token is sent as the raw Authorization value (a value starting with "Bearer " is kept as-is).

References are `CU-<alnum 3..24>`, `#<alnum 5..24 with a letter and a digit>`, and `<prefix>-<digits>` for
each configured prefix, searched in open PR titles, bodies and headRefs, plus local branch names and HEAD
subjects. Tasks are fetched from `https://api.clickup.com/api/v2/task/{ref}` (custom IDs add
`custom_task_ids=true&team_id=`; CU- refs retry the bare id), cached 3 minutes (10 for errors), at most 60
fetches per poll. TaskFact = `{found,ref,id,customId,name,status:{name,color,type},url,list:{id,name},
folder:{name},space:{id},assignees:[{username,initials,color}],priority:{level,color}|null,dueDate,updatedAt}`;
a missing task is `{found:false,ref,error}`. Live: `{"t":"clickup", ...the same document}`; the snapshot
carries the same `clickup` key.

## Session access (0.4.1)

Access is the DSH permission preset (sandbox mode + approval policy). It is read from the session's permissions projection
({options:[{value,name,description}], currentValue}, where currentValue may be custom), and written by running the host's own
command, commands/execute {agentId, line:"/permission <preset>"}. That is the same write path the host's composer uses, so it
appends permission/preset, sandbox/mode and approval/policy events to the session log.

- POST /api/v1/machines/{m}/sessions/{s}/permission {preset} returns 200 {ok,value:{commandId,result}}. It returns 400
  permission/rejected when the host does not know the preset, and 400 permission/unsupported when the host has no /permission command.
- POST /api/v1/machines/{m}/permission {preset, sessionIds[<=500]} returns {results:[{sessionId,ok,response}], changed}.
- POST /api/v1/sessions accepts permission, which is applied after creation and before the first prompt.
- MCP: set_session_access {machineId, sessionId, preset}; start_session {..., permission}.
- Read-only machines refuse all of these, and every change is audited as session.permission.

## Read state (0.4.4)

"Ready to read" means finishedAt > seen[login][session]. The hub keeps seen per Tailscale login (table session_seen,
max-merged, most recent 6000 rows per login served) and a per-login epoch (kv seen.epoch:<login>, the earliest first-use
time any device reported). A session never seen counts as ready only if it finished within the last 24 h and after the
epoch.

- POST /api/v1/seen {items:[{machineId, sessionId, at}], epoch?} returns {ok, count, seenEpoch} and pushes
  {t:"seen", login, items:{"m|s": ms}, seenEpoch} to every live client of the same login.
- The snapshot and GET /api/v1/state include seen ({"m|s": ms}) and seenEpoch (0 until a device reports).

## Files, diffs and terminals (0.5.0)

### Workspace files (host passthrough, read-only)
Reads through the host's own `workspaceFiles` Remote namespace, the one the DSH web file preview uses. The hub and the agent both allowlist
`workspaceFiles/list`, `workspaceFiles/read`, `workspaceFiles/readBytes` and `workspaceFiles/stat`. The namespace has no mutation.
All of them go through `POST /api/v1/machines/{m}/rpc/workspaceFiles/<method>`, with args named as on the host wire:

| Method | Args | Value |
|---|---|---|
| `workspaceFiles/list` | `{workspaceFileScopeId: sessionId, path}` | `{path, entries:[{name, type:'file'|'directory'|'other', size?}], truncated}` |
| `workspaceFiles/read` | `{workspaceFileScopeId, path, range?:{offset?, limit?}}` | `{absolutePath, version, bytes?, offset, text, lines, eof}` (1-based line pages, max 5000 lines / 2 MiB) |
| `workspaceFiles/readBytes` | `{workspaceFileScopeId, path, range?:{offset?, length?}}` | `{absolutePath, version, bytes?, offset, data (base64), eof}` (max 2 MiB window) |
| `workspaceFiles/stat` | `{workspaceFileScopeId, path}` | `{absolutePath, version, bytes?}` |

- The scope is a session id. The host resolves that session's workspace root, so the client never names a root.
- `list` stays inside the workspace. **The root is `"."`**: an empty path is refused with `gateway/bad-request` ("path is required").
  The answer's `path` is workspace-relative (`""` for the root), and a child's path is `path + "/" + name`. Absolute paths inside the workspace work too.
- `read`, `readBytes` and `stat` accept a relative or an absolute path. A path outside the workspace is allowed if the host filesystem can read it.
- Failures arrive as `{ok:false,error:{code}}` with these codes: `workspace-file/not-found`, `not-text` (binary or invalid UTF-8; use readBytes),
  `too-large` (`details.limit`), `not-regular-file`, `not-directory` and `outside-workspace` (list only).

### git/diff (agent-native, read)
`{path, file?, contextLines?}` (`contextLines` defaults to 3 and is clamped to 0..20) →
`{root, branch|null, head|null, files:[{path, oldPath?, status:'M'|'A'|'D'|'R'|'C'|'T'|'U'|'?', additions, deletions, binary, tooLarge?}], patch, truncated, untracked}`

- The diff compares the working tree with HEAD, staged and unstaged together: `git diff HEAD -M -U<n>`. A repository with no commits diffs against the empty tree.
- Untracked files (`ls-files --others --exclude-standard`) appear in `files` with status `?`. Up to 200 of them also have their content added to `patch` as new-file diffs.
  Binary files and files over 512 KB are listed but have no patch (`binary` / `tooLarge`). `untracked` is the total count.
- `file` limits the diff to one path. The path is relative to `root`, may not be absolute, and may not contain `..` (otherwise `git/bad-path`).
  `path` may be any directory inside the repository; a directory outside any repository fails with `git/not-a-repo`.
- `patch` is unified diff text, cut at a line boundary at 3 MB (`truncated: true`).

### Terminals (agent-native)
These are interactive PTY shells owned by the agent process inside the DSH host. They outlive browsers, hub reconnects and hot runtime swaps,
because the registry lives on `globalThis`. They end when the host process exits. Backends: `node-pty` (resolved from the DSH install)
first, then a `python3` pty helper. Read-only machines get no shell. Agent config `terminal: false` turns terminals off entirely.

| Call | Args | Value |
|---|---|---|
| `term/list` (read) | `{}` | `{available, reason?, backend?:'node-pty'|'python', items:[Term]}` (read-only machine: `available:false, reason:'read-only'`) |
| `term/create` (write, audited) | `{cwd?, cols?, rows?, shell?}` | `Term` (cwd defaults to home and must be a directory; at most 16 live terminals) |
| `term/input` (write, not audited) | `{id, data}` | `{ok:true}` (data is capped at 64 KB) |
| `term/resize` (write, not audited) | `{id, cols, rows}` | `{ok:true}` (clamped to 2..500 × 1..300) |
| `term/close` (write, audited) | `{id}` | `{ok:true}` (SIGHUP, then SIGKILL after 3 s; the entry is dropped once nobody is attached) |

`Term = {id:'t_…', cwd, shell, pid, cols, rows, title, createdAt, exitedAt|null, exitCode|null, signal|null, backend}`.
The shell runs with the user's own environment plus `TERM=xterm-256color` and `COLORTERM=truecolor`. An unknown id fails with `term/not-found`.
An exited terminal stays listed for 10 minutes, so a reattach can still show its tail.

Agent stream `term/attach` `{id}`: the first frame is `{type:'replay', data, cols, rows, exited, exitCode}`, where `data` is the last 1 MiB of output.
After that come `{type:'data', data}` frames (output coalesced for about 8 ms or 64 KB), then `{type:'exit', code, signal}`, then the stream ends.
Several attaches to one terminal fan out. An unknown id ends the stream with code `term/not-found`; the error text starts with `term/not-found`.

Live socket (`/api/v1/live`), client → server:
- `{"t":"term-attach","sub","machineId","termId"}` opens `term/attach` and is relayed exactly like a follow:
  `{"t":"frame","sub","data":<frame>}`, then `{"t":"end","sub","error"}`. Detach with `{"t":"unfollow","sub"}`.
  A disconnecting client is detached automatically. A read-only machine ends at once with `"machine is read-only"`; no link ends with `"machine offline"`.
- `{"t":"term-input","machineId","termId","data"}` and `{"t":"term-resize","machineId","termId","cols","rows"}` are fire-and-forget: there is no reply,
  and they are dropped silently for read-only or offline machines. The hub cuts input at 64 KB on a UTF-8 boundary.
  They are not audited (the REST rpc forms of term/input and term/resize are not either).

The UI CSP adds `'wasm-unsafe-eval'` to `script-src` so the browser can compile the vendored ghostty-vt WebAssembly terminal.
Static `.wasm` files are served as `application/wasm`.

Proof: `TOKEN=$(cat ~/.dsh-fleet/admin.token) node hub/test/e2e-term.mjs [machineId]` creates a terminal, attaches over the live socket,
types, resizes, reattaches (replay), checks term/not-found and closes the terminal.

## Pricing (0.5.1)

USD model prices so the UI can show what a chat cost. The source is OpenRouter's public model list
(`https://openrouter.ai/api/v1/models`, no key needed). The hub reduces it to USD per **million** tokens and keeps
the table in its kv store (`pricing`: `{fetchedAt, models}`), so a restart or an offline hub still serves the last good copy.

- `GET /api/v1/pricing`: any authenticated principal, including MCP tokens with `read` scope.
- `POST /api/v1/pricing/refresh` (user or admin; users need the usual CSRF header) fetches right away and replies with the same
  document once that fetch is done. It waits at most 40 s. If the fetch fails or takes longer, the reply is still HTTP 200:
  you get the cached table with `error` set.

```
{ "source": "openrouter", "fetchedAt": <ms, 0 = never>, "error": <string|null>,
  "models":  { "<openrouter id>": { "in", "out", "cr"?, "cw"?, "cw1h"?, "ctx"?,
                                    "tiers"?: [ { "minPrompt", "in", "out", "cr"?, "cw"?, "cw1h"? } ] } },
  "aliases": { "<DSH model id>": "<openrouter id>" },          // settings.modelAliases
  "custom":  { "<model id>": { "in", "out", "cr"?, "cw"? } } }  // settings.modelPrices
```

- All prices are JSON numbers in USD per 1M tokens: OpenRouter's per-token decimal string × 1e6, rounded to 10 significant digits.
  `in` is input, `out` output, `cr` cache read, `cw` cache write (5 min), `cw1h` 1-hour cache write, and `ctx` the context length.
  A key OpenRouter does not list is omitted. An explicit `0` is kept, because free models really cost nothing.
- Models with no numeric prompt and completion price are left out, such as the dynamic routers that report `"-1"`.
  Every other id is kept, including `:free` and `:batch` variants. When an id appears twice, the first one wins.
- `tiers` come from `pricing.overrides` entries that have `min_prompt_tokens` (long-context pricing), sorted by `minPrompt`.
  If a tier gives no input or output price, it takes the base one; for cache prices it does not. Overrides with
  `utc_days`/`utc_start`/`utc_end` (time-of-day pricing) are ignored.
- Schedule: one hub thread fetches at startup if the cached table is missing or more than 12 h old, then every 12 h.
  After a failure it retries in 15 min. The fetch uses its own HTTP client: a fresh connection each time, 30 s socket timeouts,
  `accept-encoding: identity`, a 16 MB body limit. Each fetch writes one line to hub.log
  (`pricing: N models from openrouter in T ms`), or a warning if it failed.

Settings (`PATCH /api/v1/settings`; `GET` returns both keys, `{}` when unset):
- `modelAliases`: an object mapping model id to OpenRouter id. Non-string values are dropped. A non-object, more than
  500 entries, or an empty or >256-char key gives 400 `settings/invalid`. `null` clears it.
- `modelPrices`: an object mapping model id to `{in, out, cr?, cw?}`, all non-negative numbers in USD per 1M tokens.
  `in` and `out` are required. Bad shapes, more than 500 entries, or non-numbers give 400 `settings/invalid`. `null` clears it.
- Each PATCH replaces the whole map. The UI should check `custom` first, then `models[aliases[id] ?? id]`.
## Spotify remote (0.8.0)

Hub-only (no agent involvement). The owner's Spotify developer app: Settings saves its client ID; sign-in
is the authorization-code flow with PKCE, redirect URI `<public URL>/api/v1/spotify/callback`. Tokens are
stored in fleet.db kv `spotify` and never sent to browsers. Scopes: `user-read-playback-state
user-modify-playback-state user-read-currently-playing`.

| Method | Path | Body / query | Result |
| --- | --- | --- | --- |
| GET | /api/v1/spotify | | doc (below) |
| PUT | /api/v1/spotify/config | {clientId} ("" clears) | doc; a new ID signs the account out |
| POST | /api/v1/spotify/connect | | {url, redirectUri}: navigate to url |
| GET | /api/v1/spotify/callback | code, state / error | 303 to `/#/spotify/connected` (or `/#/spotify` with doc.error) |
| DELETE | /api/v1/spotify/account | | doc (disconnected) |
| POST | /api/v1/spotify/watch | {page?} | {ok}: heartbeat; polling stops 45 s after the last one |
| POST | /api/v1/spotify/player | {action, deviceId?, ...} | {ok} or {error:{code,message}} (code = Spotify's reason, e.g. NO_ACTIVE_DEVICE) |
| GET | /api/v1/spotify/devices | | doc with fresh devices |
| GET | /api/v1/spotify/queue | | {current, queue:[item]} |
| GET | /api/v1/spotify/search | q | {tracks:[item], albums, playlists} (5 each) |

Player actions: `play` {contextUri?, uris?, offsetUri?, positionMs?} · `pause` · `next` · `previous` ·
`seek` {positionMs} · `volume` {percent} · `shuffle` {state: bool} · `repeat` {state: off|track|context} ·
`transfer` {deviceId, play?} · `queue` {uri}.

doc: `{configured, clientId, redirectUri, connected, account:{id,name,image,url}|null, scope, player, playerAt,
devices:[device]|null, devicesAt, error, errorCode, backoffUntil}`; player: `{isPlaying, progressMs, at, shuffle,
repeat, type, device, context:{type,uri,url}, item, disallows:{<action>:true}}` (null = nothing playing);
item: `{type, id, uri, name, durationMs, explicit, url, artists:[string], album, albumUri, image, imageLarge}`;
device: `{id, name, type, isActive, isRestricted, isPrivate, volume, supportsVolume}`. The snapshot carries
`spotify`; changes are pushed as `{"t":"spotify","doc":{...}}`. Progress is `progressMs` at `at`; clients
advance it locally while `isPlaying`.
