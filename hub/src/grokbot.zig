//! Grok Bot chat bridge: drives the real Grok Bot desktop backend
//! (api2.cursor.sh, Connect-JSON over HTTPS) with the credentials the desktop app
//! exported, mirrors bots/statuses/box state, keeps one live transcript watch open
//! for every bot, and exposes chats to the fleet UI.
//!
//! The backend owns the conversations: the hub keeps no transcript shadow. It mirrors
//! only what the sidebar needs (roster, unread counts, live activity) and relays
//! transcript rows to browsers as they stream.
const std = @import("std");
const Allocator = std.mem.Allocator;
const Io = std.Io;
const util = @import("util.zig");
const server = @import("server.zig");
const settings = @import("settings.zig");
const net = @import("net.zig");
const Fleet = @import("fleet.zig").Fleet;
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;

const base = "https://api2.cursor.sh";
const svc = "aiserver.v1.GrokBotService";
const dashboard_svc = "aiserver.v1.DashboardService";
const client_version = "0.78.1";
const ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Sand/" ++ client_version ++ " Safari/537.36";
const kv_key = "grokbot";

fn f() *Fleet {
    return server.fleet;
}
fn eq(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}
fn body(req: *Request) ?Value {
    if (req.body.len == 0) return null;
    return std.json.parseFromSliceLeaky(Value, req.a, req.body, .{ .max_value_len = std.math.maxInt(u32) }) catch null;
}

// ---------------------------------------------------------------- credentials

pub const Creds = struct {
    access_token: []const u8,
    machine_id: []const u8 = "",
    team_id: []const u8 = "",
    refresh_token: ?[]const u8 = null,
    source: []const u8 = "settings",
};

fn loadCreds(a: Allocator) !?Creds {
    const raw = (try f().store.kvGet(a, kv_key)) orelse return null;
    const v = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch return null;
    const tok = util.str(v, "accessToken") orelse return null;
    if (tok.len == 0) return null;
    return .{
        .access_token = tok,
        .machine_id = util.str(v, "machineId") orelse "",
        .team_id = util.str(v, "teamId") orelse "",
        .refresh_token = util.str(v, "refreshToken"),
        .source = util.str(v, "source") orelse "settings",
    };
}

fn storeCreds(c: Creds) !void {
    var jw: Jw = undefined;
    jw.init(util.gpa);
    defer jw.deinit();
    try jw.obj();
    try jw.kStr("accessToken", c.access_token);
    try jw.kStr("machineId", c.machine_id);
    try jw.kStr("teamId", c.team_id);
    try jw.kOptStr("refreshToken", c.refresh_token);
    try jw.kStr("source", c.source);
    try jw.end();
    try f().store.kvSet(kv_key, jw.written());
}

fn readCredsFile(a: Allocator) ?[]u8 {
    if (util.home.len == 0) return null;
    const p = std.fmt.allocPrint(a, "{s}/.grokbot/credentials.json", .{util.home}) catch return null;
    return Io.Dir.cwd().readFileAlloc(util.io, p, a, .limited(1 << 20)) catch null;
}

fn parseCredsJson(a: Allocator, raw: []const u8) !?Creds {
    const v = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch return null;
    const tok = util.str(v, "accessToken") orelse return null;
    if (tok.len == 0) return null;
    return .{
        .access_token = tok,
        .machine_id = util.str(v, "machineId") orelse "",
        .team_id = util.str(v, "teamId") orelse "",
        .refresh_token = util.str(v, "refreshToken"),
    };
}

/// Token expiry (epoch ms) from the JWT payload, without verifying it.
fn tokenExpiryMs(token: []const u8) ?i64 {
    const dot = std.mem.findScalar(u8, token, '.') orelse return null;
    const rest = token[dot + 1 ..];
    const dot2 = std.mem.findScalar(u8, rest, '.') orelse return null;
    const payload = rest[0..dot2];
    if (payload.len == 0 or payload.len > 8192) return null;
    var buf: [8192]u8 = undefined;
    const n = std.base64.url_safe_no_pad.Decoder.calcSizeForSlice(payload) catch return null;
    if (n > buf.len) return null;
    std.base64.url_safe_no_pad.Decoder.decode(buf[0..n], payload) catch return null;
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const v = std.json.parseFromSliceLeaky(Value, arena.allocator(), buf[0..n], .{}) catch return null;
    const exp = util.field(v, "exp") orelse return null;
    return switch (exp) {
        .integer => |i| i * 1000,
        .float => |fl| @intFromFloat(fl * 1000),
        .string => |s| blk: {
            const secs = std.fmt.parseInt(i64, s, 10) catch break :blk null;
            break :blk secs * 1000;
        },
        else => null,
    };
}

// ---------------------------------------------------------------- transport

fn uuid(a: Allocator) ![]u8 {
    var b: [16]u8 = undefined;
    util.io.randomSecure(&b) catch util.io.random(&b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = std.fmt.bytesToHex(b, .lower);
    return std.fmt.allocPrint(a, "{s}-{s}-{s}-{s}-{s}", .{ hex[0..8], hex[8..12], hex[12..16], hex[16..20], hex[20..32] });
}

/// x-cursor-checksum = base64url(obfuscated 6-byte big-endian unix seconds) + machineId.
fn checksum(a: Allocator, machine_id: []const u8) ![]u8 {
    const secs: u48 = @intCast(@divFloor(util.nowMs(), 1000));
    var b: [6]u8 = undefined;
    var i: usize = 0;
    while (i < 6) : (i += 1) b[i] = @intCast((secs >> @intCast(40 - 8 * i)) & 0xff);
    var k: u8 = 165;
    for (&b, 0..) |*ch, idx| {
        ch.* = (ch.* ^ k) +% @as(u8, @intCast(idx % 256));
        k = ch.*;
    }
    var enc: [16]u8 = undefined;
    const s = std.base64.url_safe_no_pad.Encoder.encode(&enc, &b);
    return std.fmt.allocPrint(a, "{s}{s}", .{ s, machine_id });
}

const Resp = struct { status: u16, body: []u8 };

fn httpCall(a: Allocator, method: std.http.Method, url: []const u8, content_type: ?[]const u8, headers: []const std.http.Header, payload: ?[]const u8) !Resp {
    var aw: std.Io.Writer.Allocating = .init(a);
    errdefer aw.deinit();
    net.refreshTls(&net.client);
    const res = try net.client.fetch(.{
        .location = .{ .url = url },
        .method = method,
        .payload = payload,
        .response_writer = &aw.writer,
        .keep_alive = true,
        .headers = .{
            .user_agent = .{ .override = ua },
            .accept_encoding = .{ .override = "identity" },
            .content_type = if (content_type) |ct| .{ .override = ct } else .default,
        },
        .extra_headers = headers,
    });
    return .{ .status = @intCast(@backingInt(res.status)), .body = try aw.toOwnedSlice() };
}

/// The headers every Grok Bot RPC carries (authorization is passed separately).
fn headersFor(a: Allocator, c: Creds) ![]std.http.Header {
    var hs: std.ArrayList(std.http.Header) = .empty;
    try hs.append(a, .{ .name = "connect-protocol-version", .value = "1" });
    try hs.append(a, .{ .name = "x-cursor-checksum", .value = try checksum(a, c.machine_id) });
    if (c.team_id.len > 0) try hs.append(a, .{ .name = "x-cursor-team-id", .value = c.team_id });
    try hs.append(a, .{ .name = "x-ghost-mode", .value = "true" });
    try hs.append(a, .{ .name = "x-cursor-client-type", .value = "sand" });
    try hs.append(a, .{ .name = "x-cursor-client-version", .value = client_version });
    try hs.append(a, .{ .name = "x-cursor-client-os", .value = "darwin" });
    try hs.append(a, .{ .name = "x-sand-box-namespace", .value = "prod" });
    try hs.append(a, .{ .name = "x-request-id", .value = try uuid(a) });
    try hs.append(a, .{ .name = "accept", .value = "application/json" });
    return hs.toOwnedSlice(a);
}

fn authHeader(a: Allocator, c: Creds) ![]u8 {
    return std.fmt.allocPrint(a, "Bearer {s}", .{c.access_token});
}

pub const RpcError = struct { status: u16, code: []const u8, message: []const u8 };
pub const RpcResult = union(enum) { ok: []const u8, err: RpcError };

/// One unary Connect-JSON call.
fn rpc(a: Allocator, service: []const u8, method: []const u8, body_json: []const u8) !RpcResult {
    const c = (try loadCreds(a)) orelse return error.NotConfigured;
    return rpcWith(a, c, service, method, body_json);
}

/// rpc() but with the caller's authorization header (used while the stored creds are unpinned).
fn rpcWith(a: Allocator, c: Creds, service: []const u8, method: []const u8, body_json: []const u8) !RpcResult {
    const url = try std.fmt.allocPrint(a, "{s}/{s}/{s}", .{ base, service, method });
    const hs = try headersFor(a, c);
    var aw: std.Io.Writer.Allocating = .init(a);
    errdefer aw.deinit();
    net.refreshTls(&net.client);
    const res = net.client.fetch(.{
        .location = .{ .url = url },
        .method = .POST,
        .payload = body_json,
        .response_writer = &aw.writer,
        .keep_alive = true,
        .headers = .{
            .authorization = .{ .override = try authHeader(a, c) },
            .user_agent = .{ .override = ua },
            .accept_encoding = .{ .override = "identity" },
            .content_type = .{ .override = "application/json" },
        },
        .extra_headers = hs,
    }) catch |e| return .{ .err = .{ .status = 0, .code = @errorName(e), .message = "Grok Bot backend unreachable" } };
    const status: u16 = @intCast(@backingInt(res.status));
    const text = try aw.toOwnedSlice();
    if (status < 200 or status >= 300) {
        const pv = std.json.parseFromSliceLeaky(Value, a, text, .{}) catch null;
        return .{ .err = .{ .status = status, .code = util.str(pv, "code") orelse "rpc-failed", .message = util.str(pv, "message") orelse text[0..@min(text.len, 300)] } };
    }
    return .{ .ok = text };
}

fn respondRpc(req: *Request, r: anytype) !void {
    const a = req.a;
    switch (r) {
        .ok => |b| return server.respondJson(req, .ok, if (b.len == 0) "{}" else b),
        .err => |e| {
            const b = try std.fmt.allocPrint(a, "{{\"error\":{{\"code\":{f},\"message\":{f}}}}}", .{ std.json.fmt(e.code, .{}), std.json.fmt(e.message, .{}) });
            return server.respondJson(req, if (e.status == 401 or e.status == 403) .unauthorized else .bad_gateway, b);
        },
    }
}

fn notConfigured(req: *Request) !void {
    return server.respondError(req, .precondition_failed, "grokbot/not-configured", "Connect Grok Bot first: export the desktop app's credentials (node cli.mjs credentials) and paste them in Settings, or copy them to ~/.grokbot/credentials.json on this host (chmod 600).");
}

// ---------------------------------------------------------------- mirror state

const State = struct {
    mu: Io.Mutex = .init,
    agents: ?[]u8 = null,
    statuses: std.StringArrayHashMapUnmanaged([]u8) = .empty,
    cursors: std.StringArrayHashMapUnmanaged(u64) = .empty,
    generations: std.StringArrayHashMapUnmanaged(u32) = .empty,
    account: ?[]u8 = null,
    box: ?[]u8 = null,
    err: ?[]u8 = null,
    connected: bool = false,
    last_doc: ?[]u8 = null,
    watch_gen: u64 = 0,
};
var st: State = .{};

fn setString(slot: *?[]u8, v: ?[]const u8) bool {
    if (v) |val| {
        if (slot.*) |old| {
            if (eq(old, val)) return false;
            util.gpa.free(old);
        }
        slot.* = util.gpa.dupe(u8, val) catch null;
        return true;
    }
    if (slot.*) |old| {
        util.gpa.free(old);
        slot.* = null;
        return true;
    }
    return false;
}

fn putStatus(agent_id: []const u8, json: []const u8) void {
    if (st.statuses.getPtr(agent_id)) |p| {
        if (eq(p.*, json)) return;
        util.gpa.free(p.*);
        p.* = util.gpa.dupe(u8, json) catch return;
        return;
    }
    const k = util.gpa.dupe(u8, agent_id) catch return;
    const v = util.gpa.dupe(u8, json) catch {
        util.gpa.free(k);
        return;
    };
    st.statuses.put(util.gpa, k, v) catch {
        util.gpa.free(k);
        util.gpa.free(v);
    };
}

fn dropStatus(agent_id: []const u8) void {
    if (st.statuses.fetchSwapRemove(agent_id)) |kv| {
        util.gpa.free(kv.key);
        util.gpa.free(kv.value);
    }
}

fn setCursor(agent_id: []const u8, seq: u64) void {
    if (st.cursors.getPtr(agent_id)) |p| {
        if (seq > p.*) p.* = seq;
        return;
    }
    const k = util.gpa.dupe(u8, agent_id) catch return;
    st.cursors.put(util.gpa, k, seq) catch util.gpa.free(k);
}

fn cursorOf(agent_id: []const u8) u64 {
    return st.cursors.get(agent_id) orelse 0;
}

fn setGeneration(agent_id: []const u8, gen: u32) void {
    if (st.generations.getPtr(agent_id)) |p| {
        p.* = gen;
        return;
    }
    const k = util.gpa.dupe(u8, agent_id) catch return;
    st.generations.put(util.gpa, k, gen) catch util.gpa.free(k);
}

/// Merge a GrokBotAgentLiveState / GrokBotAgentClientState into the cached status.
fn mergeStatusPart(a: Allocator, agent_id: []const u8, field: []const u8, value: Value) void {
    var obj: std.json.ObjectMap = .empty;
    if (st.statuses.get(agent_id)) |old| {
        if (std.json.parseFromSliceLeaky(Value, a, old, .{})) |pv| {
            if (util.obj(pv)) |o| obj = o;
        } else |_| {}
    }
    obj.put(a, field, value) catch return;
    if (eq(field, "live")) {
        if (util.boolean(value, "isRunning")) |run| obj.put(a, "isRunning", .{ .bool = run }) catch {};
    }
    const out = util.stringify(a, .{ .object = obj }) catch return;
    putStatus(agent_id, out);
}

fn clearAll() void {
    var i: usize = 0;
    while (i < st.statuses.count()) : (i += 1) {
        util.gpa.free(st.statuses.keys()[i]);
        util.gpa.free(st.statuses.values()[i]);
    }
    st.statuses.clearRetainingCapacity();
    i = 0;
    while (i < st.cursors.count()) : (i += 1) util.gpa.free(st.cursors.keys()[i]);
    st.cursors.clearRetainingCapacity();
    i = 0;
    while (i < st.generations.count()) : (i += 1) util.gpa.free(st.generations.keys()[i]);
    st.generations.clearRetainingCapacity();
    _ = setString(&st.agents, null);
    _ = setString(&st.box, null);
}

/// Pinned bots (shown as cards on the fleet overview): a JSON array of agent ids.
const pins_key = "grokbot.pins";
const max_pins = 24;

fn writeStatusDoc(a: Allocator, jw: *Jw) !void {
    const creds = loadCreds(a) catch null;
    const pins = (f().store.kvGet(a, pins_key) catch null) orelse "[]";
    try jw.obj();
    try jw.kBool("configured", creds != null);
    try jw.kRaw("pins", pins);
    if (creds) |c| {
        try jw.kStr("source", c.source);
        try jw.kOptInt("tokenExpiresAt", if (tokenExpiryMs(c.access_token)) |x| x else null);
    } else {
        try jw.kRaw("source", null);
        try jw.kRaw("tokenExpiresAt", null);
    }
    st.mu.lockUncancelable(util.io);
    defer st.mu.unlock(util.io);
    try jw.kRaw("account", st.account);
    try jw.key("agents");
    try jw.raw(st.agents orelse "[]");
    try jw.key("statuses");
    try jw.obj();
    var it = st.statuses.iterator();
    while (it.next()) |e| try jw.kRaw(e.key_ptr.*, e.value_ptr.*);
    try jw.end();
    try jw.kRaw("box", st.box);
    try jw.kOptStr("error", st.err);
    try jw.kBool("connected", st.connected);
    try jw.end();
}

pub fn writeDoc(a: Allocator, jw: *Jw) !void {
    return writeStatusDoc(a, jw);
}

/// Build the status document and push it to live clients when it changed.
pub fn publishStatus() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var jw: Jw = undefined;
    jw.init(a);
    writeStatusDoc(a, &jw) catch return;
    const doc = jw.written();
    st.mu.lockUncancelable(util.io);
    var changed = true;
    if (st.last_doc) |old| {
        if (eq(old, doc)) changed = false;
    }
    if (changed) _ = setString(&st.last_doc, doc);
    st.mu.unlock(util.io);
    if (!changed) return;
    var out: Jw = undefined;
    out.init(a);
    out.obj() catch return;
    out.kStr("t", "grok-status") catch return;
    out.key("doc") catch return;
    out.raw(doc) catch return;
    out.end() catch return;
    f().broadcast(out.written());
}

