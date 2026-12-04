//! MCP server (Streamable HTTP, JSON responses) so outside agents can drive the
//! fleet: list machines/sessions, read transcripts, prompt, answer approvals,
//! dispatch Grok tasks, and drive Cursor. Auth: Bearer MCP token (scope read|operate)
//! or the admin token.
const std = @import("std");
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const server = @import("server.zig");
const settings = @import("settings.zig");
const api = @import("api.zig");
const follow = @import("follow.zig");
const grok = @import("grok.zig");
const grokbot = @import("grokbot.zig");
const orchestrate = @import("orchestrate.zig");
const Fleet = @import("fleet.zig").Fleet;
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;

fn f() *Fleet {
    return server.fleet;
}
fn eq(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}

const Tool = struct { name: []const u8, category: []const u8, desc: []const u8, schema: []const u8, write: bool };

const tools = [_]Tool{
    .{ .name = "fleet_overview", .category = "fleet", .write = false, .desc = "List every machine in the fleet (online state, DSH surface/version, session counts) and pending approvals/questions.", .schema = "{\"type\":\"object\",\"properties\":{}}" },
    .{ .name = "list_sessions", .category = "sessions", .write = false, .desc = "List DSH sessions across machines, newest first. Optional machineId filter and runningOnly.", .schema = "{\"type\":\"object\",\"properties\":{\"machineId\":{\"type\":\"string\"},\"runningOnly\":{\"type\":\"boolean\"},\"limit\":{\"type\":\"integer\"}}}" },
    .{ .name = "read_session", .category = "sessions", .write = false, .desc = "Read the most recent messages of a DSH session as plain text (user/assistant text and tool call names).", .schema = "{\"type\":\"object\",\"required\":[\"machineId\",\"sessionId\"],\"properties\":{\"machineId\":{\"type\":\"string\"},\"sessionId\":{\"type\":\"string\"},\"maxMessages\":{\"type\":\"integer\"}}}" },
    .{ .name = "search_sessions", .category = "sessions", .write = false, .desc = "Full-text search over session content on every online machine.", .schema = "{\"type\":\"object\",\"required\":[\"query\"],\"properties\":{\"query\":{\"type\":\"string\"}}}" },
    .{ .name = "start_session", .category = "sessions", .write = true, .desc = "Start a new DSH session on a machine in a working directory, optionally with a first prompt and model {provider, model, reasoningEffort}.", .schema = "{\"type\":\"object\",\"required\":[\"machineId\",\"cwd\"],\"properties\":{\"machineId\":{\"type\":\"string\"},\"cwd\":{\"type\":\"string\"},\"prompt\":{\"type\":\"string\"},\"model\":{\"type\":\"object\"},\"permission\":{\"type\":\"string\",\"description\":\"permission preset, e.g. workspace-write or danger-full-access\"}}}" },
    .{ .name = "set_session_access", .category = "sessions", .write = true, .desc = "Change a DSH session's permission preset (sandbox mode + approval policy), e.g. read-only, workspace-write, danger-full-access. Same as /permission in the host UI.", .schema = "{\"type\":\"object\",\"required\":[\"machineId\",\"sessionId\",\"preset\"],\"properties\":{\"machineId\":{\"type\":\"string\"},\"sessionId\":{\"type\":\"string\"},\"preset\":{\"type\":\"string\"}}}" },
    .{ .name = "send_prompt", .category = "sessions", .write = true, .desc = "Send a message to an existing DSH session (mode queue or steer).", .schema = "{\"type\":\"object\",\"required\":[\"machineId\",\"sessionId\",\"text\"],\"properties\":{\"machineId\":{\"type\":\"string\"},\"sessionId\":{\"type\":\"string\"},\"text\":{\"type\":\"string\"},\"mode\":{\"type\":\"string\",\"enum\":[\"queue\",\"steer\"]}}}" },
    .{ .name = "cancel_turn", .category = "sessions", .write = true, .desc = "Cancel the active turn of a DSH session.", .schema = "{\"type\":\"object\",\"required\":[\"machineId\",\"sessionId\"],\"properties\":{\"machineId\":{\"type\":\"string\"},\"sessionId\":{\"type\":\"string\"}}}" },
    .{ .name = "answer_interaction", .category = "sessions", .write = true, .desc = "Answer a pending approval (value 'allowed-once' or 'rejected') or question (value {answers:[{id,selected:[...]}]}).", .schema = "{\"type\":\"object\",\"required\":[\"machineId\",\"eventId\",\"value\"],\"properties\":{\"machineId\":{\"type\":\"string\"},\"eventId\":{\"type\":\"string\"},\"value\":{}}}" },
    .{ .name = "list_providers", .category = "orchestration", .write = false, .desc = "List configured multi-harness provider instances (Antigravity, Codex, Claude Code, Cursor, ACP) across machines with login status, models, and quota/limit state.", .schema = "{\"type\":\"object\",\"properties\":{\"machineId\":{\"type\":\"string\"}}}" },
    .{ .name = "delegate_task", .category = "orchestration", .write = true, .desc = "Spawn/delegate a task on any machine to DSH or an external harness/plan (antigravity, codex, claude, cursor, acp, or pool like antigravity:any). Optionally creates a fresh git worktree and wakes a parent DSH session when done.", .schema = "{\"type\":\"object\",\"required\":[\"targetMachine\",\"cwd\",\"prompt\"],\"properties\":{\"parentMachine\":{\"type\":\"string\"},\"parentSession\":{\"type\":\"string\"},\"targetMachine\":{\"type\":\"string\"},\"driver\":{\"type\":\"string\",\"enum\":[\"dsh\",\"antigravity\",\"codex\",\"claude\",\"cursor\",\"acp\"]},\"instanceId\":{\"type\":\"string\"},\"cwd\":{\"type\":\"string\"},\"prompt\":{\"type\":\"string\"},\"model\":{\"type\":\"string\"},\"permission\":{\"type\":\"string\"},\"worktreeBranch\":{\"type\":\"string\"},\"worktreeBase\":{\"type\":\"string\"},\"wakeParent\":{\"type\":\"boolean\"}}}" },
    .{ .name = "list_delegations", .category = "orchestration", .write = false, .desc = "List recent cross-harness and cross-machine delegations with status and result summaries.", .schema = "{\"type\":\"object\",\"properties\":{\"limit\":{\"type\":\"integer\"}}}" },
    .{ .name = "cancel_delegation", .category = "orchestration", .write = true, .desc = "Cancel a running delegation and stop its child session/run.", .schema = "{\"type\":\"object\",\"required\":[\"id\"],\"properties\":{\"id\":{\"type\":\"string\"}}}" },
    .{ .name = "read_harness_transcript", .category = "orchestration", .write = false, .desc = "Read the transcript of an external harness thread (Antigravity, Codex, Claude Code, Cursor) on a machine.", .schema = "{\"type\":\"object\",\"required\":[\"machineId\",\"instanceId\",\"threadId\"],\"properties\":{\"machineId\":{\"type\":\"string\"},\"instanceId\":{\"type\":\"string\"},\"threadId\":{\"type\":\"string\"}}}" },
    .{ .name = "poll_events", .category = "fleet", .write = false, .desc = "Poll monotonic Fleet milestone events (session finishes, delegation starts/completions, harness rate limits, approvals) without polling full session lists.", .schema = "{\"type\":\"object\",\"properties\":{\"since\":{\"type\":\"integer\"},\"limit\":{\"type\":\"integer\"}}}" },
    .{ .name = "list_schedules", .category = "orchestration", .write = false, .desc = "List hub-hosted scheduled automations across machines and harnesses.", .schema = "{\"type\":\"object\",\"properties\":{}}" },
    .{ .name = "list_cursor_chats", .category = "cursor", .write = false, .desc = "List Cursor CLI chats on a machine.", .schema = "{\"type\":\"object\",\"required\":[\"machineId\"],\"properties\":{\"machineId\":{\"type\":\"string\"},\"limit\":{\"type\":\"integer\"}}}" },
    .{ .name = "list_cursor_cloud_agents", .category = "cursor", .write = false, .desc = "List Cursor Cloud Agents in the account (includes agents spawned by Grok Bot).", .schema = "{\"type\":\"object\",\"properties\":{}}" },
    .{ .name = "run_cursor", .category = "cursor", .write = true, .desc = "Run a Cursor CLI (cursor-agent) turn on a machine; optional chatId resumes a chat. Returns a runId; output streams to the fleet UI.", .schema = "{\"type\":\"object\",\"required\":[\"machineId\",\"cwd\",\"prompt\"],\"properties\":{\"machineId\":{\"type\":\"string\"},\"cwd\":{\"type\":\"string\"},\"prompt\":{\"type\":\"string\"},\"chatId\":{\"type\":\"string\"},\"model\":{\"type\":\"string\"},\"mode\":{\"type\":\"string\",\"enum\":[\"agent\",\"plan\",\"ask\"]}}}" },
    .{ .name = "list_grok_bots", .category = "grok", .write = false, .desc = "List Grok Bot chats (bots) with unread counts, live activity, box state and last message preview.", .schema = "{\"type\":\"object\",\"properties\":{}}" },
    .{ .name = "read_grok_chat", .category = "grok", .write = false, .desc = "Read the newest messages of a Grok Bot chat as plain text.", .schema = "{\"type\":\"object\",\"required\":[\"agentId\"],\"properties\":{\"agentId\":{\"type\":\"string\"},\"limit\":{\"type\":\"integer\"}}}" },
    .{ .name = "send_grok_message", .category = "grok", .write = true, .desc = "Send a message to a Grok Bot chat; the bot works on it and replies there (visible live in the fleet).", .schema = "{\"type\":\"object\",\"required\":[\"agentId\",\"text\"],\"properties\":{\"agentId\":{\"type\":\"string\"},\"text\":{\"type\":\"string\"}}}" },
    .{ .name = "dispatch_grok_task", .category = "grok", .write = true, .desc = "Legacy: send a task to a Grok Bot routine webhook.", .schema = "{\"type\":\"object\",\"required\":[\"botId\",\"prompt\"],\"properties\":{\"botId\":{\"type\":\"string\"},\"prompt\":{\"type\":\"string\"},\"payload\":{}}}" },
};

