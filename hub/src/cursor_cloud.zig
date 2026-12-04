//! Cursor Cloud Agents: polls the account's agents (including ones Grok Bot spawns)
//! and proxies the v1/v0 API with the stored key.
const std = @import("std");
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const server = @import("server.zig");
const net = @import("net.zig");
const settings = @import("settings.zig");
const Fleet = @import("fleet.zig").Fleet;
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;

const base = "https://api.cursor.com";

fn f() *Fleet {
    return server.fleet;
}
fn eq(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}

var wake: std.atomic.Value(bool) = .init(false);
pub fn poke() void {
    wake.store(true, .release);
}

/// Known agent ids -> first seen ms (for "new agent" toasts and firstSeenAt).
var seen: std.StringHashMapUnmanaged(i64) = .empty;
var seen_init = false;

fn authHeader(a: Allocator) !?[]u8 {
    const s = settings.load(f().store, a);
    const key = s.cursor_api_key orelse return null;
    return try net.basicAuth(a, key);
}

pub fn poller() void {
    while (true) {
        var interval: i64 = 15_000;
        pollOnce(&interval);
        var waited: i64 = 0;
        while (waited < interval) : (waited += 500) {
            util.sleepMs(500);
            if (wake.swap(false, .acq_rel)) break;
        }
    }
}

fn pollOnce(interval: *i64) void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const auth = (authHeader(a) catch null) orelse {
        setCloud(null, null);
        interval.* = 30_000;
        return;
    };
    const res = net.request(a, .GET, base ++ "/v1/agents?limit=50", auth, null, &.{}, null) catch |e| {
        setCloud(null, @errorName(e));
        return;
    };
    if (res.status != 200) {
        const msg = std.fmt.allocPrint(a, "Cursor API {d}: {s}", .{ res.status, res.body[0..@min(res.body.len, 300)] }) catch "Cursor API error";
        setCloud(null, msg);
        interval.* = 60_000;
        return;
    }
    const v = std.json.parseFromSliceLeaky(Value, a, res.body, .{}) catch return;
    const items = util.arr(v, "items") orelse &.{};
    var any_active = false;
    var jw: Jw = undefined;
    jw.init(a);
    jw.arr() catch return;
    const now = util.nowMs();
    var new_names: std.ArrayList([]const u8) = .empty;
    for (items) |it| {
        const id = util.str(it, "id") orelse continue;
        const st = util.str(it, "status") orelse "";
        if (eq(st, "ACTIVE")) any_active = true;
        var first = now;
        if (seen.get(id)) |x| first = x else {
            const k = util.gpa.dupe(u8, id) catch continue;
            seen.put(util.gpa, k, now) catch {};
            if (seen_init) new_names.append(a, util.str(it, "name") orelse id) catch {};
        }
        jw.obj() catch return;
        if (util.obj(it)) |o| {
            var oi = o.iterator();
            while (oi.next()) |e| {
                jw.key(e.key_ptr.*) catch return;
                jw.value(e.value_ptr.*) catch return;
            }
        }
        jw.kInt("firstSeenAt", first) catch return;
        jw.end() catch return;
    }
    jw.endArr() catch return;
    seen_init = true;
    setCloud(jw.written(), null);
    for (new_names.items) |n| {
        const m = std.fmt.allocPrint(a, "New Cursor cloud agent: {s}", .{n}) catch continue;
        f().toast("info", m);
    }
    interval.* = if (any_active) 5_000 else 15_000;
}