fn broadcastf(comptime fmt: []const u8, args: anytype) void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const msg = std.fmt.allocPrint(a, fmt, args) catch return;
    f().broadcast(msg);
}

fn setError(msg: ?[]const u8) void {
    st.mu.lockUncancelable(util.io);
    const changed = setString(&st.err, msg);
    st.mu.unlock(util.io);
    if (changed) publishStatus();
}

// ---------------------------------------------------------------- transcript decoding

fn decodeB64Json(a: Allocator, b64: []const u8) ?[]const u8 {
    if (b64.len == 0) return null;
    const n = std.base64.standard.Decoder.calcSizeForSlice(b64) catch return null;
    const buf = a.alloc(u8, n) catch return null;
    std.base64.standard.Decoder.decode(buf, b64) catch return null;
    _ = std.json.parseFromSliceLeaky(Value, a, buf, .{}) catch return null;
    return buf;
}

fn writeEntry(a: Allocator, jw: *Jw, e: Value) !void {
    try jw.obj();
    inline for (.{ "seq", "entryKind", "entryId", "updatedSeq", "blobHash" }) |k| {
        if (util.field(e, k)) |v| {
            try jw.key(k);
            try jw.value(v);
        }
    }
    if (util.boolean(e, "bodyOmitted") orelse false) try jw.kBool("bodyOmitted", true);
    if (util.str(e, "body")) |b64| {
        if (decodeB64Json(a, b64)) |txt| {
            try jw.key("body");
            try jw.raw(txt);
        } else try jw.kRaw("body", null);
    } else try jw.kRaw("body", null);
    try jw.end();
}

fn seqNum(v: Value) u64 {
    return switch (v) {
        .string => |s| std.fmt.parseInt(u64, s, 10) catch 0,
        .integer => |i| @intCast(@max(0, i)),
        else => 0,
    };
}

fn maxSeqOf(entries: []const Value) u64 {
    var mx: u64 = 0;
    for (entries) |e| {
        inline for (.{ "seq", "updatedSeq" }) |k| {
            if (util.field(e, k)) |v| {
                const n = seqNum(v);
                if (n > mx) mx = n;
            }
        }
    }
    return mx;
}

fn genOf(v: Value) u32 {
    return switch (v) {
        .integer => |i| @intCast(@max(0, i)),
        .string => |s| std.fmt.parseInt(u32, s, 10) catch 0,
        else => 0,
    };
}

// ---------------------------------------------------------------- live watch

/// Refresh the roster and per-bot statuses.
fn refreshRoster(a: Allocator) !void {
    const ar = try rpc(a, svc, "ListGrokBotAgents", "{\"includeTeamAgents\":true}");
    switch (ar) {
        .err => |e| return setError(try std.fmt.allocPrint(util.gpa, "Grok Bot: {s} ({s}, HTTP {d})", .{ e.message, e.code, e.status })),
        .ok => |b| {
            const pv = std.json.parseFromSliceLeaky(Value, a, b, .{}) catch return;
            var jw: Jw = undefined;
            jw.init(a);
            try jw.arr();
            for (util.arr(pv, "agents") orelse &.{}) |ag| try jw.value(ag);
            try jw.endArr();
            st.mu.lockUncancelable(util.io);
            _ = setString(&st.agents, jw.written());
            st.mu.unlock(util.io);
        },
    }
    const sr = try rpc(a, svc, "ListGrokBotAgentStatuses", "{}");
    switch (sr) {
        .err => |e| return setError(try std.fmt.allocPrint(util.gpa, "Grok Bot: {s}", .{e.message})),
        .ok => |b| {
            const pv = std.json.parseFromSliceLeaky(Value, a, b, .{}) catch return;
            const statuses = util.arr(pv, "statuses") orelse &.{};
            st.mu.lockUncancelable(util.io);
            var seen: std.StringHashMapUnmanaged(void) = .empty;
            defer {
                var kit = seen.keyIterator();
                while (kit.next()) |k| util.gpa.free(k.*);
                seen.deinit(util.gpa);
            }
            for (statuses) |s| {
                const id = util.str(s, "agentId") orelse continue;
                const txt = util.stringify(a, s) catch continue;
                putStatus(id, txt);
                const k = util.gpa.dupe(u8, id) catch continue;
                seen.put(util.gpa, k, {}) catch util.gpa.free(k);
            }
            var i: usize = 0;
            while (i < st.statuses.count()) {
                if (seen.contains(st.statuses.keys()[i])) {
                    i += 1;
                } else {
                    const dead_key = st.statuses.keys()[i];
                    const dead_val = st.statuses.values()[i];
                    _ = st.statuses.swapRemove(dead_key);
                    util.gpa.free(dead_key);
                    util.gpa.free(dead_val);
                }
            }
            st.mu.unlock(util.io);
        },
    }
    st.mu.lockUncancelable(util.io);
    const need_account = st.account == null;
    st.mu.unlock(util.io);
    if (need_account) {
        if (rpc(a, dashboard_svc, "GetMe", "{}")) |me| {
            switch (me) {
                .ok => |b| {
                    st.mu.lockUncancelable(util.io);
                    _ = setString(&st.account, b);
                    st.mu.unlock(util.io);
                },
                .err => {},
            }
        } else |_| {}
    }
    setError(null);
}