pub fn writeToolsJson(jw: *Jw) !void {
    try jw.arr();
    for (tools) |t| {
        try jw.obj();
        try jw.kStr("name", t.name);
        try jw.kStr("category", t.category);
        try jw.kBool("write", t.write);
        try jw.kStr("description", t.desc);
        try jw.kRaw("inputSchema", t.schema);
        try jw.end();
    }
    try jw.endArr();
}

pub fn toolPermitted(allowed_tools: ?[]const u8, name: []const u8) bool {
    const raw = allowed_tools orelse return true;
    const trimmed = std.mem.trim(u8, raw, " \t\r\n");
    if (trimmed.len == 0) return true;
    var it = std.mem.splitAny(u8, trimmed, ", \t\r\n");
    while (it.next()) |tok| {
        if (tok.len == 0) continue;
        if (eq(tok, "*") or eq(tok, name)) return true;
    }
    return false;
}

pub fn handle(req: *Request) !void {
    const a = req.a;
    if (req.origin == .public_mcp) {
        const s_cfg = settings.load(f().store, a);
        if (!s_cfg.public_mcp_enabled) {
            return server.respondJson(req, .service_unavailable, "{\"error\":\"Public MCP bridge is disabled in DSH Fleet Settings > MCP\"}");
        }
    }
    if (req.method == .OPTIONS) return server.respond(req, .no_content, "text/plain", "");
    server.authenticate(req);
    const k = req.principal.kind;
    if (k != .admin and k != .mcp_read and k != .mcp_operate) {
        return server.respondJson(req, .unauthorized, "{\"error\":\"MCP requires Authorization: Bearer <token> (create one in fleet Settings > MCP)\"}");
    }
    if (req.method == .GET) return server.respond(req, .method_not_allowed, "text/plain", "SSE not supported; POST JSON-RPC");
    if (req.method == .DELETE) return server.respondJson(req, .ok, "{}");
    if (req.method != .POST) return server.respond(req, .method_not_allowed, "text/plain", "POST only");
    const can_write = k == .admin or k == .mcp_operate;
    const is_public = req.origin == .public_mcp;
    const allowed_tools = req.principal.allowed_tools;
    const v = std.json.parseFromSliceLeaky(Value, a, req.body, .{}) catch return server.respondJson(req, .bad_request, "{\"jsonrpc\":\"2.0\",\"id\":null,\"error\":{\"code\":-32700,\"message\":\"parse error\"}}");
    switch (v) {
        .array => |arr| {
            var jw: Jw = undefined;
            jw.init(a);
            try jw.arr();
            for (arr.items) |m| if (try one(a, m, can_write, is_public, allowed_tools, req.principal.login)) |out| try jw.raw(out);
            try jw.endArr();
            return server.respondJson(req, .ok, jw.written());
        },
        else => {
            const out = try one(a, v, can_write, is_public, allowed_tools, req.principal.login);
            if (out) |o| return server.respondJson(req, .ok, o);
            return server.respond(req, .accepted, "application/json", "");
        },
    }
}