fn setCloud(agents_json: ?[]const u8, err: ?[]const u8) void {
    const g = util.gpa;
    const fl = f();
    fl.lock();
    var changed = false;
    if (agents_json) |j| {
        if (fl.cursor_cloud == null or !eq(fl.cursor_cloud.?, j)) {
            if (fl.cursor_cloud) |x| g.free(x);
            fl.cursor_cloud = g.dupe(u8, j) catch null;
            changed = true;
        }
    }
    const prev_err = fl.cursor_cloud_error;
    if ((prev_err == null) != (err == null) or (prev_err != null and err != null and !eq(prev_err.?, err.?))) {
        if (prev_err) |x| g.free(x);
        fl.cursor_cloud_error = if (err) |e| g.dupe(u8, e) catch null else null;
        changed = true;
    }
    var msg: ?[]u8 = null;
    if (changed) {
        msg = std.fmt.allocPrint(g, "{{\"t\":\"cursor-cloud\",\"agents\":{s},\"error\":{f}}}", .{ fl.cursor_cloud orelse "[]", std.json.fmt(fl.cursor_cloud_error, .{}) }) catch null;
    }
    fl.unlock();
    if (msg) |m| {
        defer g.free(m);
        fl.broadcast(m);
    }
}

fn validAgentId(s: []const u8) bool {
    if (s.len == 0 or s.len > 80) return false;
    for (s) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_')) return false;
    return true;
}

fn proxy(req: *Request, method: std.http.Method, path: []const u8, payload: ?[]const u8, actor: []const u8) !void {
    const a = req.a;
    const auth = (try authHeader(a)) orelse return server.respondError(req, .precondition_failed, "cursor/no-key", "set a Cursor API key in Settings");
    const url = try std.fmt.allocPrint(a, base ++ "{s}", .{path});
    const res = net.request(a, method, url, auth, if (payload != null) "application/json" else null, &.{}, payload) catch |e| return server.respondError(req, .bad_gateway, "cursor/unreachable", @errorName(e));
    if (method != .GET) {
        f().store.audit(actor, "cursor.cloud", null, null, path, util.nowMs());
        poke();
    }
    const st: std.http.Status = @fromBackingInt(@intCast(res.status));
    return server.respondJson(req, st, if (res.body.len == 0) "{}" else res.body);
}

