//! REST API router (/api/v1), enrollment/install endpoints, Grok callbacks, and MCP.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const server = @import("server.zig");
const fleet_mod = @import("fleet.zig");
const agents = @import("agents.zig");
const follow = @import("follow.zig");
const settings = @import("settings.zig");
const grok = @import("grok.zig");
const grokbot = @import("grokbot.zig");
const cloud = @import("cursor_cloud.zig");
const mcp = @import("mcp.zig");
const net = @import("net.zig");
const repos = @import("repos.zig");
const clickup = @import("clickup.zig");
const pricing = @import("pricing.zig");
const spotify = @import("spotify.zig");
const youtube = @import("youtube.zig");
const twitter = @import("twitter.zig");
const preview = @import("preview.zig");
const orchestrate = @import("orchestrate.zig");
const Request = server.Request;
const Fleet = fleet_mod.Fleet;
const Jw = util.Jw;
const Value = util.Value;

pub const version = "0.10.0";

// Remote endpoints the hub will pass through. The agent enforces its own copy too.
const read_calls = [_][]const u8{
    "session/list",  "session/search", "session/modelCatalog", "session/page", "session/attachment",
    "skills/list",   "directoryPicker/list", "cursor/status", "cursor/list", "cursor/transcript",
    "cursor/models", "cursor/ide",   "subagents/list", "commands/list", "goals/get", "agentPresets/list",
    "workspaceFiles/list", "workspaceFiles/read", "workspaceFiles/readBytes", "workspaceFiles/stat",
    "git/diff", "git/log", "term/list", "preview/ports",
    "harness/instances", "harness/list", "harness/transcript", "harness/models", "harness/quota", "harness/authStatus",
    "mcp/list",
};
const write_calls = [_][]const u8{
    "session/create",   "session/selectModel", "session/rename",          "session/fork",        "session/prompt",
    "session/updateQueue", "session/cancel",   "workspace/create",        "workspace/rename",    "workspace/archiveSession",
    "workspace/insertSessionBefore", "workspace/insertBefore", "directoryPicker/createDirectory",
    "subagents/prompt", "subagents/interruptByParent", "commands/execute",
    "goals/create", "goals/edit", "goals/pause", "goals/resume", "goals/complete", "goals/clear",
    "agentPresets/select",
    "git/stage", "git/commit", "git/push", "git/pull", "git/worktreeRemove",
    "term/create", "term/close", "term/input", "term/resize",
    "harness/saveInstance", "harness/deleteInstance", "harness/install", "harness/authStart", "harness/authSubmit", "harness/authCancel", "harness/cancel", "harness/answer",
    "mcp/save", "mcp/delete", "mcp/toggle", "mcp/connectFleet",
};

/// Writes that are keystrokes or window sizes: allowed, but never audited.
const unaudited_writes = [_][]const u8{ "term/input", "term/resize" };

fn inList(list: []const []const u8, s: []const u8) bool {
    for (list) |x| if (std.mem.eql(u8, x, s)) return true;
    return false;
}

pub fn isWriteCall(m: []const u8) bool {
    return inList(&write_calls, m);
}
pub fn isAllowedCall(m: []const u8) bool {
    return inList(&read_calls, m) or inList(&write_calls, m);
}

fn f() *Fleet {
    return server.fleet;
}

fn segments(a: Allocator, path: []const u8) ![][]const u8 {
    var out: std.ArrayList([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, path, '/');
    while (it.next()) |s| if (s.len > 0) try out.append(a, s);
    return out.toOwnedSlice(a);
}

/// ids from URLs: conservative charset.
fn validId(s: []const u8) bool {
    if (s.len == 0 or s.len > 160) return false;
    for (s) |ch| switch (ch) {
        'a'...'z', 'A'...'Z', '0'...'9', '-', '_', '.', ':' => {},
        else => return false,
    };
    return true;
}

fn body(req: *Request) ?Value {
    if (req.body.len == 0) return null;
    return std.json.parseFromSliceLeaky(Value, req.a, req.body, .{ .max_value_len = std.math.maxInt(u32) }) catch null;
}

fn eq(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}

pub fn route(req: *Request) !void {
    const p = req.path;
    if (eq(p, "/healthz")) return server.respondJson(req, .ok, "{\"ok\":true}");
    if (std.mem.startsWith(u8, p, "/install/")) return install(req);
    if (std.mem.startsWith(u8, p, "/hooks/grok/")) return grok.callback(req);
    if (eq(p, "/mcp")) return mcp.handle(req);
    if (std.mem.startsWith(u8, p, "/preview/")) return preview.handle(req);
    if (std.mem.startsWith(u8, p, "/api/")) return apiRoute(req);
    if (req.method != .GET and req.method != .HEAD) return server.respond(req, .method_not_allowed, "text/plain", "method not allowed");
    // The UI shell itself is public (no data); every data call is authenticated.
    return server.serveStatic(req);
}

// ---------------------------------------------------------------- /api/v1

fn apiRoute(req: *Request) !void {
    server.authenticate(req);
    const k = req.principal.kind;
    // Prices are public data: MCP tokens (read or operate) may read them too.
    if ((k == .mcp_read or k == .mcp_operate) and (req.method == .GET or req.method == .HEAD) and eq(req.path, "/api/v1/pricing"))
        return pricingApi(req, &.{}, req.principal.login);
    if (k != .user and k != .admin) {
        if (req.origin == .tcp and k == .none)
            return server.respondError(req, .unauthorized, "auth/required", "use the tailnet URL (identity via tailscale serve) or an admin bearer token");
        if (req.origin == .tsproxy and req.header("tailscale-user-login") == null)
            return server.respondError(req, .unauthorized, "auth/no-identity", "tailscale serve sent no identity: requests from tagged devices (servers) carry none; open the fleet from a user device or use a bearer token");
        if (req.header("tailscale-user-login")) |l| {
            const msg = try std.fmt.allocPrint(req.a, "{s} is not in allowedLogins", .{l});
            return server.respondError(req, .forbidden, "auth/not-allowed", msg);
        }
        return server.respondError(req, .unauthorized, "auth/required", "not allowed");
    }
    if (k == .user and req.method != .GET and req.method != .HEAD) {
        const xf = req.header("x-fleet-request") orelse "";
        if (!eq(xf, "1") or !server.sameOrigin(req)) return server.respondError(req, .forbidden, "auth/csrf", "missing X-Fleet-Request header or cross-origin request");
    }
    const seg = try segments(req.a, req.path);
    if (seg.len < 3 or !eq(seg[1], "v1")) return server.respondError(req, .not_found, "not-found", "unknown endpoint");
    const s = seg[2..];
    const m = req.method;
    const actor = req.principal.login;

    if (eq(s[0], "state") and m == .GET) {
        var jw: Jw = undefined;
        jw.init(req.a);
        try f().writeState(req.a, &jw, actor, null);
        return server.respondJson(req, .ok, jw.written());
    }
    if (eq(s[0], "me") and m == .GET) {
        const b = try std.fmt.allocPrint(req.a, "{{\"login\":{f},\"kind\":\"{s}\"}}", .{ std.json.fmt(actor, .{}), @tagName(k) });
        return server.respondJson(req, .ok, b);
    }
    if (eq(s[0], "seen") and s.len == 1 and m == .POST) return seenApi(req, actor);
    if (eq(s[0], "prefs") and s.len == 1) return prefsApi(req, actor);
    if (eq(s[0], "harness")) return orchestrate.harnessApi(req, s[1..], actor);
    if (eq(s[0], "delegations")) return orchestrate.delegationsApi(req, s[1..], actor);
    if (eq(s[0], "schedules")) return orchestrate.schedulesApi(req, s[1..], actor);
    if (eq(s[0], "events") and s.len == 1 and m == .GET) return orchestrate.eventsApi(req);
    if (eq(s[0], "search") and m == .GET) return search(req);
    if (eq(s[0], "sessions") and s.len == 1 and m == .POST) return createSession(req, actor);
    if (eq(s[0], "machines")) return machines(req, s[1..], actor);
    if (eq(s[0], "grok")) return grok.api(req, s[1..], actor);
    if (eq(s[0], "grokbot")) return grokbot.api(req, s[1..], actor);
    if (eq(s[0], "spotify")) return spotify.api(req, s[1..], actor);
    if (eq(s[0], "youtube")) return youtube.api(req, s[1..], actor);
    if (eq(s[0], "twitter")) return twitter.api(req, s[1..], actor);
    if (eq(s[0], "github")) return repos.githubApi(req, s[1..], actor);
    if (eq(s[0], "repos")) return repos.reposApi(req, s[1..]);
    if (eq(s[0], "clickup")) return clickup.api(req, s[1..], actor);
    if (eq(s[0], "cursor")) {
        if (s.len >= 2 and eq(s[1], "cloud")) return cloud.api(req, s[2..], actor);
        if (s.len == 2 and eq(s[1], "runs") and m == .GET) return listCursorRuns(req);
    }
    if (eq(s[0], "mcp")) return mcpApi(req, s[1..], actor);
    if (eq(s[0], "settings")) return settingsApi(req, actor);
    if (eq(s[0], "pricing")) return pricingApi(req, s[1..], actor);
    if (eq(s[0], "audit") and m == .GET) {
        const lim = if (util.queryParam(req.query, "limit")) |x| std.fmt.parseInt(i64, x, 10) catch 200 else 200;
        var jw: Jw = undefined;
        jw.init(req.a);
        try f().store.auditJson(&jw, @max(1, @min(lim, 2000)));
        return server.respondJson(req, .ok, jw.written());
    }
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

// ---------------------------------------------------------------- read state

/// POST /api/v1/seen {items:[{machineId,sessionId,at}], epoch?}: record that this login has
/// read these sessions (max-merged), and tell the login's other devices.
fn seenApi(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const raw = util.arr(v, "items") orelse &.{};
    if (raw.len > 5000) return server.respondError(req, .bad_request, "bad-request", "at most 5000 items per request");
    const now = util.nowMs();
    var items: std.ArrayList(@import("store.zig").Store.SeenItem) = .empty;
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("t", "seen");
    try jw.kStr("login", actor);
    try jw.key("items");
    try jw.obj();
    var kb: [400]u8 = undefined;
    for (raw) |it| {
        const mid = util.str(it, "machineId") orelse continue;
        const sid = util.str(it, "sessionId") orelse continue;
        if (!validId(mid) or !validId(sid)) continue;
        var at = util.int(it, "at") orelse now;
        if (at > now + 60_000) at = now;
        if (at <= 0) continue;
        try items.append(a, .{ .machine_id = mid, .session_id = sid, .at = at });
        try jw.kInt(std.fmt.bufPrint(&kb, "{s}|{s}", .{ mid, sid }) catch continue, at);
    }
    try jw.end();
    const epoch = f().store.seenEpoch(a, actor, util.int(v, "epoch"));
    try jw.kInt("seenEpoch", epoch);
    try jw.end();
    if (items.items.len > 0) {
        f().store.markSeen(actor, items.items) catch return server.respondError(req, .internal_server_error, "seen/store", "could not save read state");
    }
    f().broadcastTo(actor, jw.written());
    return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"count\":{d},\"seenEpoch\":{d}}}", .{ items.items.len, epoch }));
}