fn reply(a: Allocator, id: ?Value, result: []const u8) ![]const u8 {
    const ids = if (id) |x| try util.stringify(a, x) else "null";
    return std.fmt.allocPrint(a, "{{\"jsonrpc\":\"2.0\",\"id\":{s},\"result\":{s}}}", .{ ids, result });
}

fn rpcError(a: Allocator, id: ?Value, code: i64, msg: []const u8) ![]const u8 {
    const ids = if (id) |x| try util.stringify(a, x) else "null";
    return std.fmt.allocPrint(a, "{{\"jsonrpc\":\"2.0\",\"id\":{s},\"error\":{{\"code\":{d},\"message\":{f}}}}}", .{ ids, code, std.json.fmt(msg, .{}) });
}

/// Tool result: one text content block.
fn textResult(a: Allocator, text: []const u8, is_error: bool) ![]const u8 {
    return std.fmt.allocPrint(a, "{{\"content\":[{{\"type\":\"text\",\"text\":{f}}}],\"isError\":{}}}", .{ std.json.fmt(text, .{}), is_error });
}

fn one(a: Allocator, m: Value, can_write: bool, is_public: bool, allowed_tools: ?[]const u8, actor: []const u8) !?[]const u8 {
    const method = util.str(m, "method") orelse return try rpcError(a, util.field(m, "id"), -32600, "invalid request");
    const id = util.field(m, "id");
    if (id == null) return null; // notification
    if (eq(method, "initialize")) {
        const pv = util.str(util.field(m, "params"), "protocolVersion") orelse "2025-06-18";
        return try reply(a, id, try std.fmt.allocPrint(a, "{{\"protocolVersion\":{f},\"capabilities\":{{\"tools\":{{\"listChanged\":false}}}},\"serverInfo\":{{\"name\":\"dsh-fleet\",\"version\":\"{s}\"}},\"instructions\":\"DSH Fleet control plane: call fleet_overview or list_providers first to discover online machines (e.g. hub-host, MacBook, workstation) and configured harnesses (dsh, antigravity, codex, claude, cursor, acp). Use start_session or delegate_task to spawn agents in a workspace or fresh git worktree, and read_session / list_delegations / read_harness_transcript to inspect results.\"}}", .{ std.json.fmt(pv, .{}), api.version }));
    }
    if (eq(method, "ping")) return try reply(a, id, "{}");
    if (eq(method, "tools/list")) {
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.key("tools");
        try jw.arr();
        for (tools) |t| {
            if (t.write and !can_write) continue;
            if (!toolPermitted(allowed_tools, t.name)) continue;
            try jw.obj();
            try jw.kStr("name", t.name);
            try jw.kStr("description", t.desc);
            try jw.kRaw("inputSchema", t.schema);
            try jw.end();
        }
        try jw.endArr();
        try jw.end();
        return try reply(a, id, jw.written());
    }
    if (eq(method, "tools/call")) {
        const params = util.field(m, "params");
        const name = util.str(params, "name") orelse return try rpcError(a, id, -32602, "missing tool name");
        const args = util.field(params, "arguments") orelse Value{ .object = .empty };
        var tool: ?Tool = null;
        for (tools) |t| if (eq(t.name, name)) {
            tool = t;
        };
        const t = tool orelse return try rpcError(a, id, -32602, "unknown tool");
        if (t.write and !can_write) return try reply(a, id, try textResult(a, "This MCP token is read-only.", true));
        if (!toolPermitted(allowed_tools, t.name)) return try reply(a, id, try textResult(a, "This tool is not permitted for this MCP token.", true));
        if (t.write or is_public) {
            f().store.audit(actor, if (is_public) "mcp.public.call" else "mcp.call", util.str(args, "machineId") orelse util.str(args, "targetMachine"), util.str(args, "sessionId"), name, util.nowMs());
        }
        const out = callTool(a, name, args, actor) catch |e| return try reply(a, id, try textResult(a, @errorName(e), true));
        return try reply(a, id, try textResult(a, out.text, out.is_error));
    }
    if (eq(method, "resources/list")) return try reply(a, id, "{\"resources\":[]}");
    if (eq(method, "prompts/list")) return try reply(a, id, "{\"prompts\":[]}");
    return try rpcError(a, id, -32601, "method not found");
}

