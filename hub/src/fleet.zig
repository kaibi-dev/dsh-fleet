//! Fleet state: connected agent links, the derived per-machine mirror (session list,
//! projections, queues, pending interactions), live UI clients, and Cursor runs.
//!
//! Concurrency model: one big mutex (Fleet.mu) protects every map here. Network I/O
//! never happens while it is held; senders snapshot what they need, unlock, write.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const ws = @import("ws.zig");
const Store = @import("store.zig").Store;
const Jw = util.Jw;
const Value = util.Value;

pub const Outbound = struct {
    /// One complete WS text message (owned).
    bytes: []u8,
};

/// A UI WebSocket client.
pub const LiveClient = struct {
    id: u64,
    conn: *ws.Conn,
    login: []u8,
    /// sub id -> follow
    subs: std.StringArrayHashMapUnmanaged(Follow) = .empty,
    alive: bool = true,
};

pub const Follow = struct {
    machine_id: []u8,
    session_id: []u8,
    gen: u64,
    stream_id: u64,
};

/// Pending unary call or open stream on an agent link.
///
/// Ownership: whoever removes a Pending from link.pending completes it. A call is
/// destroyed by its waiting caller once `done` is set (or by the caller itself
/// when it removed the entry on timeout). A stream is reference counted: the map
/// holds one ref, and a frame dispatch holds one while its callback runs.
pub const Pending = struct {
    kind: enum { call, stream },
    // call
    done: Io.Event = .unset,
    status: i64 = 0,
    ok: bool = false,
    body: ?[]u8 = null,
    // stream
    refs: std.atomic.Value(u32) = .init(1),
    ctx: ?*anyopaque = null,
    on_frame: ?*const fn (ctx: *anyopaque, link: *Link, body: []const u8) void = null,
    on_end: ?*const fn (ctx: *anyopaque, link: *Link, err: ?[]const u8) void = null,
    on_release: ?*const fn (ctx: *anyopaque) void = null,
};

pub const Interaction = struct {
    event_id: []u8,
    session_id: []u8,
    kind: []const u8, // "approval" | "question"
    request: []u8, // raw JSON
    received_at: i64,
};

pub const SessionMirror = struct {
    session_id: []u8,
    /// Raw JSON of the last list summary (SessionSummary) from the host.
    summary: ?[]u8 = null,
    running: bool = false,
    updated_at: i64 = 0,
    archived: bool = false,
    queue: usize = 0,
    jobs: usize = 0,
    /// projection key -> raw JSON value
    proj: std.StringArrayHashMapUnmanaged([]u8) = .empty,
    /// Latest raw queue items / jobs arrays (for followers).
    queue_raw: ?[]u8 = null,
    jobs_raw: ?[]u8 = null,
    dirty: bool = true,
    /// When the session last went from running to idle (hub-observed, persisted).
    finished_at: ?i64 = null,
};

/// One connected agent.
pub const Link = struct {
    fleet: *Fleet,
    machine_id: []u8,
    /// Unique per connection; detached threads re-resolve links by (machine_id, gen).
    gen: u64,
    conn: *ws.Conn,
    stream: Io.net.Stream,
    /// Set (under Fleet.mu) when the link's serve thread has finished with it.
    thread_done: bool = false,
    connected_at: i64,
    info: ?[]u8 = null,
    caps: ?[]u8 = null,
    stats: ?[]u8 = null,
    read_only: bool = false,
    next_id: std.atomic.Value(u64) = .init(1),
    pending: std.AutoArrayHashMapUnmanaged(u64, *Pending) = .empty,
    alive: bool = true,
    events_client_id: ?[]u8 = null,
    sessions: std.StringArrayHashMapUnmanaged(*SessionMirror) = .empty,
    interactions: std.StringArrayHashMapUnmanaged(Interaction) = .empty,
    workspaces_raw: ?[]u8 = null,
    last_error: ?[]u8 = null,
    cursor_status: ?[]u8 = null,

    pub fn nextId(l: *Link) u64 {
        return l.next_id.fetchAdd(1, .monotonic);
    }
};