// ---------------------------------------------------------------- synced UI prefs (sidechats, pins, templates)

fn prefsApi(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const key = try std.fmt.allocPrint(a, "prefs:{s}", .{actor});
    if (req.method == .GET) {
        const raw = (f().store.kvGet(a, key) catch null) orelse "{}";
        return server.respondJson(req, .ok, raw);
    }
    if (req.method == .PUT or req.method == .POST) {
        if (req.body.len == 0 or req.body.len > 256 * 1024) return server.respondError(req, .bad_request, "bad-request", "JSON object up to 256 KB required");
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "invalid JSON body");
        if (v != .object) return server.respondError(req, .bad_request, "bad-request", "JSON object required");
        const norm = try util.stringify(a, v);
        f().store.kvSet(key, norm) catch return server.respondError(req, .internal_server_error, "prefs/store", "could not save preferences");
        const msg = try std.fmt.allocPrint(a, "{{\"t\":\"prefs\",\"login\":{f},\"prefs\":{s}}}", .{ std.json.fmt(actor, .{}), norm });
        f().broadcastTo(actor, msg);
        return server.respondJson(req, .ok, norm);
    }
    return server.respondError(req, .method_not_allowed, "method", "method not allowed");
}

// ---------------------------------------------------------------- passthrough

pub const RpcOutcome = struct { http: std.http.Status, json: []const u8 };

/// Call an endpoint on a machine and build the standard {ok,value|error} envelope.
pub fn rpcEnvelope(a: Allocator, machine_id: []const u8, method: []const u8, args: []const u8, timeout_ms: i64) !RpcOutcome {
    const r = f().call(a, machine_id, method, args, timeout_ms) catch |e| switch (e) {
        error.Offline => return .{ .http = .bad_gateway, .json = "{\"ok\":false,\"error\":{\"code\":\"fleet/offline\",\"message\":\"machine is offline\"}}" },
        error.Timeout => return .{ .http = .gateway_timeout, .json = "{\"ok\":false,\"error\":{\"code\":\"fleet/timeout\",\"message\":\"machine did not answer in time\"}}" },
        else => return e,
    };
    if (r.ok) return .{ .http = .ok, .json = try std.fmt.allocPrint(a, "{{\"ok\":true,\"value\":{s}}}", .{r.body}) };
    const st: std.http.Status = if (r.status == 403) .forbidden else .ok;
    return .{ .http = st, .json = try std.fmt.allocPrint(a, "{{\"ok\":false,\"error\":{s}}}", .{r.body}) };
}

fn machineReadOnly(a: Allocator, id: []const u8) bool {
    const rows = f().store.listMachines(a) catch return false;
    for (rows) |r| if (eq(r.id, id)) return r.read_only;
    return false;
}

fn machineExists(a: Allocator, id: []const u8) bool {
    const rows = f().store.listMachines(a) catch return false;
    for (rows) |r| if (eq(r.id, id)) return true;
    return false;
}