const Out = struct { text: []const u8, is_error: bool = false };

fn req_str(args: Value, key: []const u8) ![]const u8 {
    return util.str(args, key) orelse error.MissingArgument;
}

fn callTool(a: Allocator, name: []const u8, args: Value, actor: []const u8) !Out {
    if (eq(name, "fleet_overview")) {
        var jw: Jw = undefined;
        jw.init(a);
        try f().writeState(a, &jw, actor, null);
        // Trim: drop sessions/workspaces/grok (use list_sessions).
        const v = try std.json.parseFromSliceLeaky(Value, a, jw.written(), .{});
        var o = util.obj(v) orelse return .{ .text = jw.written() };
        _ = o.orderedRemove("sessions");
        _ = o.orderedRemove("workspaces");
        _ = o.orderedRemove("grok");
        _ = o.orderedRemove("cursorRuns");
        return .{ .text = try std.json.Stringify.valueAlloc(a, Value{ .object = o }, .{ .whitespace = .indent_1 }) };
    }
    if (eq(name, "list_sessions")) {
        var jw: Jw = undefined;
        jw.init(a);
        try f().writeState(a, &jw, actor, null);
        const v = try std.json.parseFromSliceLeaky(Value, a, jw.written(), .{});
        const filt = util.str(args, "machineId");
        const running_only = util.boolean(args, "runningOnly") orelse false;
        const limit: usize = @intCast(@max(1, @min(util.int(args, "limit") orelse 50, 500)));
        var list: std.ArrayList(Value) = .empty;
        for (util.arr(v, "sessions") orelse &.{}) |s| {
            if (filt) |x| if (!eq(util.str(s, "machineId") orelse "", x)) continue;
            if (running_only and !(util.boolean(s, "running") orelse false)) continue;
            if (util.boolean(s, "archived") orelse false) continue;
            try list.append(a, s);
        }
        std.mem.sort(Value, list.items, {}, struct {
            fn lt(_: void, x: Value, y: Value) bool {
                return (util.int(x, "updatedAt") orelse 0) > (util.int(y, "updatedAt") orelse 0);
            }
        }.lt);
        var out: Jw = undefined;
        out.init(a);
        try out.arr();
        for (list.items[0..@min(limit, list.items.len)]) |s| {
            try out.obj();
            inline for (.{ "machineId", "sessionId", "title", "cwd", "updatedAt", "running", "pending", "parentSessionId" }) |key| {
                if (util.field(s, key)) |x| {
                    try out.key(key);
                    try out.value(x);
                }
            }
            try out.end();
        }
        try out.endArr();
        return .{ .text = out.written() };
    }
    if (eq(name, "read_session")) {
        const mid = try req_str(args, "machineId");
        const sid = try req_str(args, "sessionId");
        const n = @max(1, @min(util.int(args, "maxMessages") orelse 20, 100));
        // session/page needs a throughSeq at or below the durable cursor; probe with a
        // huge value and retry with the cursor the host reports back.
        var through: i64 = std.math.maxInt(i32);
        var tries: usize = 0;
        while (tries < 2) : (tries += 1) {
            const page_args = try std.fmt.allocPrint(a, "{{\"request\":{{\"address\":{{\"kind\":\"session\",\"sessionId\":{f}}},\"throughSeq\":{d},\"maxMessages\":{d}}}}}", .{ std.json.fmt(sid, .{}), through, n });
            const r = try f().call(a, mid, "session/page", page_args, 30_000);
            if (r.ok) return .{ .text = try renderTranscript(a, r.body) };
            const ev = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch return .{ .text = r.body, .is_error = true };
            const msg = util.str(ev, "message") orelse "";
            const idx = std.mem.find(u8, msg, "past cursor ") orelse return .{ .text = r.body, .is_error = true };
            through = std.fmt.parseInt(i64, std.mem.trim(u8, msg[idx + 12 ..], " ."), 10) catch return .{ .text = r.body, .is_error = true };
        }
        return .{ .text = "could not page session", .is_error = true };
    }
    if (eq(name, "search_sessions")) {
        const q = try req_str(args, "query");
        const sargs = try std.fmt.allocPrint(a, "{{\"request\":{{\"query\":{f}}}}}", .{std.json.fmt(q, .{})});
        var ids: std.ArrayList([]const u8) = .empty;
        f().lock();
        for (f().links.keys(), f().links.values()) |k, l| if (l.alive) try ids.append(a, try a.dupe(u8, k));
        f().unlock();
        var out: std.ArrayList(u8) = .empty;
        for (ids.items) |mid| {
            const r = f().call(a, mid, "session/search", sargs, 15_000) catch continue;
            if (!r.ok) continue;
            const v = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch continue;
            for (util.arr(v, "items") orelse &.{}) |it| {
                try out.print(a, "- {s} / {s}: {s}\n", .{ mid, util.str(it, "sessionId") orelse "", util.str(it, "snippet") orelse "" });
            }
        }
        return .{ .text = if (out.items.len == 0) "no matches" else out.items };
    }
    if (eq(name, "list_cursor_chats")) {
        const mid = try req_str(args, "machineId");
        const la = try std.fmt.allocPrint(a, "{{\"limit\":{d}}}", .{@max(1, @min(util.int(args, "limit") orelse 30, 200))});
        const r = try f().call(a, mid, "cursor/list", la, 30_000);
        return .{ .text = r.body, .is_error = !r.ok };
    }
    if (eq(name, "list_cursor_cloud_agents")) {
        f().lock();
        defer f().unlock();
        return .{ .text = try a.dupe(u8, f().cursor_cloud orelse (f().cursor_cloud_error orelse "[] (no Cursor API key configured)")) };
    }
    if (eq(name, "start_session")) {
        const mid = try req_str(args, "machineId");
        const cwd = try req_str(args, "cwd");
        const res = try api.createSessionOn(a, mid, cwd, util.str(args, "prompt"), util.field(args, "model"), null, util.str(args, "permission"), actor);
        return switch (res) {
            .ok => |sid| .{ .text = try std.fmt.allocPrint(a, "{{\"machineId\":{f},\"sessionId\":{f}}}", .{ std.json.fmt(mid, .{}), std.json.fmt(sid, .{}) }) },
            .failed => |msg| .{ .text = msg, .is_error = true },
        };
    }
    if (eq(name, "set_session_access")) {
        const out = try api.setPermission(a, try req_str(args, "machineId"), try req_str(args, "sessionId"), try req_str(args, "preset"), actor);
        return .{ .text = out.json, .is_error = out.http != .ok };
    }
    if (eq(name, "send_prompt")) {
        const out = try api.sendPrompt(a, try req_str(args, "machineId"), try req_str(args, "sessionId"), try req_str(args, "text"), util.str(args, "mode") orelse "queue", actor);
        return .{ .text = out.json, .is_error = out.http != .ok };
    }
    if (eq(name, "cancel_turn")) {
        const mid = try req_str(args, "machineId");
        const ca = try std.fmt.allocPrint(a, "{{\"request\":{{\"sessionId\":{f}}}}}", .{std.json.fmt(try req_str(args, "sessionId"), .{})});
        const out = try api.rpcEnvelope(a, mid, "session/cancel", ca, 15_000);
        f().store.audit(actor, "session/cancel", mid, null, ca, util.nowMs());
        return .{ .text = out.json, .is_error = out.http != .ok };
    }
    if (eq(name, "answer_interaction")) {
        const val = util.field(args, "value") orelse return error.MissingArgument;
        const outcome = try std.fmt.allocPrint(a, "{{\"kind\":\"result\",\"value\":{s}}}", .{try util.stringify(a, val)});
        follow.answer(f(), a, try req_str(args, "machineId"), try req_str(args, "eventId"), outcome, actor) catch |e| return .{ .text = @errorName(e), .is_error = true };
        return .{ .text = "answered" };
    }
	if (eq(name, "list_grok_bots")) {
		var jw: Jw = undefined;
		jw.init(a);
		try grokbot.writeDoc(a, &jw);
		return .{ .text = jw.written() };
	}
	if (eq(name, "read_grok_chat")) {
		const lim: u32 = if (util.int(args, "limit")) |n| @intCast(@max(1, @min(n, 200))) else 40;
		const r = try grokbot.chatText(a, try req_str(args, "agentId"), lim);
		return switch (r) {
			.ok => |t| .{ .text = t },
			.err => |e| .{ .text = e.message, .is_error = true },
		};
	}
	if (eq(name, "send_grok_message")) {
		const text = try req_str(args, "text");
		const agent_id = try req_str(args, "agentId");
		const r = try grokbot.sendText(a, agent_id, text);
		switch (r) {
			.ok => |b| {
				const pv = std.json.parseFromSliceLeaky(Value, a, b, .{}) catch null;
				if (util.field(pv, "refusal")) |ref| {
					const msg = util.str(ref, "message") orelse "the bot refused the message";
					return .{ .text = msg, .is_error = true };
				}
				f().store.audit(actor, "grokbot.message.send", null, agent_id, text[0..@min(text.len, 1200)], util.nowMs());
				return .{ .text = b };
			},
			.err => |e| return .{ .text = e.message, .is_error = true },
		}
	}
	if (eq(name, "dispatch_grok_task")) {
        const payload = if (util.field(args, "payload")) |p| try util.stringify(a, p) else null;
        const id = try grok.dispatch(a, try req_str(args, "botId"), try req_str(args, "prompt"), payload, null, false, actor);
        return .{ .text = try std.fmt.allocPrint(a, "dispatched task {s}", .{id}) };
    }
    if (eq(name, "run_cursor")) {
        const run_id = try follow.startCursorRun(f(), a, try req_str(args, "machineId"), .{
            .chat_id = util.str(args, "chatId"),
            .cwd = try req_str(args, "cwd"),
            .prompt = try req_str(args, "prompt"),
            .model = util.str(args, "model"),
            .mode = util.str(args, "mode"),
            .force = false,
        });
        return .{ .text = try std.fmt.allocPrint(a, "started cursor run {s}", .{run_id}) };
    }
    if (eq(name, "list_providers")) {
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try orchestrate.writeStateFields(a, &jw);
        try jw.end();
        const v = try std.json.parseFromSliceLeaky(Value, a, jw.written(), .{});
        const inst = util.field(v, "harnessInstances") orelse return .{ .text = "{}" };
        if (util.str(args, "machineId")) |mid| {
            if (util.field(inst, mid)) |m| return .{ .text = try util.stringify(a, m) };
            return .{ .text = "{}" };
        }
        return .{ .text = try util.stringify(a, inst) };
    }
    if (eq(name, "delegate_task")) {
        const out = try orchestrate.delegateTask(a, .{
            .parent_machine = util.str(args, "parentMachine") orelse "",
            .parent_session = util.str(args, "parentSession") orelse "",
            .target_machine = try req_str(args, "targetMachine"),
            .driver = util.str(args, "driver") orelse "dsh",
            .instance_id = util.str(args, "instanceId"),
            .cwd = try req_str(args, "cwd"),
            .prompt = try req_str(args, "prompt"),
            .model = util.str(args, "model"),
            .permission = util.str(args, "permission"),
            .worktree_branch = util.str(args, "worktreeBranch"),
            .worktree_base = util.str(args, "worktreeBase"),
            .wake_parent = util.boolean(args, "wakeParent") orelse true,
        }, actor);
        return .{ .text = try std.fmt.allocPrint(a, "{{\"id\":{f},\"childSession\":{f},\"driver\":{f},\"instanceId\":{f},\"cwd\":{f}}}", .{ std.json.fmt(out.id, .{}), std.json.fmt(out.child_session, .{}), std.json.fmt(out.driver, .{}), std.json.fmt(out.instance_id, .{}), std.json.fmt(out.cwd, .{}) }) };
    }
    if (eq(name, "list_delegations")) {
        const lim = @max(1, @min(util.int(args, "limit") orelse 30, 100));
        var jw: Jw = undefined;
        jw.init(a);
        try f().store.delegationsJson(a, &jw, lim);
        return .{ .text = jw.written() };
    }
    if (eq(name, "cancel_delegation")) {
        const did = try req_str(args, "id");
        const rows = try f().store.listDelegations(a, 100);
        for (rows) |r| if (eq(r.id, did)) {
            if (r.child_session) |cs| {
                if (eq(r.child_driver, "dsh")) {
                    const pa = try std.fmt.allocPrint(a, "{{\"request\":{{\"sessionId\":{f}}}}}", .{std.json.fmt(cs, .{})});
                    _ = f().call(a, r.child_machine, "session/cancel", pa, 15_000) catch {};
                } else {
                    const pa = try std.fmt.allocPrint(a, "{{\"runId\":{f}}}", .{std.json.fmt(cs, .{})});
                    _ = f().call(a, r.child_machine, "harness/cancel", pa, 15_000) catch {};
                }
            }
            f().store.finishDelegation(did, "cancelled", null, "cancelled via mcp", util.nowMs());
            return .{ .text = "cancelled" };
        };
        return .{ .text = "unknown delegation", .is_error = true };
    }
    if (eq(name, "poll_events")) {
        const since = util.int(args, "since") orelse 0;
        const lim = @max(1, @min(util.int(args, "limit") orelse 50, 200));
        var jw: Jw = undefined;
        jw.init(a);
        try f().store.eventsSinceJson(&jw, since, lim);
        return .{ .text = jw.written() };
    }
    if (eq(name, "read_harness_transcript")) {
        const mid = try req_str(args, "machineId");
        const iid = try req_str(args, "instanceId");
        const tid = try req_str(args, "threadId");
        const body_args = try std.fmt.allocPrint(a, "{{\"instanceId\":{f},\"threadId\":{f}}}", .{ std.json.fmt(iid, .{}), std.json.fmt(tid, .{}) });
        const r = try f().call(a, mid, "harness/transcript", body_args, 30_000);
        if (!r.ok) return .{ .text = r.body, .is_error = true };
        return .{ .text = if (r.body.len > 60_000) r.body[r.body.len - 60_000 ..] else r.body };
    }
    if (eq(name, "list_schedules")) {
        var jw: Jw = undefined;
        jw.init(a);
        try f().store.schedulesJson(a, &jw);
        return .{ .text = jw.written() };
    }
    return error.UnknownTool;
}