// ---------------------------------------------------------------- FTS5 search indexing

var backfill_started = std.atomic.Value(bool).init(false);

fn extractEntrySearchable(a: Allocator, b: Value) struct { role: []const u8, text: []const u8, ts_ms: i64 } {
    const ts_ms = util.int(b, "timestampMs") orelse 0;
    const kind = util.str(b, "kind") orelse "";
    if (eq(kind, "message")) {
        const role = util.str(b, "role") orelse "assistant";
        const content = util.str(b, "content") orelse "";
        return .{ .role = role, .text = content, .ts_ms = ts_ms };
    }
    if (eq(kind, "send-message")) {
        const m = util.field(b, "message") orelse return .{ .role = "assistant", .text = "", .ts_ms = ts_ms };
        const mt = util.str(m, "type") orelse "";
        if (eq(mt, "text")) return .{ .role = "assistant", .text = util.str(m, "content") orelse "", .ts_ms = ts_ms };
        if (eq(mt, "widget")) return .{ .role = "assistant", .text = util.str(util.field(m, "widget"), "prompt") orelse "", .ts_ms = ts_ms };
        if (eq(mt, "auto-review-approval")) {
            const ap = util.field(m, "approval");
            const sum = util.str(ap, "summary") orelse "";
            const cmd = util.str(ap, "command") orelse "";
            const txt = if (cmd.len > 0) std.fmt.allocPrint(a, "{s} {s}", .{ sum, cmd }) catch sum else sum;
            return .{ .role = "assistant", .text = txt, .ts_ms = ts_ms };
        }
        if (eq(mt, "cursor-agent")) return .{ .role = "assistant", .text = util.str(m, "title") orelse util.str(m, "bcId") orelse "", .ts_ms = ts_ms };
        if (eq(mt, "email-draft")) {
            const dr = util.field(m, "draft");
            const sub = util.str(dr, "subject") orelse "";
            const body_s = util.str(dr, "body") orelse "";
            const txt = std.fmt.allocPrint(a, "{s}\n{s}", .{ sub, body_s }) catch sub;
            return .{ .role = "assistant", .text = txt, .ts_ms = ts_ms };
        }
        if (eq(mt, "connector")) return .{ .role = "assistant", .text = util.str(m, "connector") orelse "", .ts_ms = ts_ms };
        if (eq(mt, "attachment")) return .{ .role = "assistant", .text = util.str(m, "file_name") orelse util.str(m, "alt") orelse "", .ts_ms = ts_ms };
        return .{ .role = "assistant", .text = "", .ts_ms = ts_ms };
    }
    if (eq(kind, "mcp-app")) {
        var buf: std.ArrayList(u8) = .empty;
        if (util.str(b, "pluginDisplayName") orelse util.str(b, "serverName")) |pn| {
            buf.appendSlice(a, pn) catch {};
            buf.append(a, ' ') catch {};
        }
        if (util.str(b, "toolName")) |tn| {
            buf.appendSlice(a, tn) catch {};
            buf.append(a, ' ') catch {};
        }
        if (util.str(b, "toolArgumentsJson")) |aj| {
            buf.appendSlice(a, aj[0..@min(aj.len, 1000)]) catch {};
            buf.append(a, ' ') catch {};
        }
        if (util.str(b, "toolResultJson")) |rj| {
            if (std.json.parseFromSliceLeaky(Value, a, rj, .{}) catch null) |rv| {
                if (util.field(rv, "structuredContent")) |sc| {
                    inline for (.{ "custom_id", "name", "title", "overview", "markdown_description" }) |k| {
                        if (util.str(sc, k)) |sv| {
                            buf.appendSlice(a, sv[0..@min(sv.len, 4000)]) catch {};
                            buf.append(a, ' ') catch {};
                        }
                    }
                }
            }
        }
        return .{ .role = "app", .text = buf.items, .ts_ms = ts_ms };
    }
    if (eq(kind, "notice")) return .{ .role = "notice", .text = util.str(b, "text") orelse "", .ts_ms = ts_ms };
    return .{ .role = "other", .text = "", .ts_ms = ts_ms };
}

fn indexRawEntries(a: Allocator, agent_id: []const u8, entries: []const Value) void {
    for (entries) |e| {
        const eid = util.str(e, "entryId") orelse continue;
        const seq: i64 = if (util.field(e, "seq")) |sv| @intCast(seqNum(sv)) else 0;
        const b64 = util.str(e, "body") orelse continue;
        const txt_json = decodeB64Json(a, b64) orelse continue;
        const bv = std.json.parseFromSliceLeaky(Value, a, txt_json, .{}) catch continue;
        const ex = extractEntrySearchable(a, bv);
        if (ex.text.len == 0) continue;
        const capped = ex.text[0..@min(ex.text.len, 16000)];
        f().store.upsertGrokMessage(agent_id, eid, seq, ex.role, capped, ex.ts_ms);
    }
}

fn startBackfillOnce() void {
    if (backfill_started.swap(true, .acq_rel)) return;
    if (std.Thread.spawn(.{}, backfillSearchThread, .{})) |t| t.detach() else |_| backfill_started.store(false, .release);
}

fn backfillSearchThread() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var ids: std.ArrayList([]const u8) = .empty;
    st.mu.lockUncancelable(util.io);
    if (st.agents) |raw| {
        if (std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch null) |arr| {
            if (arr == .array) for (arr.array.items) |ag| {
                if (util.str(ag, "agentId")) |id| ids.append(a, a.dupe(u8, id) catch continue) catch {};
            };
        }
    }
    st.mu.unlock(util.io);
    for (ids.items) |aid| {
        var before_seq: ?u64 = null;
        var page: usize = 0;
        while (page < 40) : (page += 1) {
            var p_arena: std.heap.ArenaAllocator = .init(util.gpa);
            defer p_arena.deinit();
            const pa = p_arena.allocator();
            var bj: Jw = undefined;
            bj.init(pa);
            bj.obj() catch break;
            bj.kStr("agentId", aid) catch break;
            bj.kInt("limit", 200) catch break;
            if (before_seq) |bs| {
                const s = std.fmt.allocPrint(pa, "{d}", .{bs}) catch break;
                bj.kStr("beforeSeq", s) catch break;
            }
            bj.end() catch break;
            const r = rpc(pa, svc, "ListGrokBotTranscriptEntries", bj.written()) catch break;
            const body_text = switch (r) {
                .ok => |b| b,
                .err => break,
            };
            const pv = std.json.parseFromSliceLeaky(Value, pa, body_text, .{}) catch break;
            const entries = util.arr(pv, "entries") orelse break;
            if (entries.len == 0) break;
            indexRawEntries(pa, aid, entries);
            var min_seq: u64 = std.math.maxInt(u64);
            for (entries) |e| {
                if (util.field(e, "seq")) |sv| {
                    const n = seqNum(sv);
                    if (n > 0 and n < min_seq) min_seq = n;
                }
            }
            if (min_seq == std.math.maxInt(u64) or min_seq <= 1) break;
            if (before_seq != null and min_seq >= before_seq.?) break;
            before_seq = min_seq;
        }
    }
}

pub fn writeSearchHits(a: Allocator, jw: *Jw, q: []const u8, agent_id: ?[]const u8, limit: i64) !void {
    try f().store.searchGrokMessagesJson(a, jw, q, agent_id, limit);
}
/// Give each bot a starting cursor so the first watch does not replay whole transcripts.
fn seedCursors(a: Allocator) void {
    var ids: std.ArrayList([]const u8) = .empty;
    defer ids.deinit(a);
    st.mu.lockUncancelable(util.io);
    var it = st.statuses.iterator();
    while (it.next()) |e| {
        if (st.cursors.get(e.key_ptr.*) == null) {
            ids.append(a, a.dupe(u8, e.key_ptr.*) catch continue) catch {};
        }
    }
    st.mu.unlock(util.io);
    for (ids.items) |id| {
        const body_json = std.fmt.allocPrint(a, "{{\"agentId\":{f},\"limit\":30}}", .{std.json.fmt(id, .{})}) catch continue;
        const r = rpc(a, svc, "ListGrokBotTranscriptEntries", body_json) catch continue;
        switch (r) {
            .err => continue,
            .ok => |b| {
                const pv = std.json.parseFromSliceLeaky(Value, a, b, .{}) catch continue;
                const entries = util.arr(pv, "entries") orelse &.{};
                const gen = if (util.field(pv, "generation")) |g| genOf(g) else 0;
                indexRawEntries(a, id, entries);
                st.mu.lockUncancelable(util.io);
                setCursor(id, maxSeqOf(entries));
                setGeneration(id, gen);
                st.mu.unlock(util.io);
            },
        }
    }
}

fn watchOnce() !void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const c = (try loadCreds(a)) orelse return;

    var req_jw: Jw = undefined;
    req_jw.init(a);
    try req_jw.obj();
    try req_jw.key("cursors");
    try req_jw.arr();
    var any = false;
    st.mu.lockUncancelable(util.io);
    var it = st.statuses.iterator();
    while (it.next()) |e| {
        any = true;
        try req_jw.obj();
        try req_jw.kStr("agentId", e.key_ptr.*);
        try req_jw.kInt("generation", @intCast(st.generations.get(e.key_ptr.*) orelse 0));
        try req_jw.kStr("afterUpdatedSeq", try std.fmt.allocPrint(a, "{d}", .{cursorOf(e.key_ptr.*)}));
        try req_jw.kStr("sessionId", "");
        try req_jw.end();
    }
    st.mu.unlock(util.io);
    if (!any) return;
    try req_jw.endArr();
    try req_jw.kBool("includeUnlistedAgents", true);
    try req_jw.kInt("inlineBodyMaxBytes", 1 << 20);
    try req_jw.end();

    const url = try std.fmt.allocPrint(a, "{s}/{s}/WatchGrokBotTranscripts", .{ base, svc });
    const uri = try std.Uri.parse(url);
    const hs = try headersFor(a, c);
    net.refreshTls(&net.client);
    var creq = net.client.request(.POST, uri, .{
        .headers = .{
            .authorization = .{ .override = try authHeader(a, c) },
            .content_type = .{ .override = "application/connect+json" },
            .user_agent = .{ .override = ua },
            .accept_encoding = .{ .override = "identity" },
        },
        .extra_headers = hs,
        .keep_alive = false,
    }) catch |e| return setError(try std.fmt.allocPrint(util.gpa, "Grok Bot stream: {s}", .{@errorName(e)}));
    defer creq.deinit();

    const payload_json = req_jw.written();
    const payload = try a.alloc(u8, 5 + payload_json.len);
    payload[0] = 0;
    payload[1] = @intCast((payload_json.len >> 24) & 0xff);
    payload[2] = @intCast((payload_json.len >> 16) & 0xff);
    payload[3] = @intCast((payload_json.len >> 8) & 0xff);
    payload[4] = @intCast(payload_json.len & 0xff);
    @memcpy(payload[5..], payload_json);
    creq.sendBodyComplete(payload) catch |e| return setError(try std.fmt.allocPrint(util.gpa, "Grok Bot stream: {s}", .{@errorName(e)}));
    var redirect: [4096]u8 = undefined;
    var resp = creq.receiveHead(&redirect) catch |e| return setError(try std.fmt.allocPrint(util.gpa, "Grok Bot stream: {s}", .{@errorName(e)}));
    if (resp.head.status != .ok) {
        var tb0: [8192]u8 = undefined;
        const rd0 = resp.reader(&tb0);
        const b = rd0.allocRemaining(a, .limited(64 << 10)) catch "";
        return setError(try std.fmt.allocPrint(util.gpa, "Grok Bot stream HTTP {d}: {s}", .{ @intFromEnum(resp.head.status), b[0..@min(b.len, 200)] }));
    }
    var tb: [16 << 10]u8 = undefined;
    const rd = resp.reader(&tb);
    st.mu.lockUncancelable(util.io);
    st.connected = true;
    const my_gen = st.watch_gen;
    st.mu.unlock(util.io);
    publishStatus();
    setError(null);

    while (true) {
        const head = rd.take(5) catch break;
        const flags = head[0];
        const len: u32 = (@as(u32, head[1]) << 24) | (@as(u32, head[2]) << 16) | (@as(u32, head[3]) << 8) | @as(u32, head[4]);
        if (len > (16 << 20)) break;
        const buf = a.alloc(u8, len) catch break;
        if (len > 0) rd.readSliceAll(buf) catch break;
        if (flags & 0x02 != 0) break;
        if (len == 0) continue;
        handleFrame(a, buf);
        st.mu.lockUncancelable(util.io);
        const restart = st.watch_gen != my_gen;
        st.mu.unlock(util.io);
        if (restart) break;
    }
    st.mu.lockUncancelable(util.io);
    st.connected = false;
    st.mu.unlock(util.io);
    publishStatus();
}