fn machines(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    const m = req.method;
    if (s.len == 0) {
        if (m == .GET) {
            const rows = try f().store.listMachines(a);
            var jw: Jw = undefined;
            jw.init(a);
            f().lock();
            defer f().unlock();
            try jw.arr();
            for (rows) |r| try f().writeMachine(&jw, r);
            try jw.endArr();
            return server.respondJson(req, .ok, jw.written());
        }
        if (m == .POST) return createMachine(req, actor);
        return server.respondError(req, .method_not_allowed, "method", "method not allowed");
    }
    if (eq(s[0], "order") and s.len == 1 and (m == .PUT or m == .POST)) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const ids_v = util.arr(v, "ids") orelse return server.respondError(req, .bad_request, "bad-request", "ids array required");
        var ids: std.ArrayList([]const u8) = .empty;
        for (ids_v) |x| switch (x) {
            .string => |id| if (validId(id)) try ids.append(a, id),
            else => {},
        };
        try f().store.setMachineOrder(ids.items);
        f().store.audit(actor, "machine.order", null, null, req.body[0..@min(req.body.len, 800)], util.nowMs());
        for (ids.items) |id| agents.publishMachine(f(), id);
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    const mid = s[0];
    if (!validId(mid)) return server.respondError(req, .bad_request, "bad-id", "bad machine id");
    if (!machineExists(a, mid)) return server.respondError(req, .not_found, "not-found", "unknown machine");
    if (s.len == 1) {
        if (m == .PATCH) return patchMachine(req, mid, actor);
        if (m == .DELETE) {
            try f().store.deleteMachine(mid);
            // Kick a live agent off (its token no longer exists, so it cannot rejoin).
            // A dead link's stream is already closed and must not be touched.
            f().lock();
            const link = f().links.get(mid);
            const live = if (link) |l| l.alive and !l.thread_done else false;
            if (live) {
                link.?.conn.markClosed();
                link.?.stream.shutdown(util.io, .both) catch {};
            }
            f().unlock();
            agents.forgetMachine(f(), mid);
            repos.forget(mid);
            f().store.audit(actor, "machine.delete", mid, null, null, util.nowMs());
            const msg = try std.fmt.allocPrint(a, "{{\"t\":\"machine-remove\",\"machineId\":{f}}}", .{std.json.fmt(mid, .{})});
            f().broadcast(msg);
            return server.respondJson(req, .ok, "{\"ok\":true}");
        }
        return server.respondError(req, .method_not_allowed, "method", "method not allowed");
    }
    const sub = s[1];
    if (eq(sub, "update") and m == .POST) {
        return switch (agents.pushUpdate(f(), mid, false)) {
            .ok => server.respondJson(req, .ok, "{\"ok\":true,\"mode\":\"hot\"}"),
            .offline => server.respondError(req, .bad_gateway, "fleet/offline", "machine is offline"),
            .unsupported => server.respondError(req, .conflict, "agent/needs-bootstrap", "this agent predates hot updates; install the current agent once, then updates are automatic"),
            .failed => server.respondError(req, .internal_server_error, "agent/update-failed", "could not ship the update to this agent"),
        };
    }
    if (eq(sub, "enroll") and m == .POST) return reenroll(req, mid, actor);
    if (eq(sub, "git") and s.len == 3 and eq(s[2], "fetch") and m == .POST) {
        if (machineReadOnly(a, mid)) return server.respondError(req, .forbidden, "fleet/read-only", "machine is read-only");
        return repos.fetchOn(req, mid, actor);
    }
    if (eq(sub, "git") and s.len == 3 and eq(s[2], "worktree") and m == .POST) {
        if (machineReadOnly(a, mid)) return server.respondError(req, .forbidden, "fleet/read-only", "machine is read-only");
        return repos.worktreeOn(req, mid, actor);
    }
    if (eq(sub, "harness")) {
        if (m != .GET and machineReadOnly(a, mid)) return server.respondError(req, .forbidden, "fleet/read-only", "machine is read-only");
        return orchestrate.machineHarnessApi(req, mid, s[2..], actor);
    }
    if (eq(sub, "rpc") and m == .POST and s.len == 4) {
        const method = try std.fmt.allocPrint(a, "{s}/{s}", .{ s[2], s[3] });
        if (!isAllowedCall(method)) return server.respondError(req, .forbidden, "fleet/forbidden", "endpoint is not allowed through the fleet");
        if (isWriteCall(method) and machineReadOnly(a, mid)) return server.respondError(req, .forbidden, "fleet/read-only", "machine is read-only");
        const args = if (req.body.len > 0) std.mem.trim(u8, req.body, " \r\n\t") else "{}";
        if (args.len == 0 or args[0] != '{') return server.respondError(req, .bad_request, "bad-request", "body must be the Remote args object");
        const timeout: i64 = if (eq(method, "cursor/models") or eq(method, "cursor/status") or std.mem.startsWith(u8, method, "git/")) 120_000 else 30_000;
        const out = try rpcEnvelope(a, mid, method, args, timeout);
        if (isWriteCall(method) and !inList(&unaudited_writes, method)) {
            const sid_opt = sessionIdOf(a, args);
            f().store.audit(actor, method, mid, sid_opt, args[0..@min(args.len, 1500)], util.nowMs());
            if (eq(method, "session/rename") and out.http == .ok) {
                if (sid_opt) |sid| {
                    if (std.json.parseFromSliceLeaky(Value, a, out.json, .{}) catch null) |rv| {
                        if (util.boolean(rv, "ok") orelse false) {
                            if (util.str(util.field(rv, "value"), "title")) |new_t| {
                                agents.setSessionTitle(f(), mid, sid, new_t);
                            }
                        }
                    }
                }
                refreshListFor(mid);
            }
            if (eq(method, "session/create") or eq(method, "session/fork") or eq(method, "workspace/archiveSession")) refreshListFor(mid);
            if (std.mem.startsWith(u8, method, "git/")) {
                repos.pokeScan();
                repos.pokeGithub();
            }
        }
        return server.respondJson(req, out.http, out.json);
    }
    if (eq(sub, "interactions") and m == .POST and s.len == 3) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        var outcome: []const u8 = undefined;
        if (util.boolean(v, "next") orelse false) {
            outcome = "{\"kind\":\"next\"}";
        } else {
            const val = util.field(v, "value") orelse return server.respondError(req, .bad_request, "bad-request", "value or next required");
            outcome = try std.fmt.allocPrint(a, "{{\"kind\":\"result\",\"value\":{s}}}", .{try util.stringify(a, val)});
        }
        follow.answer(f(), a, mid, s[2], outcome, actor) catch |e| switch (e) {
            error.NotFound => return server.respondError(req, .not_found, "interaction/not-found", "already answered or unknown"),
            error.Offline => return server.respondError(req, .bad_gateway, "fleet/offline", "machine is offline"),
            else => return server.respondError(req, .bad_request, "interaction/rejected", "the host rejected the answer"),
        };
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    if (eq(sub, "sessions") and s.len == 4 and eq(s[3], "permission") and m == .POST) {
        if (machineReadOnly(a, mid)) return server.respondError(req, .forbidden, "fleet/read-only", "machine is read-only");
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const preset = util.str(v, "preset") orelse return server.respondError(req, .bad_request, "bad-request", "preset required");
        if (!validPreset(preset)) return server.respondError(req, .bad_request, "bad-request", "bad preset name");
        const out = try setPermission(a, mid, s[2], preset, actor);
        return server.respondJson(req, out.http, out.json);
    }
    if (eq(sub, "permission") and s.len == 2 and m == .POST) {
        // Bulk: one preset for many sessions on this machine, applied in order.
        if (machineReadOnly(a, mid)) return server.respondError(req, .forbidden, "fleet/read-only", "machine is read-only");
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const preset = util.str(v, "preset") orelse return server.respondError(req, .bad_request, "bad-request", "preset required");
        if (!validPreset(preset)) return server.respondError(req, .bad_request, "bad-request", "bad preset name");
        const ids = util.arr(v, "sessionIds") orelse return server.respondError(req, .bad_request, "bad-request", "sessionIds required");
        if (ids.len > 500) return server.respondError(req, .bad_request, "bad-request", "at most 500 sessions per request");
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.key("results");
        try jw.arr();
        var ok_n: i64 = 0;
        for (ids) |x| {
            const sid = switch (x) {
                .string => |y| y,
                else => continue,
            };
            if (!validId(sid)) continue;
            const out = try setPermission(a, mid, sid, preset, actor);
            const good = out.http == .ok;
            if (good) ok_n += 1;
            try jw.obj();
            try jw.kStr("sessionId", sid);
            try jw.kBool("ok", good);
            try jw.kRaw("response", out.json);
            try jw.end();
        }
        try jw.endArr();
        try jw.kInt("changed", ok_n);
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }
    if (eq(sub, "sessions") and s.len == 4 and eq(s[3], "prompt") and m == .POST) {
        if (machineReadOnly(a, mid)) return server.respondError(req, .forbidden, "fleet/read-only", "machine is read-only");
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const images = util.arr(v, "images");
        const text = util.str(v, "text") orelse if (images != null) "" else return server.respondError(req, .bad_request, "bad-request", "text required");
        const mode = util.str(v, "mode") orelse "queue";
        const out = try sendPromptContent(a, mid, s[2], text, images, mode, actor);
        return server.respondJson(req, out.http, out.json);
    }
    if (eq(sub, "cursor") and s.len >= 3 and eq(s[2], "runs")) {
        if (s.len == 3 and m == .POST) {
            if (machineReadOnly(a, mid)) return server.respondError(req, .forbidden, "fleet/read-only", "machine is read-only");
            const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
            const prompt = util.str(v, "prompt") orelse return server.respondError(req, .bad_request, "bad-request", "prompt required");
            const cwd = util.str(v, "cwd") orelse return server.respondError(req, .bad_request, "bad-request", "cwd required");
            const run_id = follow.startCursorRun(f(), a, mid, .{
                .chat_id = util.str(v, "chatId"),
                .cwd = cwd,
                .prompt = prompt,
                .model = util.str(v, "model"),
                .mode = util.str(v, "mode"),
                .force = util.boolean(v, "force") orelse false,
            }) catch return server.respondError(req, .bad_gateway, "fleet/offline", "machine is offline");
            f().store.audit(actor, "cursor.run", mid, util.str(v, "chatId"), prompt[0..@min(prompt.len, 1500)], util.nowMs());
            return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"runId\":{f}}}", .{std.json.fmt(run_id, .{})}));
        }
        if (s.len == 5 and eq(s[4], "cancel") and m == .POST) {
            follow.cancelCursorRun(f(), a, mid, s[3]) catch return server.respondError(req, .not_found, "not-found", "unknown run");
            f().store.audit(actor, "cursor.cancel", mid, null, s[3], util.nowMs());
            return server.respondJson(req, .ok, "{\"ok\":true}");
        }
    }
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