/// Render a session/page value as readable text.
fn renderTranscript(a: Allocator, page_json: []const u8) ![]const u8 {
    const v = try std.json.parseFromSliceLeaky(Value, a, page_json, .{});
    var out: std.ArrayList(u8) = .empty;
    for (util.arr(v, "records") orelse &.{}) |rec| {
        const ev = util.field(rec, "event") orelse continue;
        const t = util.str(ev, "type") orelse continue;
        const data = util.field(ev, "data");
        if (eq(t, "user/message")) {
            if (util.str(util.field(data, "source"), "kind")) |k| if (!eq(k, "user")) continue;
            for (util.arr(data, "content") orelse &.{}) |c| if (util.str(c, "text")) |txt| {
                if (std.mem.startsWith(u8, txt, "Current runtime context")) continue;
                try out.print(a, "USER: {s}\n\n", .{txt});
            };
        } else if (eq(t, "assistant/message")) {
            for (util.arr(util.field(data, "message"), "content") orelse &.{}) |c| {
                const ct = util.str(c, "type") orelse "";
                if (eq(ct, "text")) try out.print(a, "ASSISTANT: {s}\n\n", .{util.str(c, "text") orelse ""}) else if (eq(ct, "tool-call")) try out.print(a, "  [tool call: {s}]\n", .{util.str(c, "name") orelse "?"});
            }
        } else if (eq(t, "turn/end")) {
            try out.appendSlice(a, "---\n");
        }
    }
    if (out.items.len > 60_000) return out.items[out.items.len - 60_000 ..];
    return if (out.items.len == 0) "(no messages)" else out.items;
}

test "toolPermitted enforces optional allowlist" {
    try std.testing.expect(toolPermitted(null, "delegate_task"));
    try std.testing.expect(toolPermitted("", "delegate_task"));
    try std.testing.expect(toolPermitted("*", "delegate_task"));
    try std.testing.expect(toolPermitted("fleet_overview, delegate_task, list_sessions", "delegate_task"));
    try std.testing.expect(toolPermitted("fleet_overview,delegate_task", "fleet_overview"));
    try std.testing.expect(!toolPermitted("fleet_overview, delegate_task", "set_session_access"));
}