fn handleFrame(a: Allocator, buf: []const u8) void {
    const pv = std.json.parseFromSliceLeaky(Value, a, buf, .{}) catch return;
    if (util.field(pv, "rows")) |rows| {
        const agent_id = util.str(rows, "agentId") orelse return;
        const sid = util.str(rows, "sessionId") orelse "";
        const entries = util.arr(rows, "entries") orelse &.{};
        const deletes = util.arr(rows, "deletes") orelse &.{};
        const replay = util.boolean(rows, "replay") orelse false;
        indexRawEntries(a, agent_id, entries);
        for (deletes) |d| if (util.str(d, "entryId")) |eid| f().store.deleteGrokMessage(agent_id, eid);
        st.mu.lockUncancelable(util.io);
        setCursor(agent_id, maxSeqOf(entries));
        st.mu.unlock(util.io);
        var jw: Jw = undefined;
        jw.init(a);
        jw.obj() catch return;
        jw.kStr("t", "grok-rows") catch return;
        jw.kStr("agentId", agent_id) catch return;
        jw.kStr("sessionId", sid) catch return;
        jw.kBool("replay", replay) catch return;
        jw.key("entries") catch return;
        jw.arr() catch return;
        for (entries) |e| writeEntry(a, &jw, e) catch return;
        jw.endArr() catch return;
        jw.key("deletes") catch return;
        jw.arr() catch return;
        for (deletes) |d| jw.value(d) catch return;
        jw.endArr() catch return;
        jw.end() catch return;
        f().broadcast(jw.written());
        return;
    }
    if (util.field(pv, "agentState")) |as| {
        st.mu.lockUncancelable(util.io);
        for (util.arr(as, "live") orelse &.{}) |l| {
            const id = util.str(l, "agentId") orelse continue;
            mergeStatusPart(a, id, "live", l);
        }
        for (util.arr(as, "client") orelse &.{}) |cl| {
            const id = util.str(cl, "agentId") orelse continue;
            mergeStatusPart(a, id, "client", cl);
        }
        st.mu.unlock(util.io);
        publishStatus();
        return;
    }
    if (util.field(pv, "cleared")) |cl| {
        const id = util.str(cl, "agentId") orelse return;
        f().store.clearGrokMessages(id);
        st.mu.lockUncancelable(util.io);
        if (st.cursors.getPtr(id)) |p| p.* = 0;
        if (util.field(cl, "newGeneration")) |g| setGeneration(id, genOf(g));
        st.mu.unlock(util.io);
        broadcastf("{{\"t\":\"grok-reset\",\"agentId\":{f}}}", .{std.json.fmt(id, .{})});
        return;
    }
    if (util.field(pv, "cursorTooOld")) |co| {
        const id = util.str(co, "agentId") orelse return;
        st.mu.lockUncancelable(util.io);
        if (st.cursors.getPtr(id)) |p| p.* = 0;
        st.mu.unlock(util.io);
        broadcastf("{{\"t\":\"grok-reset\",\"agentId\":{f}}}", .{std.json.fmt(id, .{})});
        return;
    }
    if (util.field(pv, "turnFailed")) |tf| {
        const id = util.str(tf, "agentId") orelse return;
        const summary = util.str(tf, "summary") orelse "The bot's turn failed";
        var jw: Jw = undefined;
        jw.init(a);
        jw.obj() catch return;
        jw.kStr("t", "grok-turn-failed") catch return;
        jw.kStr("agentId", id) catch return;
        jw.kOptStr("sessionId", util.str(tf, "sessionId")) catch return;
        jw.kStr("summary", summary[0..@min(summary.len, 2000)]) catch return;
        jw.kOptStr("code", util.str(tf, "code")) catch return;
        jw.kOptStr("turnId", util.str(tf, "turnId")) catch return;
        jw.end() catch return;
        f().broadcast(jw.written());
        const msg = std.fmt.allocPrint(a, "Grok Bot turn failed: {s}", .{summary[0..@min(summary.len, 200)]}) catch return;
        f().toast("warn", msg);
        return;
    }
    if (util.field(pv, "boxState")) |bs| {
        if (util.field(bs, "state")) |state| {
            const txt = util.stringify(a, state) catch return;
            st.mu.lockUncancelable(util.io);
            const changed = setString(&st.box, txt);
            st.mu.unlock(util.io);
            if (changed) publishStatus();
        }
        return;
    }
    if (util.field(pv, "rosterChanged")) |rc| {
        const kind = util.str(rc, "kind") orelse "";
        if (std.mem.find(u8, kind, "REMOVED") != null) {
            if (util.str(rc, "agentId")) |id| {
                st.mu.lockUncancelable(util.io);
                dropStatus(id);
                st.mu.unlock(util.io);
            }
        } else if (util.field(rc, "agent")) |ag| {
            if (util.str(ag, "agentId")) |id| {
                const txt = util.stringify(a, ag) catch "";
                if (txt.len > 0) {
                    st.mu.lockUncancelable(util.io);
                    putStatus(id, txt);
                    st.mu.unlock(util.io);
                }
            }
        }
        publishStatus();
        return;
    }
    if (util.field(pv, "agentStateChanged")) |asc| {
        const id = util.str(asc, "agentId") orelse return;
        const body_json = std.fmt.allocPrint(a, "{{\"agentIds\":[{f}]}}", .{std.json.fmt(id, .{})}) catch return;
        const r = rpc(a, svc, "ListGrokBotAgentStatuses", body_json) catch return;
        switch (r) {
            .ok => |b| {
                const p2 = std.json.parseFromSliceLeaky(Value, a, b, .{}) catch return;
                st.mu.lockUncancelable(util.io);
                for (util.arr(p2, "statuses") orelse &.{}) |s| {
                    const sid = util.str(s, "agentId") orelse continue;
                    const txt = util.stringify(a, s) catch continue;
                    putStatus(sid, txt);
                }
                st.mu.unlock(util.io);
                publishStatus();
            },
            .err => {},
        }
        return;
    }
    if (util.field(pv, "connected")) |_| {
        st.mu.lockUncancelable(util.io);
        st.connected = true;
        st.mu.unlock(util.io);
        publishStatus();
        return;
    }
}

/// Watcher thread: keeps a live transcript stream open, reconnecting forever.
pub fn poller() void {
    var backoff: i64 = 1000;
    while (true) {
        var arena: std.heap.ArenaAllocator = .init(util.gpa);
        const a = arena.allocator();
        var creds = loadCreds(a) catch null;
        if (creds == null) {
            // First run: adopt an exported ~/.grokbot/credentials.json automatically.
            if (readCredsFile(a)) |raw| {
                if (try parseCredsJson(a, raw)) |c| {
                    var c2 = c;
                    c2.source = "file";
                    storeCreds(c2) catch {};
                    creds = loadCreds(a) catch null;
                    f().store.audit("hub", "grokbot.account.import", null, null, "auto", util.nowMs());
                }
            }
        }
        if (creds == null) {
            arena.deinit();
            st.mu.lockUncancelable(util.io);
            if (st.agents != null or st.statuses.count() > 0) clearAll();
            st.connected = false;
            st.mu.unlock(util.io);
            publishStatus();
            util.sleepMs(15_000);
            continue;
        }
        refreshRoster(a) catch {};
        seedCursors(a);
        startBackfillOnce();
        arena.deinit();
        watchOnce() catch {};
        util.sleepMs(backoff);
        if (backoff < 20_000) backoff *= 2;
    }
}

/// Force the watcher to reconnect (credentials changed, manual refresh).
pub fn poke() void {
    st.mu.lockUncancelable(util.io);
    st.watch_gen += 1;
    st.mu.unlock(util.io);
}

// ---------------------------------------------------------------- API

fn validAgentId(s: []const u8) bool {
    if (s.len == 0 or s.len > 80) return false;
    for (s) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_')) return false;
    return true;
}

fn validEntryId(s: []const u8) bool {
    if (s.len == 0 or s.len > 200) return false;
    for (s) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_' or ch == ':' or ch == '.')) return false;
    return true;
}

/// Verify freshly stored credentials and cache the account document.
fn verifyAccount(a: Allocator, req: *Request) !bool {
    const me = try rpc(a, dashboard_svc, "GetMe", "{}");
    switch (me) {
        .err => |e| {
            const b = try std.fmt.allocPrint(a, "{{\"error\":{{\"code\":\"grokbot/verify-failed\",\"message\":{f}}}}}", .{std.json.fmt(e.message, .{})});
            try server.respondJson(req, if (e.status == 401 or e.status == 403) .unauthorized else .bad_gateway, b);
            return false;
        },
        .ok => |b| {
            st.mu.lockUncancelable(util.io);
            _ = setString(&st.account, b);
            st.mu.unlock(util.io);
            return true;
        },
    }
}