fn sessionIdOf(a: Allocator, args: []const u8) ?[]const u8 {
    const v = std.json.parseFromSliceLeaky(Value, a, args, .{}) catch return null;
    return util.str(util.field(v, "request"), "sessionId");
}

fn refreshListFor(mid: []const u8) void {
    f().lock();
    const l = f().linkLocked(mid);
    f().unlock();
    if (l) |x| agents.refreshList(f(), x);
}

fn validPreset(p: []const u8) bool {
    if (p.len == 0 or p.len > 64) return false;
    for (p) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_' or ch == '.')) return false;
    return true;
}

/// Switch one session's permission preset (sandbox mode + approval policy) through the
/// host's own /permission command, exactly as typed in the host UI. The host validates
/// the preset name against its preset table; the session's permissions projection
/// updates through the normal control stream.
pub fn setPermission(a: Allocator, mid: []const u8, sid: []const u8, preset: []const u8, actor: []const u8) !RpcOutcome {
    const line = try std.fmt.allocPrint(a, "/permission {s}", .{preset});
    const args = try std.fmt.allocPrint(a, "{{\"agentId\":{f},\"line\":{f},\"submittedAttachments\":[]}}", .{ std.json.fmt(sid, .{}), std.json.fmt(line, .{}) });
    var out = try rpcEnvelope(a, mid, "commands/execute", args, 30_000);
    // A command the host rejects ("unknown preset") is still HTTP 200 from the host; surface it.
    if (out.http == .ok) {
        const pv = std.json.parseFromSliceLeaky(Value, a, out.json, .{}) catch null;
        const res = util.field(util.field(pv, "value"), "result");
        if (util.str(res, "kind")) |k| if (eq(k, "error")) {
            out = .{ .http = .bad_request, .json = try std.fmt.allocPrint(a, "{{\"ok\":false,\"error\":{{\"code\":\"permission/rejected\",\"message\":{f}}}}}", .{std.json.fmt(util.str(res, "text") orelse "the host rejected this preset", .{})}) };
        };
        if (util.field(pv, "value")) |val| if (val == .null) {
            out = .{ .http = .bad_request, .json = "{\"ok\":false,\"error\":{\"code\":\"permission/unsupported\",\"message\":\"this host has no /permission command\"}}" };
        };
    }
    f().store.audit(actor, "session.permission", mid, sid, preset, util.nowMs());
    return out;
}

pub fn sendPrompt(a: Allocator, mid: []const u8, sid: []const u8, text: []const u8, mode: []const u8, actor: []const u8) !RpcOutcome {
    return sendPromptContent(a, mid, sid, text, null, mode, actor);
}

/// Most images one prompt may carry (the host's own default is 20).
pub const max_prompt_images = 20;

/// Image types the host admits on session/prompt (its PromptContentPart ImageMediaType).
pub fn isPromptImageType(mt: []const u8) bool {
    for ([_][]const u8{ "image/png", "image/jpeg", "image/webp", "image/gif" }) |x| if (eq(x, mt)) return true;
    return false;
}

fn promptError(a: Allocator, code: []const u8, message: []const u8) !RpcOutcome {
    return .{ .http = .bad_request, .json = try std.fmt.allocPrint(a, "{{\"ok\":false,\"error\":{{\"code\":{f},\"message\":{f}}}}}", .{ std.json.fmt(code, .{}), std.json.fmt(message, .{}) }) };
}