pub const CursorRun = struct {
    run_id: []u8,
    machine_id: []u8,
    chat_id: ?[]u8,
    cwd: []u8,
    prompt: []u8,
    status: []const u8 = "running",
    started_at: i64,
    ended_at: ?i64 = null,
    exit_code: ?i64 = null,
    stream_id: u64 = 0,
    frames: std.ArrayList([]u8) = .empty,
};

pub const Fleet = struct {
    gpa: Allocator,
    io: Io,
    store: *Store,
    mu: Io.Mutex = .init,
    links: std.StringArrayHashMapUnmanaged(*Link) = .empty,
    clients: std.AutoArrayHashMapUnmanaged(u64, *LiveClient) = .empty,
    next_client: u64 = 1,
    cursor_runs: std.StringArrayHashMapUnmanaged(*CursorRun) = .empty,
    /// Raw JSON array of cloud agents, plus last error.
    cursor_cloud: ?[]u8 = null,
    cursor_cloud_error: ?[]u8 = null,
    hub_info: []const u8 = "{}",
    /// machine id -> raw git/status result ({items:[...],git}) from that machine's agent.
    /// Kept while a machine is offline so its repositories stay visible.
    repos: std.StringArrayHashMapUnmanaged([]u8) = .empty,
    repos_scanned_at: std.StringArrayHashMapUnmanaged(i64) = .empty,
    /// Raw JSON object "owner/name" -> GitHub facts (see repos.zig), plus when it was built.
    github_raw: ?[]u8 = null,
    github_checked_at: i64 = 0,
    /// Public JSON array of linked GitHub accounts (no tokens).
    github_accounts_raw: ?[]u8 = null,
    /// ClickUp: public document (no token), task facts keyed by reference, and poll status.
    clickup_raw: ?[]u8 = null,
    clickup_tasks_raw: ?[]u8 = null,
    clickup_checked_at: i64 = 0,
    clickup_error: ?[]u8 = null,
    /// Repo agent/ directory the hub ships from (loader + runtime + package.json).
    agent_dir: []const u8 = "",
    next_gen: u64 = 1,
    dirty_any: std.atomic.Value(bool) = .init(false),

    pub fn lock(f: *Fleet) void {
        f.mu.lockUncancelable(f.io);
    }
    pub fn unlock(f: *Fleet) void {
        f.mu.unlock(f.io);
    }

    // ------------------------------------------------------------ broadcast

    /// Queue a message to every live client. Caller must NOT hold f.mu.
    pub fn broadcast(f: *Fleet, msg: []const u8) void {
        var targets: [256]*ws.Conn = undefined;
        var n: usize = 0;
        f.lock();
        for (f.clients.values()) |c| {
            if (!c.alive or n == targets.len) continue;
            targets[n] = c.conn;
            n += 1;
        }
        f.unlock();
        for (targets[0..n]) |c| c.write(msg, .text) catch {};
    }

    /// Queue a message to the live clients of one login (every device of that user).
    pub fn broadcastTo(f: *Fleet, login: []const u8, msg: []const u8) void {
        var targets: [256]*ws.Conn = undefined;
        var n: usize = 0;
        f.lock();
        for (f.clients.values()) |c| {
            if (!c.alive or n == targets.len or !std.mem.eql(u8, c.login, login)) continue;
            targets[n] = c.conn;
            n += 1;
        }
        f.unlock();
        for (targets[0..n]) |c| c.write(msg, .text) catch {};
    }

    pub fn toast(f: *Fleet, level: []const u8, message: []const u8) void {
        var jw: Jw = undefined;
        jw.init(f.gpa);
        defer jw.deinit();
        jw.obj() catch return;
        jw.kStr("t", "toast") catch return;
        jw.kStr("level", level) catch return;
        jw.kStr("message", message) catch return;
        jw.end() catch return;
        f.broadcast(jw.written());
    }

    // ------------------------------------------------------------ agent calls

    /// Send one header line (+ optional body) to an agent.
    pub fn sendToLink(_: *Fleet, l: *Link, header: []const u8, body: ?[]const u8) !void {
        if (body) |b| return l.conn.writeParts(&.{ header, "\n", b }, .text);
        return l.conn.write(header, .text);
    }

    pub const CallResult = struct {
        status: i64,
        ok: bool,
        /// owned by caller's allocator
        body: []u8,
    };

    /// Find an online link by machine id. Caller holds f.mu.
    pub fn linkLocked(f: *Fleet, machine_id: []const u8) ?*Link {
        const l = f.links.get(machine_id) orelse return null;
        return if (l.alive) l else null;
    }

    /// Resolve a specific link generation (caller holds f.mu). Null once replaced or dead.
    pub fn linkGenLocked(f: *Fleet, machine_id: []const u8, gen: u64) ?*Link {
        const l = f.links.get(machine_id) orelse return null;
        return if (l.alive and l.gen == gen) l else null;
    }

    /// Unary call on a machine. Blocks up to timeout_ms. args_json is the args object.
    pub fn call(f: *Fleet, a: Allocator, machine_id: []const u8, method: []const u8, args_json: []const u8, timeout_ms: i64) !CallResult {
        const p = try f.gpa.create(Pending);
        p.* = .{ .kind = .call };
        var link: *Link = undefined;
        var id: u64 = 0;
        {
            f.lock();
            defer f.unlock();
            link = f.linkLocked(machine_id) orelse {
                f.gpa.destroy(p);
                return error.Offline;
            };
            id = link.nextId();
            link.pending.put(f.gpa, id, p) catch |e| {
                f.gpa.destroy(p);
                return e;
            };
        }
        const header = try std.fmt.allocPrint(a, "{{\"t\":\"call\",\"id\":{d},\"method\":{f}}}", .{ id, std.json.fmt(method, .{}) });
        defer a.free(header);
        const body = try std.fmt.allocPrint(a, "{{\"args\":{s}}}", .{args_json});
        defer a.free(body);
        f.sendToLink(link, header, body) catch {
            if (f.takePending(link, id)) |pp| {
                f.gpa.destroy(pp);
                return error.Offline;
            }
            p.done.waitUncancelable(f.io);
            return f.finishCall(a, p);
        };
        p.done.waitTimeout(f.io, .{ .duration = .{ .raw = Io.Duration.fromMilliseconds(timeout_ms), .clock = .awake } }) catch {
            if (f.takePending(link, id)) |pp| {
                f.gpa.destroy(pp);
                return error.Timeout;
            }
            // A reply or link failure already claimed it; it sets done promptly.
            p.done.waitUncancelable(f.io);
        };
        return f.finishCall(a, p);
    }

    fn finishCall(f: *Fleet, a: Allocator, p: *Pending) !CallResult {
        defer {
            if (p.body) |b| f.gpa.free(b);
            f.gpa.destroy(p);
        }
        return .{ .status = p.status, .ok = p.ok, .body = try a.dupe(u8, p.body orelse "null") };
    }

    fn takePending(f: *Fleet, link: *Link, id: u64) ?*Pending {
        f.lock();
        defer f.unlock();
        const kv = link.pending.fetchSwapRemove(id) orelse return null;
        return kv.value;
    }

    /// Send a call without waiting for its reply (safe from a link reader thread).
    pub fn fireCall(f: *Fleet, link: *Link, method: []const u8, args_json: []const u8) void {
        var hb: [256]u8 = undefined;
        const header = std.fmt.bufPrint(&hb, "{{\"t\":\"call\",\"id\":{d},\"method\":{f}}}", .{ link.nextId(), std.json.fmt(method, .{}) }) catch return;
        const body = std.fmt.allocPrint(f.gpa, "{{\"args\":{s}}}", .{args_json}) catch return;
        defer f.gpa.free(body);
        f.sendToLink(link, header, body) catch {};
    }

    fn releasePending(f: *Fleet, p: *Pending) void {
        if (p.refs.fetchSub(1, .acq_rel) == 1) {
            if (p.on_release) |r| if (p.ctx) |c| r(c);
            f.gpa.destroy(p);
        }
    }

    /// Open a stream on a link. Returns stream id. Callbacks run on the link's reader thread.
    /// Open a stream on a link. Returns its id. Callbacks run on the link's reader
    /// thread; on_release (if any) runs exactly once when the stream is gone. If this
    /// returns an error, on_release has NOT run and the caller still owns ctx.
    pub fn openStream(f: *Fleet, link: *Link, endpoint: []const u8, args_json: []const u8, ctx: *anyopaque, on_frame: *const fn (*anyopaque, *Link, []const u8) void, on_end: *const fn (*anyopaque, *Link, ?[]const u8) void, on_release: ?*const fn (*anyopaque) void) !u64 {
        const p = try f.gpa.create(Pending);
        p.* = .{ .kind = .stream, .on_frame = on_frame, .on_end = on_end, .on_release = on_release, .ctx = ctx };
        var id: u64 = 0;
        {
            f.lock();
            defer f.unlock();
            if (!link.alive) {
                f.gpa.destroy(p);
                return error.Offline;
            }
            id = link.nextId();
            try link.pending.put(f.gpa, id, p);
        }
        var hb: [256]u8 = undefined;
        const header = try std.fmt.bufPrint(&hb, "{{\"t\":\"open\",\"id\":{d},\"endpoint\":{f}}}", .{ id, std.json.fmt(endpoint, .{}) });
        const body = std.fmt.allocPrint(f.gpa, "{{\"args\":{s}}}", .{args_json}) catch |e| {
            if (f.takePending(link, id)) |pp| f.gpa.destroy(pp);
            return e;
        };
        defer f.gpa.free(body);
        f.sendToLink(link, header, body) catch {
            // The link reader's failLink will end+release it if it already claimed it.
            if (f.takePending(link, id)) |pp| {
                f.gpa.destroy(pp);
                return error.Offline;
            }
        };
        return id;
    }

    pub fn closeStream(f: *Fleet, link: *Link, id: u64) void {
        f.lock();
        const kv = link.pending.fetchSwapRemove(id);
        const alive = link.alive;
        f.unlock();
        if (kv) |x| f.releasePending(x.value);
        if (!alive) return;
        var hb: [64]u8 = undefined;
        const header = std.fmt.bufPrint(&hb, "{{\"t\":\"close\",\"id\":{d}}}", .{id}) catch return;
        f.sendToLink(link, header, null) catch {};
    }

    /// Route a reply/frame/end from an agent. Called on the link's reader thread.
    pub fn routeFromAgent(f: *Fleet, link: *Link, t: []const u8, id: u64, hdr: Value, body: ?[]const u8) void {
        if (std.mem.eql(u8, t, "reply")) {
            f.lock();
            const kv = link.pending.fetchSwapRemove(id);
            if (kv) |x| {
                const pp = x.value;
                pp.status = util.int(hdr, "status") orelse 0;
                pp.ok = util.boolean(hdr, "ok") orelse false;
                pp.body = f.gpa.dupe(u8, body orelse "null") catch null;
            }
            f.unlock();
            if (kv) |x| x.value.done.set(f.io);
        } else if (std.mem.eql(u8, t, "frame")) {
            f.lock();
            const p = link.pending.get(id);
            if (p) |pp| _ = pp.refs.fetchAdd(1, .acq_rel);
            f.unlock();
            if (p) |pp| {
                if (pp.on_frame) |cb| cb(pp.ctx.?, link, body orelse "null");
                f.releasePending(pp);
            }
        } else if (std.mem.eql(u8, t, "end")) {
            f.lock();
            const kv = link.pending.fetchSwapRemove(id);
            f.unlock();
            if (kv) |x| {
                const p = x.value;
                if (p.on_end) |cb| cb(p.ctx.?, link, util.str(hdr, "error"));
                f.releasePending(p);
            }
        }
    }

    /// Fail every pending call/stream on a dead link.
    pub fn failLink(f: *Fleet, link: *Link) void {
        f.lock();
        link.alive = false;
        var all: std.ArrayList(*Pending) = .empty;
        defer all.deinit(f.gpa);
        for (link.pending.values()) |p| all.append(f.gpa, p) catch {};
        link.pending.clearRetainingCapacity();
        f.unlock();
        for (all.items) |p| switch (p.kind) {
            .call => {
                p.status = 502;
                p.ok = false;
                p.body = f.gpa.dupe(u8, "{\"code\":\"fleet/offline\",\"message\":\"machine disconnected\"}") catch null;
                p.done.set(f.io);
            },
            .stream => {
                if (p.on_end) |cb| cb(p.ctx.?, link, "machine disconnected");
                f.releasePending(p);
            },
        };
    }

    // ------------------------------------------------------------ JSON views

    /// Write a Machine object. Caller holds f.mu.
    pub fn writeMachine(f: *Fleet, jw: *Jw, row: Store.MachineRow) !void {
        const link = f.links.get(row.id);
        const online = if (link) |l| l.alive else false;
        try jw.obj();
        try jw.kStr("id", row.id);
        try jw.kStr("label", row.label);
        try jw.kOptInt("sort", row.sort);
        try jw.kOptStr("color", row.color);
        try jw.kBool("readOnly", row.read_only);
        try jw.kBool("online", online);
        try jw.kOptInt("connectedAt", if (online) link.?.connected_at else null);
        try jw.kOptInt("lastSeenAt", if (online) util.nowMs() else row.last_seen_at);
        try jw.kInt("createdAt", row.created_at);
        try jw.kRaw("info", if (link) |l| (l.info orelse row.info) else row.info);
        try jw.kRaw("stats", if (online) link.?.stats else null);
        try jw.kRaw("cursor", if (link) |l| l.cursor_status else null);
        try jw.kRaw("capabilities", if (link) |l| l.caps else null);
        var sc: usize = 0;
        var rc: usize = 0;
        var pc: usize = 0;
        if (link) |l| {
            for (l.sessions.values()) |s| {
                if (s.archived) continue;
                sc += 1;
                if (s.running) rc += 1;
            }
            pc = l.interactions.count();
        }
        try jw.kInt("sessionCount", @intCast(sc));
        try jw.kInt("runningCount", @intCast(rc));
        try jw.kInt("pendingCount", @intCast(pc));
        try jw.kOptStr("lastError", if (link) |l| l.last_error else null);
        try jw.end();
    }

    /// Write a Session object. Caller holds f.mu.
    pub fn writeSession(f: *Fleet, a: Allocator, jw: *Jw, machine_id: []const u8, link: *Link, s: *SessionMirror) !void {
        _ = f;
        var parsed: ?std.json.Parsed(Value) = null;
        defer if (parsed) |*p| p.deinit();
        if (s.summary) |sum| parsed = util.parse(a, sum) catch null;
        const sv: ?Value = if (parsed) |p| p.value else null;
        try jw.obj();
        try jw.kStr("machineId", machine_id);
        try jw.kStr("sessionId", s.session_id);
        // title: projection, else summary projections.values.title
        if (s.proj.get("title")) |t| {
            try jw.kRaw("title", t);
        } else {
            try jw.kOptStr("title", util.str(util.field(util.field(sv, "projections"), "values"), "title"));
        }
        try jw.kOptStr("cwd", util.str(sv, "cwd"));
        try jw.kBool("running", s.running);
        try jw.kInt("updatedAt", if (s.updated_at != 0) s.updated_at else (util.int(sv, "updatedAt") orelse 0));
        try jw.kBool("blank", util.boolean(sv, "blank") orelse false);
        try jw.kOptStr("parentSessionId", util.str(sv, "parentSessionId"));
        try jw.kOptStr("origin", util.str(sv, "origin"));
        try jw.kBool("archived", s.archived);
        try jw.kInt("queue", @intCast(s.queue));
        try jw.kInt("jobs", @intCast(s.jobs));
        var pend: usize = 0;
        for (link.interactions.values()) |it| {
            if (std.mem.eql(u8, it.session_id, s.session_id)) pend += 1;
        }
        try jw.kInt("pending", @intCast(pend));
        try jw.kOptInt("finishedAt", s.finished_at);
        const pv = util.field(util.field(sv, "projections"), "values");
        const keys = [_][2][]const u8{
            .{ "model", "modelSelection" },   .{ "tokens", "tokenUsage" },
            .{ "stats", "sessionStats" },     .{ "context", "contextPressure" },
            .{ "permissions", "permissions" }, .{ "goal", "goal" },
            .{ "agentPreset", "agentPreset" },  .{ "subagentCatalog", "subagentCatalog" },
            .{ "subagent", "subagent" },      .{ "contextBreakdown", "contextBreakdown" },
            .{ "todos", "todos" },
        };
        for (keys) |k| {
            try jw.key(k[0]);
            if (s.proj.get(k[1])) |raw| {
                try jw.raw(raw);
            } else if (util.field(pv, k[1])) |v| {
                try jw.value(v);
            } else try jw.nul();
        }
        // outline: last 3
        try jw.key("outline");
        if (s.proj.get("turnOutline")) |raw| {
            try writeOutlineTail(a, jw, raw);
        } else if (util.field(pv, "turnOutline")) |v| {
            const txt = try util.stringify(a, v);
            defer a.free(txt);
            try writeOutlineTail(a, jw, txt);
        } else try jw.nul();
        try jw.end();
    }

    fn writeOutlineTail(a: Allocator, jw: *Jw, raw: []const u8) !void {
        var p = util.parse(a, raw) catch {
            try jw.nul();
            return;
        };
        defer p.deinit();
        switch (p.value) {
            .array => |arr| {
                const items = arr.items;
                const start = if (items.len > 3) items.len - 3 else 0;
                try jw.arr();
                for (items[start..]) |it| try jw.value(it);
                try jw.endArr();
            },
            else => try jw.nul(),
        }
    }

    pub fn writeInteraction(jw: *Jw, machine_id: []const u8, it: Interaction) !void {
        try jw.obj();
        try jw.kStr("machineId", machine_id);
        try jw.kStr("eventId", it.event_id);
        try jw.kStr("sessionId", it.session_id);
        try jw.kStr("kind", it.kind);
        try jw.kRaw("request", it.request);
        try jw.kInt("receivedAt", it.received_at);
        try jw.end();
    }

    pub fn writeCursorRun(jw: *Jw, r: *CursorRun) !void {
        try jw.obj();
        try jw.kStr("runId", r.run_id);
        try jw.kStr("machineId", r.machine_id);
        try jw.kOptStr("chatId", r.chat_id);
        try jw.kStr("cwd", r.cwd);
        try jw.kStr("prompt", r.prompt[0..@min(r.prompt.len, 2000)]);
        try jw.kStr("status", r.status);
        try jw.kInt("startedAt", r.started_at);
        try jw.kOptInt("endedAt", r.ended_at);
        try jw.kOptInt("exitCode", r.exit_code);
        try jw.kInt("frameCount", @intCast(r.frames.items.len));
        try jw.end();
    }

    /// Full state document (used by GET /api/v1/state and the live snapshot).
    pub fn writeState(f: *Fleet, a: Allocator, jw: *Jw, me: []const u8, t: ?[]const u8) !void {
        const rows = try f.store.listMachines(a);
        f.lock();
        defer f.unlock();
        try jw.obj();
        if (t) |tt| try jw.kStr("t", tt);
        try jw.key("me");
        try jw.obj();
        try jw.kStr("login", me);
        try jw.end();
        try jw.key("seen");
        try f.store.seenJson(jw, me);
        try jw.kInt("seenEpoch", f.store.seenEpoch(a, me, null));
        const pkey = try std.fmt.allocPrint(a, "prefs:{s}", .{me});
        const prefs_raw = (f.store.kvGet(a, pkey) catch null) orelse "{}";
        try jw.kRaw("prefs", prefs_raw);
        try jw.kRaw("hub", f.hub_info);
        try jw.key("machines");
        try jw.arr();
        for (rows) |r| try f.writeMachine(jw, r);
        try jw.endArr();
        try jw.key("sessions");
        try jw.arr();
        for (f.links.keys(), f.links.values()) |mid, l| {
            for (l.sessions.values()) |s| try f.writeSession(a, jw, mid, l, s);
        }
        try jw.endArr();
        try jw.key("workspaces");
        try jw.obj();
        for (f.links.keys(), f.links.values()) |mid, l| {
            if (l.workspaces_raw) |w| try jw.kRaw(mid, w);
        }
        try jw.end();
        try jw.key("interactions");
        try jw.arr();
        for (f.links.keys(), f.links.values()) |mid, l| {
            if (!l.alive) continue;
            for (l.interactions.values()) |it| try writeInteraction(jw, mid, it);
        }
        try jw.endArr();
        try jw.key("cursorRuns");
        try jw.arr();
        for (f.cursor_runs.values()) |r| try writeCursorRun(jw, r);
        try jw.endArr();
        try jw.key("cursorCloud");
        try jw.obj();
        try jw.kRaw("agents", f.cursor_cloud orelse "[]");
        try jw.kOptStr("error", f.cursor_cloud_error);
        try jw.end();
        try jw.key("repos");
        try jw.obj();
        for (f.repos.keys(), f.repos.values()) |mid, raw| try jw.kRaw(mid, raw);
        try jw.end();
        try jw.key("reposScannedAt");
        try jw.obj();
        for (f.repos_scanned_at.keys(), f.repos_scanned_at.values()) |mid, at| try jw.kInt(mid, at);
        try jw.end();
        try jw.key("github");
        try jw.obj();
        try jw.kRaw("repos", f.github_raw orelse "{}");
        try jw.kInt("checkedAt", f.github_checked_at);
        try jw.kRaw("accounts", f.github_accounts_raw orelse "[]");
        try jw.end();
        try jw.kRaw("clickup", f.clickup_raw orelse "{\"configured\":false,\"teamId\":null,\"teamName\":null,\"teams\":[],\"tokenHint\":null,\"taskPrefixes\":[],\"tasks\":{},\"checkedAt\":0,\"error\":null}");
        try jw.key("grok");
        try jw.obj();
        try jw.key("bots");
        try f.store.botsJson(jw);
        try jw.key("tasks");
        try f.store.tasksJson(jw, 100);
        try jw.end();
        try jw.key("grokChat");
        try @import("grokbot.zig").writeDoc(a, jw);
        try jw.key("spotify");
        try @import("spotify.zig").writeDoc(a, jw);
        try jw.key("youtube");
        try @import("youtube.zig").writeDoc(a, jw);
        try jw.key("twitter");
        try @import("twitter.zig").writeDoc(a, jw);
        try @import("orchestrate.zig").writeStateFields(a, jw);
        try jw.end();
    }
};