pub fn api(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    const m = req.method;
    if (s.len == 0 and (m == .GET or m == .HEAD)) {
        var jw: Jw = undefined;
        jw.init(a);
        try writeStatusDoc(a, &jw);
        return server.respondJson(req, .ok, jw.written());
    }
    if (eq(s[0], "account")) {
        if (s.len == 1 and m == .DELETE) {
            try f().store.kvSet(kv_key, "{}");
            st.mu.lockUncancelable(util.io);
            clearAll();
            _ = setString(&st.account, null);
            _ = setString(&st.err, null);
            _ = setString(&st.last_doc, null);
            st.connected = false;
            st.mu.unlock(util.io);
            poke();
            f().store.audit(actor, "grokbot.account.clear", null, null, null, util.nowMs());
            var jw: Jw = undefined;
            jw.init(a);
            try writeStatusDoc(a, &jw);
            return server.respondJson(req, .ok, jw.written());
        }
        if (s.len == 1 and m == .POST) {
            const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
            var c = (try parseCredsJson(a, try util.stringify(a, v))) orelse return server.respondError(req, .bad_request, "grokbot/bad-credentials", "expected {\"accessToken\",\"machineId\",\"teamId\"}");
            if (c.access_token.len < 40) return server.respondError(req, .bad_request, "grokbot/bad-credentials", "accessToken looks too short");
            c.source = "settings";
            try storeCreds(c);
            if (!try verifyAccount(a, req)) return;
            poke();
            f().store.audit(actor, "grokbot.account.connect", null, null, null, util.nowMs());
            var jw: Jw = undefined;
            jw.init(a);
            try writeStatusDoc(a, &jw);
            return server.respondJson(req, .ok, jw.written());
        }
        if (s.len == 2 and eq(s[1], "import") and m == .POST) {
            const raw = readCredsFile(a) orelse return server.respondError(req, .not_found, "grokbot/no-file", "no ~/.grokbot/credentials.json on this host; export it on the machine that runs Grok Bot (node cli.mjs credentials) and copy it to ~/.grokbot/credentials.json here (chmod 600)");
            var c = (try parseCredsJson(a, raw)) orelse return server.respondError(req, .bad_request, "grokbot/bad-credentials", "that file has no accessToken");
            c.source = "file";
            try storeCreds(c);
            if (!try verifyAccount(a, req)) return;
            poke();
            f().store.audit(actor, "grokbot.account.import", null, null, null, util.nowMs());
            var jw: Jw = undefined;
            jw.init(a);
            try writeStatusDoc(a, &jw);
            return server.respondJson(req, .ok, jw.written());
        }
        return server.respondError(req, .not_found, "not-found", "unknown endpoint");
    }
    if (eq(s[0], "refresh") and m == .POST) {
        poke();
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    if (eq(s[0], "pins") and s.len == 1) {
        if (m == .GET) {
            const pins = (try f().store.kvGet(a, pins_key)) orelse "[]";
            return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"pins\":{s}}}", .{pins}));
        }
        if (m == .POST or m == .PUT) {
            const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
            const ids = util.arr(v, "agentIds") orelse return server.respondError(req, .bad_request, "bad-request", "agentIds array required");
            var jw: Jw = undefined;
            jw.init(a);
            try jw.arr();
            var kept: std.ArrayList([]const u8) = .empty;
            for (ids) |x| {
                const id = switch (x) {
                    .string => |y| y,
                    else => continue,
                };
                if (!validAgentId(id) or kept.items.len >= max_pins) continue;
                var dup = false;
                for (kept.items) |k| if (eq(k, id)) {
                    dup = true;
                };
                if (dup) continue;
                try kept.append(a, id);
                try jw.str(id);
            }
            try jw.endArr();
            try f().store.kvSet(pins_key, jw.written());
            f().store.audit(actor, "grokbot.pins", null, null, jw.written()[0..@min(jw.written().len, 800)], util.nowMs());
            publishStatus();
            return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"pins\":{s}}}", .{jw.written()}));
        }
        return server.respondError(req, .method_not_allowed, "method", "method not allowed");
    }
    if (eq(s[0], "attachment") and (m == .GET or m == .HEAD)) return attachment(req);
    if (eq(s[0], "upload") and m == .POST) return upload(req, actor);
    if (eq(s[0], "search") and m == .GET) {
        const qraw = util.queryParam(req.query, "q") orelse "";
        const q = try util.urlDecode(a, qraw);
        const aid_raw = util.queryParam(req.query, "agentId");
        const aid = if (aid_raw) |x| blk: {
            const d = try util.urlDecode(a, x);
            break :blk if (d.len > 0 and validAgentId(d)) d else null;
        } else null;
        const limit: i64 = if (util.queryParam(req.query, "limit")) |x| std.fmt.parseInt(i64, x, 10) catch 30 else 30;
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.key("items");
        try writeSearchHits(a, &jw, q, aid, limit);
        try jw.kInt("indexedCount", f().store.grokMessageCount(aid));
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }
    if (eq(s[0], "connectors")) {
        if (s.len == 1 and m == .GET) {
            const r = try rpc(a, dashboard_svc, "GetAvailableMcpServers", "{}");
            return respondRpc(req, r);
        }
        if (s.len == 2 and eq(s[1], "status") and m == .POST) {
            const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
            const status_only = util.boolean(v, "statusOnly") orelse false;
            const force_reauth = util.boolean(v, "forceReauth") orelse false;
            var bj: Jw = undefined;
            bj.init(a);
            try bj.obj();
            var has_target = false;
            var audit_target: []const u8 = "";
            if (util.int(v, "serverId")) |sid| {
                if (sid > 0) {
                    try bj.key("serverIds");
                    try bj.arr();
                    try bj.int(sid);
                    try bj.endArr();
                    has_target = true;
                    audit_target = try std.fmt.allocPrint(a, "{d}", .{sid});
                }
            } else if (util.str(v, "serverId")) |sid_s| {
                if (std.fmt.parseInt(i64, sid_s, 10) catch null) |sid| {
                    if (sid > 0) {
                        try bj.key("serverIds");
                        try bj.arr();
                        try bj.int(sid);
                        try bj.endArr();
                        has_target = true;
                        audit_target = sid_s;
                    }
                }
            }
            if (!has_target) {
                if (util.str(v, "serverIdentifier")) |ident| {
                    if (ident.len > 0 and ident.len <= 200) {
                        try bj.key("serverIdentifiers");
                        try bj.arr();
                        try bj.str(ident);
                        try bj.endArr();
                        has_target = true;
                        audit_target = ident;
                    }
                }
            }
            if (!has_target) return server.respondError(req, .bad_request, "bad-request", "serverId or serverIdentifier required");
            if (util.str(v, "agentId")) |aid| if (validAgentId(aid)) try bj.kStr("grokBotAgentId", aid);
            if (status_only) {
                try bj.kBool("statusOnly", true);
                try bj.kBool("userInitiated", false);
            } else {
                try bj.kStr("oauthRedirectUri", "https://www.cursor.com/agents/mcp/oauth/callback");
                try bj.kBool("userInitiated", true);
                if (force_reauth) try bj.kBool("forceReauth", true);
            }
            try bj.end();
            const r = try rpc(a, dashboard_svc, "CheckHttpMcpStatus", bj.written());
            if (!status_only) f().store.audit(actor, "grokbot.connector.auth", null, util.str(v, "agentId"), audit_target, util.nowMs());
            return respondRpc(req, r);
        }
        return server.respondError(req, .method_not_allowed, "method", "method not allowed");
    }
    if (eq(s[0], "mcp") and s.len == 2 and eq(s[1], "settings") and m == .GET) {
        const r = try rpc(a, svc, "GetGrokBotUserMcpSettings", "{}");
        return respondRpc(req, r);
    }
    if (!eq(s[0], "agents")) return server.respondError(req, .not_found, "not-found", "unknown endpoint");
    if (s.len == 1 and m == .GET) {
        var jw: Jw = undefined;
        jw.init(a);
        try writeStatusDoc(a, &jw);
        return server.respondJson(req, .ok, jw.written());
    }
    if (s.len < 2 or !validAgentId(s[1])) return server.respondError(req, .bad_request, "bad-id", "bad agent id");
    const agent_id = s[1];
    const action = if (s.len >= 3) s[2] else "";
    if (eq(action, "entries") and m == .GET) {
        const limit = if (util.queryParam(req.query, "limit")) |x| std.fmt.parseInt(u32, x, 10) catch 50 else 50;
        const before = util.queryParam(req.query, "beforeSeq");
        const session = util.queryParam(req.query, "sessionId") orelse "";
        var bj: Jw = undefined;
        bj.init(a);
        try bj.obj();
        try bj.kStr("agentId", agent_id);
        try bj.kInt("limit", @max(@as(i64, 1), @min(@as(i64, @intCast(limit)), 200)));
        if (before) |bs| if (bs.len > 0) try bj.kStr("beforeSeq", try util.urlDecode(a, bs));
        if (session.len > 0) try bj.kStr("sessionId", try util.urlDecode(a, session));
        try bj.end();
        const r = try rpc(a, svc, "ListGrokBotTranscriptEntries", bj.written());
        const body_text = switch (r) {
            .ok => |b| b,
            .err => |e| return server.respondError(req, if (e.status == 401) .unauthorized else .bad_gateway, e.code, e.message),
        };
        const pv = std.json.parseFromSliceLeaky(Value, a, body_text, .{}) catch return server.respondError(req, .bad_gateway, "grokbot/bad-response", "unexpected response");
        const raw_entries = util.arr(pv, "entries") orelse &.{};
        indexRawEntries(a, agent_id, raw_entries);
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.key("entries");
        try jw.arr();
        for (raw_entries) |e| try writeEntry(a, &jw, e);
        try jw.endArr();
        inline for (.{ "generation", "updatedSeqLocked", "unreadAnchor", "cloudAgentPeerIds" }) |k| {
            if (util.field(pv, k)) |v| {
                try jw.key(k);
                try jw.value(v);
            }
        }
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }
    if (eq(action, "messages") and m == .POST) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const text = util.str(v, "text") orelse return server.respondError(req, .bad_request, "bad-request", "text required");
        if (std.mem.trim(u8, text, " \r\n\t").len == 0) return server.respondError(req, .bad_request, "bad-request", "empty message");
        const creds = (try loadCreds(a)) orelse return notConfigured(req);
        var bj: Jw = undefined;
        bj.init(a);
        try bj.obj();
        try bj.kStr("agentId", agent_id);
        try bj.kStr("messageId", util.str(v, "messageId") orelse try uuid(a));
        try bj.kStr("text", text);
        try bj.kStr("sentAtMs", try std.fmt.allocPrint(a, "{d}", .{util.nowMs()}));
        try bj.kInt("initiator", 1);
        try bj.kInt("sendSource", 1);
        try bj.kInt("source", 1);
        if (creds.machine_id.len > 0) try bj.kStr("machineId", creds.machine_id);
        if (util.str(v, "sessionId")) |x| if (x.len > 0) try bj.kStr("sessionId", x);
        if (util.str(v, "replyToId")) |x| if (x.len > 0) try bj.kStr("replyToId", x);
        if (util.arr(v, "attachmentPaths")) |paths| {
            try bj.key("attachmentPaths");
            try bj.arr();
            for (paths) |p| if (p == .string) try bj.str(p.string);
            try bj.endArr();
            try bj.key("attachmentNames");
            try bj.arr();
            for (util.arr(v, "attachmentNames") orelse &.{}) |n| if (n == .string) try bj.str(n.string);
            try bj.endArr();
        }
        try bj.end();
        const r = try rpc(a, svc, "SendGrokBotUserMessage", bj.written());
        const body_text = switch (r) {
            .ok => |b| b,
            .err => |e| return server.respondError(req, if (e.status == 401) .unauthorized else .bad_gateway, e.code, e.message),
        };
        const pv = std.json.parseFromSliceLeaky(Value, a, body_text, .{}) catch null;
        if (util.field(pv, "refusal")) |ref| {
            const msg = util.str(ref, "message") orelse "the bot refused the message";
            const code = util.str(ref, "failureCode") orelse "refused";
            f().store.audit(actor, "grokbot.message.refused", null, agent_id, msg, util.nowMs());
            const b = try std.fmt.allocPrint(a, "{{\"error\":{{\"code\":{f},\"message\":{f}}}}}", .{ std.json.fmt(code, .{}), std.json.fmt(msg, .{}) });
            return server.respondJson(req, .bad_gateway, b);
        }
        f().store.audit(actor, "grokbot.message.send", null, agent_id, text[0..@min(text.len, 1200)], util.nowMs());
        return server.respondJson(req, .ok, body_text);
    }
    if (eq(action, "interrupt") and m == .POST) {
        var bj: Jw = undefined;
        bj.init(a);
        try bj.obj();
        try bj.kStr("agentId", agent_id);
        try bj.kStr("reason", "user interrupted from DSH Fleet");
        try bj.end();
        const r = try rpc(a, svc, "InterruptGrokBotAgentRun", bj.written());
        f().store.audit(actor, "grokbot.interrupt", null, agent_id, null, util.nowMs());
        return respondRpc(req, r);
    }
    if (eq(action, "read") and m == .POST) {
        const v = body(req);
        var bj: Jw = undefined;
        bj.init(a);
        try bj.obj();
        try bj.kStr("agentId", agent_id);
        if (util.boolean(v, "markUnread") orelse false) try bj.kBool("markUnread", true) else try bj.kBool("markRead", true);
        try bj.end();
        const r = try rpc(a, svc, "SetGrokBotAgentClientState", bj.written());
        return respondRpc(req, r);
    }
    if (eq(action, "react") and m == .POST) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const entry_id = util.str(v, "entryId") orelse return server.respondError(req, .bad_request, "bad-request", "entryId required");
        const emoji = util.str(v, "emoji") orelse return server.respondError(req, .bad_request, "bad-request", "emoji required");
        if (!validEntryId(entry_id)) return server.respondError(req, .bad_request, "bad-id", "bad entry id");
        var bj: Jw = undefined;
        bj.init(a);
        try bj.obj();
        try bj.kStr("agentId", agent_id);
        try bj.kStr("entryId", entry_id);
        try bj.kStr("emoji", emoji[0..@min(emoji.len, 16)]);
        if (util.str(v, "sessionId")) |x| if (x.len > 0) try bj.kStr("sessionId", x);
        try bj.end();
        const r = try rpc(a, svc, "ReactToGrokBotMessage", bj.written());
        f().store.audit(actor, "grokbot.react", null, agent_id, emoji, util.nowMs());
        return respondRpc(req, r);
    }
    if (eq(action, "widgets") and s.len >= 4 and m == .POST) {
        if (!validEntryId(s[3])) return server.respondError(req, .bad_request, "bad-id", "bad entry id");
        const v = body(req);
        var bj: Jw = undefined;
        bj.init(a);
        try bj.obj();
        try bj.kStr("agentId", agent_id);
        try bj.kStr("entryId", s[3]);
        if (s.len >= 5 and eq(s[4], "dismiss")) {
            const r = try rpc(a, svc, "DismissGrokBotWidget", bj.written());
            f().store.audit(actor, "grokbot.widget.dismiss", null, agent_id, s[3], util.nowMs());
            return respondRpc(req, r);
        }
        const value = util.str(v, "value") orelse return server.respondError(req, .bad_request, "bad-request", "value required");
        try bj.kStr("value", value);
        try bj.end();
        const r = try rpc(a, svc, "RespondGrokBotWidget", bj.written());
        f().store.audit(actor, "grokbot.widget.respond", null, agent_id, value[0..@min(value.len, 500)], util.nowMs());
        return respondRpc(req, r);
    }
    if (eq(action, "approvals") and s.len >= 4 and m == .POST) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const res = util.str(v, "resolution") orelse "approve";
        const num: i64 = if (eq(res, "deny")) 2 else if (eq(res, "always")) 3 else 1;
        var bj: Jw = undefined;
        bj.init(a);
        try bj.obj();
        try bj.kStr("agentId", agent_id);
        try bj.kStr("requestId", s[3]);
        try bj.kInt("resolution", num);
        if (util.str(v, "approvedCommand")) |x| try bj.kStr("approvedCommand", x);
        try bj.end();
        const r = try rpc(a, svc, "ResolveGrokBotAutoReviewApproval", bj.written());
        f().store.audit(actor, "grokbot.approval", null, agent_id, res, util.nowMs());
        return respondRpc(req, r);
    }
    if (eq(action, "secrets") and s.len >= 4 and m == .POST) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const value = util.str(v, "value") orelse return server.respondError(req, .bad_request, "bad-request", "value required");
        var bj: Jw = undefined;
        bj.init(a);
        try bj.obj();
        try bj.kStr("agentId", agent_id);
        try bj.kStr("entryId", s[3]);
        try bj.kStr("value", value);
        try bj.end();
        const r = try rpc(a, svc, "SubmitGrokBotSecret", bj.written());
        f().store.audit(actor, "grokbot.secret.submit", null, agent_id, s[3], util.nowMs());
        return respondRpc(req, r);
    }
    if (eq(action, "feedback") and m == .POST) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const entry_id = util.str(v, "entryId") orelse return server.respondError(req, .bad_request, "bad-request", "entryId required");
        const up = util.boolean(v, "up") orelse true;
        var bj: Jw = undefined;
        bj.init(a);
        try bj.obj();
        try bj.kStr("agentId", agent_id);
        try bj.kStr("entryId", entry_id);
        try bj.kInt("action", if (up) @as(i64, 1) else 2);
        try bj.end();
        const r = try rpc(a, svc, "VoteGrokBotFeedback", bj.written());
        return respondRpc(req, r);
    }
    if (eq(action, "mcp-app") and s.len >= 4 and m == .POST) {
        const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const entry_id = util.str(v, "entryId") orelse return server.respondError(req, .bad_request, "bad-request", "entryId required");
        if (entry_id.len == 0 or entry_id.len > 512) return server.respondError(req, .bad_request, "bad-id", "bad entry id");
        const session_id = util.str(v, "sessionId") orelse "";
        if (eq(s[3], "document")) {
            var bj: Jw = undefined;
            bj.init(a);
            try bj.obj();
            try bj.kStr("agentId", agent_id);
            try bj.kStr("sessionId", session_id);
            try bj.kStr("entryId", entry_id);
            try bj.end();
            const r = try rpc(a, svc, "ReadGrokBotMcpAppDocument", bj.written());
            return respondRpc(req, r);
        }
        if (eq(s[3], "tool")) {
            const tool_name = util.str(v, "toolName") orelse return server.respondError(req, .bad_request, "bad-request", "toolName required");
            if (tool_name.len == 0 or tool_name.len > 200) return server.respondError(req, .bad_request, "bad-request", "bad toolName");
            const args_json = util.str(v, "argumentsJson") orelse "{}";
            const user_activated = util.boolean(v, "userActivated") orelse false;
            var bj: Jw = undefined;
            bj.init(a);
            try bj.obj();
            try bj.kStr("agentId", agent_id);
            try bj.kStr("sessionId", session_id);
            try bj.kStr("entryId", entry_id);
            try bj.kStr("toolName", tool_name);
            try bj.kStr("argumentsJson", args_json);
            try bj.kBool("userActivated", user_activated);
            try bj.end();
            const r = try rpc(a, svc, "CallGrokBotMcpAppTool", bj.written());
            f().store.audit(actor, "grokbot.mcp_app.tool", null, agent_id, tool_name, util.nowMs());
            return respondRpc(req, r);
        }
    }
    if (eq(action, "plugins") and m == .GET) {
        const raw_body = try fetchAgentPluginsRaw(a, agent_id) orelse return server.respondError(req, .bad_gateway, "grokbot/plugins-failed", "could not fetch agent plugins");
        var jw: Jw = undefined;
        jw.init(a);
        try writeSanitizedPlugins(a, &jw, raw_body);
        return server.respondJson(req, .ok, jw.written());
    }
    if (eq(action, "mcp") and s.len >= 4 and m == .POST) {
        if (eq(s[3], "attach")) return attachAgentMcp(req, agent_id, actor);
        if (eq(s[3], "detach")) return detachAgentMcp(req, agent_id, actor);
    }
    const info = .{
        .{ "todos", "ListGrokBotAgentTodos" },
        .{ "automations", "ListGrokBotAgentAutomations" },
        .{ "subagents", "ListGrokBotSubagents" },
        .{ "tasks", "ListGrokBotAgentTasks" },
        .{ "sessions", "ListGrokBotAgentSessions" },
    };
    inline for (info) |pair| {
        if (eq(action, pair[0]) and m == .GET) {
            const body_json = try std.fmt.allocPrint(a, "{{\"agentId\":{f}}}", .{std.json.fmt(agent_id, .{})});
            const r = try rpc(a, svc, pair[1], body_json);
            return respondRpc(req, r);
        }
    }
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