/// Send a prompt with optional images ({mediaType, data: base64, name?}). The host promotes
/// the bytes to durable attachments; images come first, as the DSH web composer sends them.
pub fn sendPromptContent(a: Allocator, mid: []const u8, sid: []const u8, text: []const u8, images: ?[]const Value, mode: []const u8, actor: []const u8) !RpcOutcome {
    const imgs: []const Value = images orelse &.{};
    const has_text = std.mem.trim(u8, text, " \r\n\t").len > 0;
    if (!has_text and imgs.len == 0) return .{ .http = .bad_request, .json = "{\"ok\":false,\"error\":{\"code\":\"bad-request\",\"message\":\"empty prompt\"}}" };
    if (imgs.len > max_prompt_images) return promptError(a, "bad-request", "too many images in one prompt");
    for (imgs) |im| {
        const mt = util.str(im, "mediaType") orelse return promptError(a, "bad-request", "image mediaType required");
        if (!isPromptImageType(mt)) return promptError(a, "image/unsupported-type", "only PNG, JPEG, WebP and GIF images are supported");
        const d = util.str(im, "data") orelse return promptError(a, "bad-request", "image data (base64) required");
        if (d.len == 0) return promptError(a, "bad-request", "empty image data");
    }
    const md = if (eq(mode, "steer")) "steer" else "queue";
    const rid = try util.randomHex(a, 12);
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("request");
    try jw.obj();
    try jw.kStr("requestId", try std.fmt.allocPrint(a, "fleet-{s}", .{rid}));
    try jw.kStr("sessionId", sid);
    try jw.kStr("mode", md);
    try jw.key("content");
    try jw.arr();
    for (imgs) |im| {
        try jw.obj();
        try jw.kStr("type", "image");
        try jw.kStr("mediaType", util.str(im, "mediaType").?);
        try jw.kStr("data", util.str(im, "data").?);
        if (util.str(im, "name")) |n| if (n.len > 0) try jw.kStr("name", n[0..@min(n.len, 200)]);
        try jw.end();
    }
    if (has_text) {
        try jw.obj();
        try jw.kStr("type", "text");
        try jw.kStr("text", text);
        try jw.end();
    }
    try jw.endArr();
    try jw.end();
    try jw.end();
    const out = try rpcEnvelope(a, mid, "session/prompt", jw.written(), if (imgs.len > 0) 120_000 else 60_000);
    const detail = if (imgs.len > 0)
        try std.fmt.allocPrint(a, "[{d} image{s}] {s}", .{ imgs.len, if (imgs.len == 1) "" else "s", text[0..@min(text.len, 1400)] })
    else
        text[0..@min(text.len, 1500)];
    f().store.audit(actor, "session/prompt", mid, sid, detail, util.nowMs());
    return out;
}

// ---------------------------------------------------------------- sessions

fn createSession(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const mid = util.str(v, "machineId") orelse return server.respondError(req, .bad_request, "bad-request", "machineId required");
    const cwd = util.str(v, "cwd") orelse return server.respondError(req, .bad_request, "bad-request", "cwd required");
    if (!validId(mid) or !machineExists(a, mid)) return server.respondError(req, .not_found, "not-found", "unknown machine");
    if (machineReadOnly(a, mid)) return server.respondError(req, .forbidden, "fleet/read-only", "machine is read-only");
    const perm = util.str(v, "permission");
    if (perm) |pp| if (!validPreset(pp)) return server.respondError(req, .bad_request, "bad-request", "bad permission preset name");
    const res = createSessionOn(a, mid, cwd, util.str(v, "prompt"), util.field(v, "model"), util.str(v, "agentPreset"), perm, actor) catch |e| {
        return server.respondError(req, .bad_gateway, "session/create-failed", @errorName(e));
    };
    switch (res) {
        .ok => |sid| return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"machineId\":{f},\"sessionId\":{f}}}", .{ std.json.fmt(mid, .{}), std.json.fmt(sid, .{}) })),
        .failed => |msg| return server.respondJson(req, .bad_gateway, msg),
    }
}

pub const CreateResult = union(enum) { ok: []const u8, failed: []const u8 };

pub fn createSessionOn(a: Allocator, mid: []const u8, cwd: []const u8, prompt: ?[]const u8, model: ?Value, preset: ?[]const u8, permission: ?[]const u8, actor: []const u8) !CreateResult {
    // 1. workspace (so the session shows under it in every UI)
    var wid: ?[]const u8 = null;
    {
        const args = try std.fmt.allocPrint(a, "{{\"request\":{{\"path\":{f}}}}}", .{std.json.fmt(cwd, .{})});
        const r = try f().call(a, mid, "workspace/create", args, 30_000);
        if (!r.ok) return .{ .failed = try std.fmt.allocPrint(a, "{{\"ok\":false,\"error\":{s}}}", .{r.body}) };
        const pv = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch null;
        wid = util.str(util.field(pv, "workspace"), "workspaceId");
    }
    // 2. session
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("request");
    try jw.obj();
    // session/create takes workspaceId OR cwd; the workspace carries the path.
    if (wid) |w| try jw.kStr("workspaceId", w) else try jw.kStr("cwd", cwd);
    if (preset) |p| try jw.kStr("agentPreset", p);
    try jw.end();
    try jw.end();
    const r = try f().call(a, mid, "session/create", jw.written(), 30_000);
    if (!r.ok) return .{ .failed = try std.fmt.allocPrint(a, "{{\"ok\":false,\"error\":{s}}}", .{r.body}) };
    const pv = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch return error.BadResponse;
    const sid = util.str(pv, "sessionId") orelse return error.BadResponse;
    f().store.audit(actor, "session/create", mid, sid, cwd, util.nowMs());
    // 3. model
    if (model) |mv| if (util.str(mv, "provider")) |prov| if (util.str(mv, "model")) |mod| {
        var mj: Jw = undefined;
        mj.init(a);
        try mj.obj();
        try mj.key("request");
        try mj.obj();
        try mj.kStr("sessionId", sid);
        try mj.kStr("provider", prov);
        try mj.kStr("model", mod);
        if (util.str(mv, "reasoningEffort")) |e| try mj.kStr("reasoningEffort", e);
        try mj.end();
        try mj.end();
        _ = f().call(a, mid, "session/selectModel", mj.written(), 30_000) catch {};
    };
    // 4. access, before the first turn runs
    if (permission) |pp| {
        const out = try setPermission(a, mid, sid, pp, actor);
        if (out.http != .ok) {
            refreshListFor(mid);
            return .{ .failed = out.json };
        }
    }
    // 5. first prompt
    if (prompt) |p| if (std.mem.trim(u8, p, " \r\n\t").len > 0) {
        _ = try sendPrompt(a, mid, sid, p, "queue", actor);
    };
    refreshListFor(mid);
    return .{ .ok = sid };
}

// ---------------------------------------------------------------- search