pub fn api(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    const m = req.method;
    if (s.len == 1 and eq(s[0], "models") and m == .GET) return proxy(req, .GET, "/v1/models", null, actor);
    if (s.len == 0 or !eq(s[0], "agents")) return server.respondError(req, .not_found, "not-found", "unknown endpoint");
    if (s.len == 1 and m == .GET) {
        f().lock();
        const out = std.fmt.allocPrint(a, "{{\"agents\":{s},\"error\":{f}}}", .{ f().cursor_cloud orelse "[]", std.json.fmt(f().cursor_cloud_error, .{}) }) catch "{\"agents\":[]}";
        f().unlock();
        return server.respondJson(req, .ok, out);
    }
    if (s.len == 1 and m == .POST) return proxy(req, .POST, "/v1/agents", req.body, actor);
    const id = s[1];
    if (!validAgentId(id)) return server.respondError(req, .bad_request, "bad-id", "bad agent id");
    if (s.len == 2 and m == .GET) {
        const auth = (try authHeader(a)) orelse return server.respondError(req, .precondition_failed, "cursor/no-key", "set a Cursor API key in Settings");
        const ag = net.request(a, .GET, try std.fmt.allocPrint(a, base ++ "/v1/agents/{s}", .{id}), auth, null, &.{}, null) catch |e| return server.respondError(req, .bad_gateway, "cursor/unreachable", @errorName(e));
        const runs = net.request(a, .GET, try std.fmt.allocPrint(a, base ++ "/v1/agents/{s}/runs?limit=20", .{id}), auth, null, &.{}, null) catch |e| return server.respondError(req, .bad_gateway, "cursor/unreachable", @errorName(e));
        if (ag.status != 200) return server.respondJson(req, @fromBackingInt(@intCast(ag.status)), ag.body);
        const out = try std.fmt.allocPrint(a, "{{\"agent\":{s},\"runs\":{s}}}", .{ ag.body, if (runs.status == 200) runs.body else "{\"items\":[]}" });
        return server.respondJson(req, .ok, out);
    }
    if (s.len == 3 and eq(s[2], "conversation") and m == .GET) return proxy(req, .GET, try std.fmt.allocPrint(a, "/v0/agents/{s}/conversation", .{id}), null, actor);
    if (s.len == 3 and eq(s[2], "archive") and m == .POST) return proxy(req, .POST, try std.fmt.allocPrint(a, "/v1/agents/{s}/archive", .{id}), "{}", actor);
    if (s.len == 3 and eq(s[2], "runs") and m == .POST) return proxy(req, .POST, try std.fmt.allocPrint(a, "/v1/agents/{s}/runs", .{id}), req.body, actor);
    if (s.len == 3 and eq(s[2], "runs") and m == .GET) return proxy(req, .GET, try std.fmt.allocPrint(a, "/v1/agents/{s}/runs?limit=50", .{id}), null, actor);
    if (s.len == 5 and eq(s[2], "runs") and eq(s[4], "cancel") and m == .POST) {
        if (!validAgentId(s[3])) return server.respondError(req, .bad_request, "bad-id", "bad run id");
        return proxy(req, .POST, try std.fmt.allocPrint(a, "/v1/agents/{s}/runs/{s}/cancel", .{ id, s[3] }), "{}", actor);
    }
    if (s.len == 4 and eq(s[2], "runs") and m == .GET) {
        if (!validAgentId(s[3])) return server.respondError(req, .bad_request, "bad-id", "bad run id");
        return proxy(req, .GET, try std.fmt.allocPrint(a, "/v1/agents/{s}/runs/{s}", .{ id, s[3] }), null, actor);
    }
    if (s.len == 5 and eq(s[2], "runs") and eq(s[4], "stream") and m == .GET) {
        if (!validAgentId(s[3])) return server.respondError(req, .bad_request, "bad-id", "bad run id");
        return streamRun(req, id, s[3]);
    }
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

/// Relay a run's SSE stream to the browser as it arrives.
fn streamRun(req: *Request, agent_id: []const u8, run_id: []const u8) !void {
    const a = req.a;
    const auth = (try authHeader(a)) orelse return server.respondError(req, .precondition_failed, "cursor/no-key", "set a Cursor API key in Settings");
    const url = try std.fmt.allocPrint(a, base ++ "/v1/agents/{s}/runs/{s}/stream", .{ agent_id, run_id });
    const uri = try std.Uri.parse(url);
    net.refreshTls(&net.client);
    var creq = net.client.request(.GET, uri, .{
        .headers = .{ .authorization = .{ .override = auth }, .accept_encoding = .{ .override = "identity" } },
        .extra_headers = &.{.{ .name = "accept", .value = "text/event-stream" }},
        .keep_alive = false,
    }) catch |e| return server.respondError(req, .bad_gateway, "cursor/unreachable", @errorName(e));
    defer creq.deinit();
    if (req.header("last-event-id")) |_| {}
    creq.sendBodiless() catch |e| return server.respondError(req, .bad_gateway, "cursor/unreachable", @errorName(e));
    var redirect: [4096]u8 = undefined;
    var resp = creq.receiveHead(&redirect) catch |e| return server.respondError(req, .bad_gateway, "cursor/unreachable", @errorName(e));
    if (resp.head.status != .ok) {
        var tb: [4096]u8 = undefined;
        const rd = resp.reader(&tb);
        const b = rd.allocRemaining(a, .limited(64 << 10)) catch "";
        return server.respondJson(req, resp.head.status, if (b.len == 0) "{}" else b);
    }
    var sb: [8192]u8 = undefined;
    var out = try req.raw.respondStreaming(&sb, .{ .respond_options = .{ .extra_headers = &.{
        .{ .name = "content-type", .value = "text/event-stream" },
        .{ .name = "cache-control", .value = "no-store" },
        .{ .name = "x-accel-buffering", .value = "no" },
    } } });
    var tb: [8192]u8 = undefined;
    const rd = resp.reader(&tb);
    var chunk: [4096]u8 = undefined;
    while (true) {
        const n = rd.readSliceShort(&chunk) catch break;
        if (n == 0) break;
        out.writer.writeAll(chunk[0..n]) catch break;
        out.flush() catch break;
    }
    out.end() catch {};
}