// ---------------------------------------------------------------- agent plugins & custom MCP

fn fetchAgentPluginsRaw(a: Allocator, agent_id: []const u8) !?[]const u8 {
    const q1 = try std.fmt.allocPrint(a, "{{\"agentId\":{f},\"includeMcpConfig\":true}}", .{std.json.fmt(agent_id, .{})});
    const r1 = try rpc(a, svc, "GetGrokBotAgentPlugins", q1);
    switch (r1) {
        .ok => |b| return b,
        .err => {
            const q2 = try std.fmt.allocPrint(a, "{{\"agentId\":{f}}}", .{std.json.fmt(agent_id, .{})});
            const r2 = try rpc(a, svc, "GetGrokBotAgentPlugins", q2);
            return switch (r2) {
                .ok => |b| b,
                .err => null,
            };
        },
    }
}

fn writeSanitizedPlugins(a: Allocator, jw: *Jw, raw_body: []const u8) !void {
    const pv = std.json.parseFromSliceLeaky(Value, a, raw_body, .{}) catch {
        try jw.raw("{\"plugins\":[]}");
        return;
    };
    try jw.obj();
    try jw.key("plugins");
    try jw.arr();
    for (util.arr(pv, "plugins") orelse &.{}) |p| {
        try jw.obj();
        if (util.field(p, "pluginId")) |pid| {
            try jw.key("pluginId");
            try jw.value(pid);
        }
        try jw.kOptStr("name", util.str(p, "name"));
        try jw.kOptStr("displayName", util.str(p, "displayName"));
        try jw.kOptStr("description", util.str(p, "description"));
        try jw.kOptStr("installMode", util.str(p, "installMode"));
        try jw.kOptStr("connectorType", util.str(p, "connectorType"));
        if (util.field(p, "mcpServerNames")) |names| {
            try jw.key("mcpServerNames");
            try jw.value(names);
        }
        try jw.key("servers");
        try jw.arr();
        if (util.str(p, "mcpConfigJson")) |cfg_s| {
            if (std.json.parseFromSliceLeaky(Value, a, cfg_s, .{})) |cv| {
                if (util.obj(util.field(cv, "mcpServers"))) |ms| {
                    var it = ms.iterator();
                    while (it.next()) |e| {
                        const sv = e.value_ptr.*;
                        try jw.obj();
                        try jw.kStr("name", e.key_ptr.*);
                        try jw.kOptStr("url", util.str(sv, "url") orelse util.str(sv, "serverUrl"));
                        try jw.kOptStr("command", util.str(sv, "command"));
                        if (util.field(sv, "args")) |ar| {
                            try jw.key("args");
                            try jw.value(ar);
                        }
                        try jw.key("headerKeys");
                        try jw.arr();
                        if (util.obj(util.field(sv, "headers"))) |hs| {
                            var hit = hs.iterator();
                            while (hit.next()) |he| try jw.str(he.key_ptr.*);
                        }
                        try jw.endArr();
                        try jw.key("envKeys");
                        try jw.arr();
                        if (util.obj(util.field(sv, "env"))) |es| {
                            var eit = es.iterator();
                            while (eit.next()) |ee| try jw.str(ee.key_ptr.*);
                        }
                        try jw.endArr();
                        try jw.end();
                    }
                }
            } else |_| {}
        }
        try jw.endArr();
        try jw.end();
    }
    try jw.endArr();
    try jw.end();
}