fn search(req: *Request) !void {
    const a = req.a;
    const qraw = util.queryParam(req.query, "q") orelse "";
    const q = try util.urlDecode(a, qraw);
    if (q.len == 0) return server.respondJson(req, .ok, "{\"items\":[],\"grokItems\":[],\"errors\":[]}");
    const args = try std.fmt.allocPrint(a, "{{\"request\":{{\"query\":{f}}}}}", .{std.json.fmt(q, .{})});
    var ids: std.ArrayList([]const u8) = .empty;
    f().lock();
    for (f().links.keys(), f().links.values()) |k, l| if (l.alive) try ids.append(a, try a.dupe(u8, k));
    f().unlock();
    var jw: Jw = undefined;
    jw.init(a);
    var errs: Jw = undefined;
    errs.init(a);
    try jw.obj();
    try jw.key("items");
    try jw.arr();
    try errs.arr();
    for (ids.items) |mid| {
        const r = f().call(a, mid, "session/search", args, 15_000) catch |e| {
            try errs.obj();
            try errs.kStr("machineId", mid);
            try errs.kStr("message", @errorName(e));
            try errs.end();
            continue;
        };
        if (!r.ok) {
            const ev = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch null;
            const msg = util.str(ev, "message") orelse util.str(util.field(ev, "error"), "message") orelse r.body[0..@min(r.body.len, 240)];
            try errs.obj();
            try errs.kStr("machineId", mid);
            try errs.kStr("message", msg);
            try errs.end();
            continue;
        }
        const pv = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch continue;
        for (util.arr(pv, "items") orelse &.{}) |it| {
            try jw.obj();
            try jw.kStr("machineId", mid);
            try jw.kStr("sessionId", util.str(it, "sessionId") orelse "");
            try jw.kStr("snippet", util.str(it, "snippet") orelse "");
            if (util.str(it, "title")) |t| if (t.len > 0) try jw.kStr("title", t);
            if (util.int(it, "updatedAt")) |u| if (u > 0) try jw.kInt("updatedAt", u);
            try jw.end();
        }
    }
    try jw.endArr();
    try jw.key("grokItems");
    try grokbot.writeSearchHits(a, &jw, q, null, 20);
    try errs.endArr();
    try jw.kRaw("errors", errs.written());
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

// ---------------------------------------------------------------- machines / enrollment

fn sanitizeLabel(a: Allocator, s: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    for (s) |ch| switch (ch) {
        'a'...'z', 'A'...'Z', '0'...'9', ' ', '.', '_', '-' => try out.append(a, ch),
        else => {},
    };
    const t = std.mem.trim(u8, out.items, " ");
    if (t.len == 0) return a.dupe(u8, "machine");
    return a.dupe(u8, t[0..@min(t.len, 48)]);
}

fn validColor(s: ?[]const u8) ?[]const u8 {
    const c = s orelse return null;
    if (c.len != 7 or c[0] != '#') return null;
    for (c[1..]) |ch| if (!std.ascii.isHex(ch)) return null;
    return c;
}

fn writeEnroll(a: Allocator, jw: *Jw, code: []const u8, expires_at: i64) !void {
    const base = server.cfg.public_url;
    try jw.obj();
    try jw.kStr("code", code);
    try jw.kInt("expiresAt", expires_at);
    try jw.kStr("sh", try std.fmt.allocPrint(a, "curl -fsSL {s}/install/{s}/install.sh | bash", .{ base, code }));
    try jw.kStr("shWeb", try std.fmt.allocPrint(a, "curl -fsSL {s}/install/{s}/install.sh | FLEET_PROFILE=web bash", .{ base, code }));
    try jw.kStr("ps1", try std.fmt.allocPrint(a, "irm {s}/install/{s}/install.ps1 | iex", .{ base, code }));
    try jw.kStr("configUrl", try std.fmt.allocPrint(a, "{s}/install/{s}/config.json", .{ base, code }));
    try jw.kStr("tarballUrl", try std.fmt.allocPrint(a, "{s}/install/{s}/agent.tgz", .{ base, code }));
    try jw.kStr("manual", try std.fmt.allocPrint(a,
        \\1. Save {s}/install/{s}/config.json as $DSH_HOME/fleet-agent.json (default ~/.dsh, mode 600).
        \\2. Download {s}/install/{s}/agent.tgz to $DSH_HOME/fleet/dsh-fleet-agent.tgz.
        \\3. Quit DSH Desktop fully, then run: dsh plugin --profile desktop add file:<that path>  (use --profile web for dsh web).
        \\4. Reopen DSH. The machine turns online here within a few seconds.
        \\The code expires in 1 hour.
    , .{ base, code, base, code }));
    try jw.end();
}

fn newEnrollCode(a: Allocator, mid: []const u8, token: []const u8) !struct { code: []u8, expires: i64 } {
    var raw: [12]u8 = undefined;
    util.io.randomSecure(&raw) catch util.io.random(&raw);
    var enc: [16]u8 = undefined;
    const code = try a.dupe(u8, std.base64.url_safe_no_pad.Encoder.encode(&enc, &raw));
    const now = util.nowMs();
    const exp = now + 60 * 60 * 1000;
    try f().store.createEnrollCode(code, mid, token, exp, now);
    return .{ .code = code, .expires = exp };
}

fn createMachine(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const label = try sanitizeLabel(a, util.str(v, "label") orelse "machine");
    const id = try std.fmt.allocPrint(a, "m_{s}", .{try util.randomHex(a, 5)});
    const token = try util.randomToken(a, "dshfleet");
    try f().store.createMachine(id, label, token, util.boolean(v, "readOnly") orelse false, validColor(util.str(v, "color")), util.nowMs());
    const en = try newEnrollCode(a, id, token);
    f().store.audit(actor, "machine.create", id, null, label, util.nowMs());
    agents.publishMachine(f(), id);
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("machine");
    const rows = try f().store.listMachines(a);
    f().lock();
    for (rows) |r| if (eq(r.id, id)) try f().writeMachine(&jw, r);
    f().unlock();
    try jw.key("enroll");
    try writeEnroll(a, &jw, en.code, en.expires);
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn reenroll(req: *Request, mid: []const u8, actor: []const u8) !void {
    const a = req.a;
    const token = try util.randomToken(a, "dshfleet");
    try f().store.rotateMachineToken(mid, token);
    const en = try newEnrollCode(a, mid, token);
    f().store.audit(actor, "machine.reenroll", mid, null, null, util.nowMs());
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("enroll");
    try writeEnroll(a, &jw, en.code, en.expires);
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn patchMachine(req: *Request, mid: []const u8, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const rows = try f().store.listMachines(a);
    for (rows) |r| if (eq(r.id, mid)) {
        const label = if (util.str(v, "label")) |l| try sanitizeLabel(a, l) else r.label;
        const color = if (util.field(v, "color")) |c| switch (c) {
            .null => null,
            .string => |cs| validColor(cs),
            else => r.color,
        } else r.color;
        const ro = util.boolean(v, "readOnly") orelse r.read_only;
        try f().store.updateMachine(mid, label, color, ro);
        f().store.audit(actor, "machine.update", mid, null, req.body[0..@min(req.body.len, 500)], util.nowMs());
        agents.publishMachine(f(), mid);
        return server.respondJson(req, .ok, "{\"ok\":true}");
    };
    return server.respondError(req, .not_found, "not-found", "unknown machine");
}

// ---------------------------------------------------------------- install (code-authorized)

fn install(req: *Request) !void {
    const a = req.a;
    const seg = try segments(a, req.path);
    if (seg.len != 3) return server.respond(req, .not_found, "text/plain", "not found");
    const code = seg[1];
    for (code) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '_' or ch == '-')) return server.respond(req, .not_found, "text/plain", "not found");
    const en = (try f().store.peekEnrollCode(a, code, util.nowMs())) orelse return server.respond(req, .not_found, "text/plain", "enroll code expired or unknown; issue a new one in the fleet UI (Settings > Machines)");
    const rows = try f().store.listMachines(a);
    var label: []const u8 = "machine";
    for (rows) |r| if (eq(r.id, en.machine_id)) {
        label = r.label;
    };
    const what = seg[2];
    if (eq(what, "config.json")) {
        const local = util.queryParam(req.query, "local") != null;
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.kStr("hubUrl", if (local) server.cfg.local_ws_url else try wsUrl(a));
        try jw.kStr("token", en.token);
        try jw.kStr("label", label);
        try jw.kStr("machineId", en.machine_id);
        try jw.end();
        f().store.audit("enroll", "install.config", en.machine_id, null, null, util.nowMs());
        return server.respondJson(req, .ok, jw.written());
    }
    if (eq(what, "status")) {
        f().lock();
        const connected = f().linkLocked(en.machine_id) != null;
        f().unlock();
        const b = try std.fmt.allocPrint(a, "{{\"connected\":{},\"machineId\":{f},\"label\":{f}}}", .{ connected, std.json.fmt(en.machine_id, .{}), std.json.fmt(label, .{}) });
        return server.respondJson(req, .ok, b);
    }
    if (eq(what, "agent.tgz")) {
        const path = try std.fs.path.join(a, &.{ server.cfg.state_dir, "dsh-fleet-agent.tgz" });
        const data = Io.Dir.cwd().readFileAlloc(util.io, path, a, .limited(8 << 20)) catch return server.respond(req, .not_found, "text/plain", "agent tarball not built (run hub/scripts/pack-agent.sh)");
        return server.respond(req, .ok, "application/gzip", data);
    }
    if (eq(what, "install.sh") or eq(what, "install.ps1")) {
        const tmpl_name = if (eq(what, "install.sh")) "install.sh.tmpl" else "install.ps1.tmpl";
        const path = try std.fs.path.join(a, &.{ server.cfg.install_dir, tmpl_name });
        var data: []const u8 = Io.Dir.cwd().readFileAlloc(util.io, path, a, .limited(1 << 20)) catch return server.respond(req, .not_found, "text/plain", "installer template missing");
        const safe_label = try sanitizeLabel(a, label);
        data = try std.mem.replaceOwned(u8, a, data, "__HUB_HTTP__", server.cfg.public_url);
        data = try std.mem.replaceOwned(u8, a, data, "__HUB_WS__", try wsUrl(a));
        data = try std.mem.replaceOwned(u8, a, data, "__CODE__", code);
        data = try std.mem.replaceOwned(u8, a, data, "__LABEL__", safe_label);
        data = try std.mem.replaceOwned(u8, a, data, "__AGENT_VERSION__", agentVersion(a));
        return server.respond(req, .ok, if (eq(what, "install.sh")) "text/x-shellscript; charset=utf-8" else "text/plain; charset=utf-8", data);
    }
    return server.respond(req, .not_found, "text/plain", "not found");
}

/// Version string of the agent this hub ships (agent/package.json), sanitized for script literals.
fn agentVersion(a: Allocator) []const u8 {
    const pj = std.fs.path.join(a, &.{ server.cfg.agent_dir, "package.json" }) catch return "unknown";
    const bytes = Io.Dir.cwd().readFileAlloc(util.io, pj, a, .limited(64 << 10)) catch return "unknown";
    const v = std.json.parseFromSliceLeaky(Value, a, bytes, .{}) catch return "unknown";
    const ver = util.str(v, "version") orelse return "unknown";
    for (ver) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '.' or ch == '-' or ch == '+')) return "unknown";
    return ver;
}