fn pluginIdStr(a: Allocator, p: Value) ?[]const u8 {
    const f_id = util.field(p, "pluginId") orelse return null;
    return switch (f_id) {
        .string => |s| if (s.len > 0) s else null,
        .integer => |i| std.fmt.allocPrint(a, "{d}", .{i}) catch null,
        else => null,
    };
}

fn attachAgentMcp(req: *Request, agent_id: []const u8, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const name = util.str(v, "name") orelse "dsh-fleet";
    const display_name = util.str(v, "displayName") orelse "DSH Fleet";
    const description = util.str(v, "description") orelse "Control plane for DSH sessions and multi-harness agents across fleet machines.";
    const s_cfg = settings.load(f().store, a);
    const url_in = util.str(v, "url");
    const url = if (url_in) |u| (if (u.len > 0) u else (s_cfg.public_mcp_url orelse "")) else (s_cfg.public_mcp_url orelse "");
    if (url.len == 0) return server.respondError(req, .bad_request, "grokbot/no-url", "Public MCP URL is required (configure it in Settings > MCP > Public bridge first).");

    var tok = util.str(v, "token") orelse "";
    var created_token_id: ?[]const u8 = null;
    var created_token_label: ?[]const u8 = null;
    if (tok.len == 0) {
        const scope_in = util.str(v, "scope") orelse "operate";
        const scope: []const u8 = if (eq(scope_in, "read")) "read" else "operate";
        const allowed_tools = util.str(v, "allowedTools");
        const label = util.str(v, "tokenLabel") orelse try std.fmt.allocPrint(a, "grokbot:{s}", .{agent_id[0..@min(agent_id.len, 12)]});
        const tid = try std.fmt.allocPrint(a, "k_{s}", .{try util.randomHex(a, 5)});
        const new_tok = try util.randomToken(a, "dshfleetmcp");
        try f().store.createMcpToken(tid, label, new_tok, scope, true, allowed_tools, util.nowMs());
        f().store.audit(actor, "mcp.token.create", null, agent_id, label, util.nowMs());
        tok = new_tok;
        created_token_id = tid;
        created_token_label = label;
    }

    // Build mcpConfigJson: {"mcpServers":{"<name>":{"url":"<url>","headers":{"Authorization":"Bearer <tok>"}}}}
    var cfg_jw: Jw = undefined;
    cfg_jw.init(a);
    try cfg_jw.obj();
    try cfg_jw.key("mcpServers");
    try cfg_jw.obj();
    try cfg_jw.key(name);
    try cfg_jw.obj();
    try cfg_jw.kStr("url", url);
    if (tok.len > 0) {
        try cfg_jw.key("headers");
        try cfg_jw.obj();
        try cfg_jw.kStr("Authorization", try std.fmt.allocPrint(a, "Bearer {s}", .{tok}));
        try cfg_jw.end();
    }
    try cfg_jw.end();
    try cfg_jw.end();
    try cfg_jw.end();
    const mcp_config_json = cfg_jw.written();

    // Fetch existing plugins to preserve all other plugins, and replace/update if one with this name already exists.
    const cur_raw = (try fetchAgentPluginsRaw(a, agent_id)) orelse "{}";
    const cur_v = std.json.parseFromSliceLeaky(Value, a, cur_raw, .{}) catch Value{ .object = .empty };
    var existing_match_id: ?[]const u8 = null;

    var req_jw: Jw = undefined;
    req_jw.init(a);
    try req_jw.obj();
    try req_jw.kStr("agentId", agent_id);
    try req_jw.key("plugins");
    try req_jw.arr();
    for (util.arr(cur_v, "plugins") orelse &.{}) |p| {
        const pid = pluginIdStr(a, p) orelse continue;
        const pname = util.str(p, "name") orelse "";
        if (eq(pname, name)) {
            existing_match_id = pid;
            try req_jw.obj();
            try req_jw.key("configUpdate");
            try req_jw.obj();
            try req_jw.kStr("pluginId", pid);
            try req_jw.kStr("mcpConfigJson", mcp_config_json);
            try req_jw.end();
            try req_jw.end();
        } else {
            try req_jw.obj();
            try req_jw.kStr("pluginId", pid);
            try req_jw.end();
        }
    }
    if (existing_match_id == null) {
        try req_jw.obj();
        try req_jw.key("inline");
        try req_jw.obj();
        try req_jw.kStr("name", name);
        try req_jw.kStr("displayName", display_name);
        try req_jw.kStr("description", description);
        try req_jw.kStr("mcpConfigJson", mcp_config_json);
        try req_jw.end();
        try req_jw.end();
    }
    try req_jw.endArr();
    try req_jw.end();

    const r = try rpc(a, svc, "SetGrokBotAgentPlugins", req_jw.written());
    const body_text = switch (r) {
        .ok => |b| b,
        .err => |e| return server.respondError(req, if (e.status == 401) .unauthorized else .bad_gateway, e.code, e.message),
    };
    f().store.audit(actor, "grokbot.mcp.attach", null, agent_id, name, util.nowMs());

    var out: Jw = undefined;
    out.init(a);
    try out.obj();
    try out.kBool("ok", true);
    try out.kStr("agentId", agent_id);
    try out.kStr("name", name);
    try out.kStr("url", url);
    try out.kOptStr("tokenId", created_token_id);
    try out.kOptStr("tokenLabel", created_token_label);
    try out.key("result");
    try writeSanitizedPlugins(a, &out, body_text);
    try out.end();
    return server.respondJson(req, .ok, out.written());
}

fn detachAgentMcp(req: *Request, agent_id: []const u8, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const target_pid = util.str(v, "pluginId");
    const target_name = util.str(v, "name");
    if (target_pid == null and target_name == null) return server.respondError(req, .bad_request, "bad-request", "pluginId or name required");

    const cur_raw = (try fetchAgentPluginsRaw(a, agent_id)) orelse return server.respondError(req, .bad_gateway, "grokbot/plugins-failed", "could not fetch agent plugins");
    const cur_v = std.json.parseFromSliceLeaky(Value, a, cur_raw, .{}) catch Value{ .object = .empty };

    var req_jw: Jw = undefined;
    req_jw.init(a);
    try req_jw.obj();
    try req_jw.kStr("agentId", agent_id);
    try req_jw.key("plugins");
    try req_jw.arr();
    for (util.arr(cur_v, "plugins") orelse &.{}) |p| {
        const pid = pluginIdStr(a, p) orelse continue;
        const pname = util.str(p, "name") orelse "";
        if (target_pid) |tp| if (eq(pid, tp)) continue;
        if (target_name) |tn| if (eq(pname, tn)) continue;
        try req_jw.obj();
        try req_jw.kStr("pluginId", pid);
        try req_jw.end();
    }
    try req_jw.endArr();
    try req_jw.end();

    const r = try rpc(a, svc, "SetGrokBotAgentPlugins", req_jw.written());
    const body_text = switch (r) {
        .ok => |b| b,
        .err => |e| return server.respondError(req, if (e.status == 401) .unauthorized else .bad_gateway, e.code, e.message),
    };
    f().store.audit(actor, "grokbot.mcp.detach", null, agent_id, target_name orelse target_pid orelse "", util.nowMs());

    var out: Jw = undefined;
    out.init(a);
    try out.obj();
    try out.kBool("ok", true);
    try out.key("result");
    try writeSanitizedPlugins(a, &out, body_text);
    try out.end();
    return server.respondJson(req, .ok, out.written());
}

// ---------------------------------------------------------------- attachments

fn mimeOfPath(path: []const u8) []const u8 {
    const ext = std.fs.path.extension(path);
    const map = .{
        .{ ".png", "image/png" },                      .{ ".jpg", "image/jpeg" },
        .{ ".jpeg", "image/jpeg" },                    .{ ".gif", "image/gif" },
        .{ ".webp", "image/webp" },                    .{ ".svg", "image/svg+xml" },
        .{ ".pdf", "application/pdf" },                .{ ".mp4", "video/mp4" },
        .{ ".mov", "video/quicktime" },                .{ ".webm", "video/webm" },
        .{ ".mp3", "audio/mpeg" },                     .{ ".wav", "audio/wav" },
        .{ ".txt", "text/plain; charset=utf-8" },      .{ ".log", "text/plain; charset=utf-8" },
        .{ ".md", "text/markdown; charset=utf-8" },    .{ ".json", "application/json" },
        .{ ".csv", "text/csv; charset=utf-8" },        .{ ".zip", "application/zip" },
    };
    inline for (map) |p| if (std.ascii.eqlIgnoreCase(ext, p[0])) return p[1];
    return "application/octet-stream";
}

/// GET /api/v1/grokbot/attachment?path=/home/box/...  (bytes of a bot attachment)
fn attachment(req: *Request) !void {
    const a = req.a;
    const raw = util.queryParam(req.query, "path") orelse return server.respondError(req, .bad_request, "bad-request", "path required");
    const path = try util.urlDecode(a, raw);
    if (!std.mem.startsWith(u8, path, "/home/box/agent-data/")) return server.respondError(req, .forbidden, "grokbot/bad-path", "only bot attachment paths can be read");
    const chunk: usize = 1 << 20;
    var out: std.ArrayList(u8) = .empty;
    defer out.deinit(a);
    var offset: usize = 0;
    var total: usize = 0;
    while (offset < (32 << 20)) {
        const bj = try std.fmt.allocPrint(a, "{{\"path\":{f},\"offset\":\"{d}\",\"length\":{d}}}", .{ std.json.fmt(path, .{}), offset, chunk });
        const r = try rpc(a, svc, "ReadGrokBotAgentAttachmentChunk", bj);
        const b = switch (r) {
            .ok => |x| x,
            .err => |e| return server.respondError(req, .bad_gateway, e.code, e.message),
        };
        const pv = std.json.parseFromSliceLeaky(Value, a, b, .{}) catch return server.respondError(req, .bad_gateway, "grokbot/bad-response", "bad chunk");
        const data64 = util.str(pv, "data") orelse "";
        if (util.str(pv, "totalSize")) |ts| total = std.fmt.parseInt(usize, ts, 10) catch total;
        if (data64.len == 0) break;
        const n = std.base64.standard.Decoder.calcSizeForSlice(data64) catch break;
        const buf = try a.alloc(u8, n);
        std.base64.standard.Decoder.decode(buf, data64) catch break;
        try out.appendSlice(a, buf);
        offset += n;
        if (total > 0 and offset >= total) break;
        if (n < chunk) break;
    }
    if (out.items.len == 0) return server.respondError(req, .not_found, "grokbot/no-attachment", "attachment not available");
    return server.respond(req, .ok, mimeOfPath(path), out.items);
}

/// POST /api/v1/grokbot/upload {agentId, fileName, data(base64), sessionId?} -> {alias, fileName}
fn upload(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const agent_id = util.str(v, "agentId") orelse return server.respondError(req, .bad_request, "bad-request", "agentId required");
    if (!validAgentId(agent_id)) return server.respondError(req, .bad_request, "bad-id", "bad agent id");
    const name = util.str(v, "fileName") orelse "upload.bin";
    const data64 = util.str(v, "data") orelse return server.respondError(req, .bad_request, "bad-request", "data (base64) required");
    const session = util.str(v, "sessionId") orelse "";
    const n = std.base64.standard.Decoder.calcSizeForSlice(data64) catch return server.respondError(req, .bad_request, "bad-request", "bad base64");
    if (n > (40 << 20)) return server.respondError(req, .payload_too_large, "grokbot/too-large", "attachment larger than 40 MB");
    const bytes = try a.alloc(u8, n);
    std.base64.standard.Decoder.decode(bytes, data64) catch return server.respondError(req, .bad_request, "bad-request", "bad base64");
    var sha_buf: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(bytes, &sha_buf, .{});
    const sha_hex = std.fmt.bytesToHex(sha_buf, .lower);

    var bj: Jw = undefined;
    bj.init(a);
    try bj.obj();
    try bj.kStr("agentId", agent_id);
    if (session.len > 0) try bj.kStr("sessionId", session);
    try bj.kStr("fileName", name[0..@min(name.len, 240)]);
    try bj.kStr("sizeBytes", try std.fmt.allocPrint(a, "{d}", .{n}));
    try bj.kBool("supportsStoreAttachmentRefs", true);
    try bj.kBool("supportsMultipart", false);
    try bj.kStr("sha256Hex", &sha_hex);
    try bj.end();
    const br = try rpc(a, svc, "BeginGrokBotAttachmentUpload", bj.written());
    const begin_text = switch (br) {
        .ok => |b| b,
        .err => |e| return server.respondError(req, .bad_gateway, e.code, e.message),
    };
    const begin = std.json.parseFromSliceLeaky(Value, a, begin_text, .{}) catch return server.respondError(req, .bad_gateway, "grokbot/bad-response", "bad begin response");
    const mode = util.str(begin, "mode") orelse "";
    const token = util.str(begin, "uploadToken") orelse "";
    if (std.mem.find(u8, mode, "SINGLE_PUT") != null and token.len > 0) {
        const put = util.field(begin, "put") orelse return server.respondError(req, .bad_gateway, "grokbot/bad-response", "no upload target");
        const url = util.str(put, "url") orelse return server.respondError(req, .bad_gateway, "grokbot/bad-response", "no upload url");
        var hs: std.ArrayList(std.http.Header) = .empty;
        if (util.field(put, "headers")) |hm| if (hm == .object) {
            var it = hm.object.iterator();
            while (it.next()) |e| {
                const hn = e.key_ptr.*;
                if (std.ascii.eqlIgnoreCase(hn, "content-length")) continue;
                if (e.value_ptr.* != .string) continue;
                try hs.append(a, .{ .name = hn, .value = e.value_ptr.string });
            }
        };
        const pr = httpCall(a, .PUT, url, null, hs.items, bytes) catch |e| return server.respondError(req, .bad_gateway, "grokbot/upload-failed", @errorName(e));
        if (pr.status < 200 or pr.status >= 300) {
            const msg = try std.fmt.allocPrint(a, "store upload failed (HTTP {d})", .{pr.status});
            return server.respondError(req, .bad_gateway, "grokbot/upload-failed", msg);
        }
        const cj = try std.fmt.allocPrint(a, "{{\"uploadToken\":{f}}}", .{std.json.fmt(token, .{})});
        const cr = try rpc(a, svc, "CompleteGrokBotAttachmentUpload", cj);
        const comp_text = switch (cr) {
            .ok => |b| b,
            .err => |e| return server.respondError(req, .bad_gateway, e.code, e.message),
        };
        const comp = std.json.parseFromSliceLeaky(Value, a, comp_text, .{}) catch return server.respondError(req, .bad_gateway, "grokbot/bad-response", "bad complete response");
        if (util.field(comp, "refusal")) |rf| {
            const code = util.str(rf, "code") orelse "refused";
            const b = try std.fmt.allocPrint(a, "{{\"error\":{{\"code\":{f},\"message\":\"the bot's attachment store refused this file\"}}}}", .{std.json.fmt(code, .{})});
            return server.respondJson(req, .bad_gateway, b);
        }
        const alias = util.str(comp, "alias") orelse return server.respondError(req, .bad_gateway, "grokbot/bad-response", "no alias");
        f().store.audit(actor, "grokbot.upload", null, agent_id, name, util.nowMs());
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.kStr("alias", alias);
        try jw.kStr("fileName", name);
        try jw.kInt("sizeBytes", @intCast(n));
        try jw.kStr("route", "store");
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }
    // Fall back to chunked upload into the bot's box.
    const upload_id = try uuid(a);
    var offset: usize = 0;
    var committed: ?[]const u8 = null;
    while (offset < n) {
        const take = @min(@as(usize, 4 << 20), n - offset);
        const enc_buf = try a.alloc(u8, std.base64.standard.Encoder.calcSize(take));
        const enc = std.base64.standard.Encoder.encode(enc_buf, bytes[offset .. offset + take]);
        var uj: Jw = undefined;
        uj.init(a);
        try uj.obj();
        try uj.kStr("agentId", agent_id);
        try uj.kStr("uploadId", upload_id);
        try uj.kStr("fileName", name[0..@min(name.len, 240)]);
        try uj.kStr("offset", try std.fmt.allocPrint(a, "{d}", .{offset}));
        try uj.kStr("totalSize", try std.fmt.allocPrint(a, "{d}", .{n}));
        try uj.kStr("data", enc);
        try uj.kStr("sha256Hex", &sha_hex);
        try uj.end();
        const cr = try rpc(a, svc, "UploadGrokBotAgentAttachmentChunk", uj.written());
        const t = switch (cr) {
            .ok => |b| b,
            .err => |e| return server.respondError(req, .bad_gateway, e.code, e.message),
        };
        const pv = std.json.parseFromSliceLeaky(Value, a, t, .{}) catch null;
        if (util.str(pv, "path")) |pp| committed = pp else if (util.str(pv, "committedPath")) |pp| committed = pp;
        offset += take;
    }
    const path = committed orelse return server.respondError(req, .bad_gateway, "grokbot/upload-failed", "the bot did not confirm the upload");
    f().store.audit(actor, "grokbot.upload", null, agent_id, name, util.nowMs());
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("alias", path);
    try jw.kStr("fileName", name);
    try jw.kInt("sizeBytes", @intCast(n));
    try jw.kStr("route", "box");
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

// ---------------------------------------------------------------- exported helpers (MCP)

/// Send a plain message to a bot (fresh idempotency key, no attachments).
pub fn sendText(a: Allocator, agent_id: []const u8, text: []const u8) !RpcResult {
    const creds = (try loadCreds(a)) orelse return .{ .err = .{ .status = 0, .code = "grokbot/not-configured", .message = "Grok Bot is not connected in the fleet" } };
    var bj: Jw = undefined;
    bj.init(a);
    try bj.obj();
    try bj.kStr("agentId", agent_id);
    try bj.kStr("messageId", try uuid(a));
    try bj.kStr("text", text);
    try bj.kStr("sentAtMs", try std.fmt.allocPrint(a, "{d}", .{util.nowMs()}));
    try bj.kInt("initiator", 1);
    try bj.kInt("sendSource", 1);
    try bj.kInt("source", 1);
    if (creds.machine_id.len > 0) try bj.kStr("machineId", creds.machine_id);
    try bj.end();
    return rpc(a, svc, "SendGrokBotUserMessage", bj.written());
}

/// Newest N entries of a bot's default chat, oldest first, as readable text.
pub fn chatText(a: Allocator, agent_id: []const u8, limit: u32) !RpcResult {
    const body_json = try std.fmt.allocPrint(a, "{{\"agentId\":{f},\"limit\":{d}}}", .{ std.json.fmt(agent_id, .{}), @max(@as(u32, 1), @min(limit, 200)) });
    const r = try rpc(a, svc, "ListGrokBotTranscriptEntries", body_json);
    const raw = switch (r) {
        .ok => |b| b,
        .err => |e| return .{ .err = e },
    };
    const pv = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch return .{ .err = .{ .status = 0, .code = "grokbot/bad-response", .message = "unexpected response" } };
    const entries = util.arr(pv, "entries") orelse &.{};
    var out: std.ArrayList(u8) = .empty;
    var i = entries.len;
    while (i > 0) {
        i -= 1;
        const e = entries[i];
        const b = decodeB64Json(a, util.str(e, "body") orelse "") orelse continue;
        const v = std.json.parseFromSliceLeaky(Value, a, b, .{}) catch continue;
        const kind = util.str(v, "kind") orelse "entry";
        if (eq(kind, "message")) {
            const who = util.str(v, "role") orelse "user";
            const label = if (eq(who, "assistant")) "ASSISTANT" else "USER";
            if (util.str(v, "content")) |c| try out.print(a, "{s}: {s}\n\n", .{ label, c });
        } else if (eq(kind, "send-message")) {
            const m = util.field(v, "message") orelse continue;
            const t = util.str(m, "type") orelse "";
            if (eq(t, "text")) {
                if (util.str(m, "content")) |c| try out.print(a, "BOT: {s}\n\n", .{c});
            } else if (eq(t, "widget")) {
                if (util.str(util.field(m, "widget"), "prompt")) |p| try out.print(a, "BOT (question): {s}\n\n", .{p});
            } else if (eq(t, "cursor-agent")) {
                try out.print(a, "BOT (cloud agent): {s}\n\n", .{util.str(m, "title") orelse ""});
            } else if (eq(t, "attachment")) {
                try out.print(a, "BOT (attachment): {s}\n\n", .{util.str(m, "file_name") orelse ""});
            } else {
                try out.print(a, "BOT ({s})\n\n", .{t});
            }
        } else if (eq(kind, "user-attachment")) {
            try out.print(a, "USER (attachment): {s}\n\n", .{util.str(v, "file_name") orelse ""});
        }
    }
    if (out.items.len == 0) return .{ .ok = try a.dupe(u8, "(no messages)") };
    return .{ .ok = try out.toOwnedSlice(a) };
}