fn wsUrl(a: Allocator) ![]const u8 {
    const p = server.cfg.public_url;
    if (std.mem.startsWith(u8, p, "https://")) return std.fmt.allocPrint(a, "wss://{s}", .{p[8..]});
    if (std.mem.startsWith(u8, p, "http://")) return std.fmt.allocPrint(a, "ws://{s}", .{p[7..]});
    return p;
}

// ---------------------------------------------------------------- cursor runs list

fn listCursorRuns(req: *Request) !void {
    var jw: Jw = undefined;
    jw.init(req.a);
    f().lock();
    defer f().unlock();
    try jw.arr();
    for (f().cursor_runs.values()) |r| try Fleet.writeCursorRun(&jw, r);
    try jw.endArr();
    return server.respondJson(req, .ok, jw.written());
}

// ---------------------------------------------------------------- mcp (info, tokens, bridge test, harness connect)

fn mcpApi(req: *Request, s: []const []const u8, actor: []const u8) !void {
    if (s.len == 0) return server.respondError(req, .not_found, "not-found", "unknown endpoint");
    if (eq(s[0], "tokens")) return mcpTokens(req, s[1..], actor);
    if (eq(s[0], "info") and s.len == 1 and req.method == .GET) return mcpInfo(req);
    if (eq(s[0], "test") and s.len == 1 and req.method == .POST) return mcpTest(req);
    if (eq(s[0], "connect-harness") and s.len == 1 and req.method == .POST) return mcpConnectHarness(req, actor);
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

fn mcpInfo(req: *Request) !void {
    const a = req.a;
    const st = settings.load(f().store, a);
    const local_url = try std.fmt.allocPrint(a, "http://127.0.0.1:{d}/mcp", .{server.cfg.local_port});
    const tailnet_url = try std.fmt.allocPrint(a, "{s}/mcp", .{std.mem.trimEnd(u8, server.cfg.public_url, "/")});
    const funnel_url: ?[]const u8 = if (server.cfg.ts_name.len > 0)
        try std.fmt.allocPrint(a, "https://{s}:10000{s}", .{ server.cfg.ts_name, st.public_mcp_path })
    else
        null;
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("version", version);
    try jw.kStr("localUrl", local_url);
    try jw.kStr("tailnetUrl", tailnet_url);
    try jw.kInt("localPort", server.cfg.local_port);
    try jw.kInt("publicMcpPort", server.cfg.public_mcp_port);
    try jw.kBool("publicMcpEnabled", st.public_mcp_enabled);
    try jw.kStr("publicMcpMode", st.public_mcp_mode);
    try jw.kOptStr("publicMcpUrl", st.public_mcp_url);
    try jw.kStr("publicMcpPath", st.public_mcp_path);
    try jw.kOptStr("funnelUrl", funnel_url);
    try jw.key("tools");
    try mcp.writeToolsJson(&jw);
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn mcpTest(req: *Request) !void {
    const a = req.a;
    const v = body(req) orelse Value{ .object = .empty };
    const target = util.str(v, "target") orelse "local";
    const st = settings.load(f().store, a);
    const url: []const u8 = if (eq(target, "public")) blk: {
        const u = st.public_mcp_url orelse return server.respondError(req, .bad_request, "mcp/no-public-url", "Public MCP URL is not configured yet.");
        break :blk u;
    } else if (eq(target, "public-local")) blk: {
        if (server.cfg.public_mcp_port == 0) return server.respondError(req, .bad_request, "mcp/no-public-port", "Public MCP listener is disabled (--public-mcp-port 0).");
        break :blk try std.fmt.allocPrint(a, "http://127.0.0.1:{d}/mcp", .{server.cfg.public_mcp_port});
    } else try std.fmt.allocPrint(a, "http://127.0.0.1:{d}/mcp", .{server.cfg.local_port});

    const tok_in = util.str(v, "token");
    const auth: ?[]const u8 = if (tok_in) |t|
        (if (t.len > 0) try std.fmt.allocPrint(a, "Bearer {s}", .{t}) else null)
    else if (eq(target, "local"))
        try std.fmt.allocPrint(a, "Bearer {s}", .{server.cfg.admin_token})
    else
        null;

    const payload = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"clientInfo\":{\"name\":\"dsh-fleet-probe\",\"version\":\"1.0\"}}}";
    const t0 = util.nowMs();
    const res = net.request(a, .POST, url, auth, "application/json", &.{}, payload) catch |e| {
        const err_json = try std.fmt.allocPrint(a, "{{\"ok\":false,\"url\":{f},\"latencyMs\":{d},\"error\":{f}}}", .{ std.json.fmt(url, .{}), util.nowMs() - t0, std.json.fmt(@errorName(e), .{}) });
        return server.respondJson(req, .ok, err_json);
    };
    const dt = util.nowMs() - t0;
    const ok = res.status >= 200 and res.status < 300;
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kBool("ok", ok);
    try jw.kStr("url", url);
    try jw.kInt("status", res.status);
    try jw.kInt("latencyMs", dt);
    try jw.kStr("body", res.body[0..@min(res.body.len, 1500)]);
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn mcpConnectHarness(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const mid = util.str(v, "machineId") orelse return server.respondError(req, .bad_request, "bad-request", "machineId required");
    if (!validId(mid)) return server.respondError(req, .bad_request, "bad-id", "bad machineId");
    const targets_val = util.field(v, "targets") orelse return server.respondError(req, .bad_request, "bad-request", "targets array required");
    const server_name = util.str(v, "serverName") orelse "dsh-fleet";
    const scope_in = util.str(v, "scope") orelse "operate";
    const scope: []const u8 = if (eq(scope_in, "read")) "read" else "operate";
    const use_local = util.boolean(v, "useLocalUrl") orelse false;
    const url = if (use_local)
        try std.fmt.allocPrint(a, "http://127.0.0.1:{d}/mcp", .{server.cfg.local_port})
    else
        try std.fmt.allocPrint(a, "{s}/mcp", .{std.mem.trimEnd(u8, server.cfg.public_url, "/")});

    var tok = util.str(v, "token") orelse "";
    var created_id: ?[]const u8 = null;
    var created_label: ?[]const u8 = null;
    if (tok.len == 0) {
        const lbl = try sanitizeLabel(a, util.str(v, "tokenLabel") orelse try std.fmt.allocPrint(a, "harness:{s}", .{mid}));
        const tid = try std.fmt.allocPrint(a, "k_{s}", .{try util.randomHex(a, 5)});
        const new_tok = try util.randomToken(a, "dshfleetmcp");
        try f().store.createMcpToken(tid, lbl, new_tok, scope, false, null, util.nowMs());
        f().store.audit(actor, "mcp.token.create", mid, null, lbl, util.nowMs());
        tok = new_tok;
        created_id = tid;
        created_label = lbl;
    }

    var pj: Jw = undefined;
    pj.init(a);
    try pj.obj();
    try pj.kStr("serverName", server_name);
    try pj.kStr("url", url);
    try pj.kStr("token", tok);
    try pj.key("targets");
    try pj.value(targets_val);
    try pj.end();

    const r = f().call(a, mid, "mcp/connectFleet", pj.written(), 30_000) catch |e| {
        return server.respondError(req, .bad_gateway, "mcp/connect-failed", @errorName(e));
    };
    f().store.audit(actor, "mcp.connect.harness", mid, null, server_name, util.nowMs());
    if (!r.ok) return server.respondJson(req, .bad_gateway, r.body);

    var out: Jw = undefined;
    out.init(a);
    try out.obj();
    try out.kBool("ok", true);
    try out.kStr("url", url);
    try out.kStr("serverName", server_name);
    try out.kOptStr("tokenId", created_id);
    try out.kOptStr("tokenLabel", created_label);
    try out.kRaw("result", r.body);
    try out.end();
    return server.respondJson(req, .ok, out.written());
}

fn mcpTokens(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    if (s.len == 0 and req.method == .GET) {
        var jw: Jw = undefined;
        jw.init(a);
        try f().store.mcpTokensJson(&jw);
        return server.respondJson(req, .ok, jw.written());
    }
    if (s.len == 0 and req.method == .POST) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const label = try sanitizeLabel(a, util.str(v, "label") orelse "mcp client");
        const scope_in = util.str(v, "scope") orelse "read";
        const scope: []const u8 = if (eq(scope_in, "operate")) "operate" else "read";
        const public_allowed = util.boolean(v, "publicAllowed") orelse false;
        const allowed_tools = util.str(v, "allowedTools");
        const id = try std.fmt.allocPrint(a, "k_{s}", .{try util.randomHex(a, 5)});
        const token = try util.randomToken(a, "dshfleetmcp");
        const now = util.nowMs();
        try f().store.createMcpToken(id, label, token, scope, public_allowed, allowed_tools, now);
        f().store.audit(actor, "mcp.token.create", null, null, label, now);
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.kStr("token", token);
        try jw.key("record");
        try jw.obj();
        try jw.kStr("id", id);
        try jw.kStr("label", label);
        try jw.kStr("scope", scope);
        try jw.kBool("publicAllowed", public_allowed);
        try jw.kOptStr("allowedTools", if (allowed_tools) |t| (if (t.len > 0) t else null) else null);
        try jw.kInt("createdAt", now);
        try jw.key("lastUsedAt");
        try jw.nul();
        try jw.end();
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }
    if (s.len == 1 and req.method == .PATCH) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const pub_opt = util.boolean(v, "publicAllowed");
        const clear_tools = util.boolean(v, "clearAllowedTools") orelse false;
        const tools_opt = util.str(v, "allowedTools");
        try f().store.updateMcpToken(s[0], pub_opt, tools_opt, clear_tools);
        f().store.audit(actor, "mcp.token.update", null, null, s[0], util.nowMs());
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    if (s.len == 1 and req.method == .DELETE) {
        try f().store.deleteMcpToken(s[0]);
        f().store.audit(actor, "mcp.token.delete", null, null, s[0], util.nowMs());
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

// ---------------------------------------------------------------- settings

fn settingsApi(req: *Request, actor: []const u8) !void {
    const a = req.a;
    if (req.method == .GET) {
        var jw: Jw = undefined;
        jw.init(a);
        try settings.writePublic(settings.load(f().store, a), &jw);
        return server.respondJson(req, .ok, jw.written());
    }
    if (req.method == .PATCH) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        settings.patch(f().store, a, v) catch return server.respondError(req, .bad_request, "settings/invalid", "invalid settings (allowedLogins must be a non-empty list; modelAliases must map ids to ids and modelPrices ids to {in,out,cr?,cw?} non-negative numbers, at most 500 entries each)");
        const redacted = if (util.field(v, "cursorApiKey") != null) "(includes cursorApiKey)" else req.body[0..@min(req.body.len, 800)];
        f().store.audit(actor, "settings.update", null, null, redacted, util.nowMs());
        if (util.field(v, "cursorApiKey") != null) cloud.poke();
        var jw: Jw = undefined;
        jw.init(a);
        try settings.writePublic(settings.load(f().store, a), &jw);
        return server.respondJson(req, .ok, jw.written());
    }
    return server.respondError(req, .method_not_allowed, "method", "method not allowed");
}

// ---------------------------------------------------------------- pricing

/// GET /api/v1/pricing (any principal, incl. mcp read): OpenRouter prices per 1M tokens plus the
/// settings aliases and custom prices. POST /api/v1/pricing/refresh (user/admin): fetch now.
fn pricingApi(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    var err: ?[]const u8 = null;
    if (s.len == 0) {
        if (req.method != .GET and req.method != .HEAD) return server.respondError(req, .method_not_allowed, "method", "method not allowed");
    } else if (s.len == 1 and eq(s[0], "refresh")) {
        if (req.method != .POST) return server.respondError(req, .method_not_allowed, "method", "method not allowed");
        f().store.audit(actor, "pricing.refresh", null, null, null, util.nowMs());
        err = pricing.refreshAndWait(a);
    } else return server.respondError(req, .not_found, "not-found", "unknown endpoint");
    var jw: Jw = undefined;
    jw.init(a);
    try pricing.writeDoc(a, &jw, err);
    return server.respondJson(req, .ok, jw.written());
}
