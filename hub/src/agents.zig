//! Agent links: authenticate an agent WebSocket, keep it alive, and maintain the
//! live mirror of that DSH host from its own Remote streams.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const ws = @import("ws.zig");
const fleet_mod = @import("fleet.zig");
const Fleet = fleet_mod.Fleet;
const Link = fleet_mod.Link;
const SessionMirror = fleet_mod.SessionMirror;
const Jw = util.Jw;
const Value = util.Value;
const notify = @import("notify.zig");
const update = @import("update.zig");

/// Serve one agent connection until it closes. Runs on its own thread.
pub fn serve(f: *Fleet, conn: *ws.Conn, stream: Io.net.Stream) void {
    const a = f.gpa;
    // ---- hello
    const first = conn.read(a) catch return;
    defer a.free(first.data);
    const nl = std.mem.findScalar(u8, first.data, '\n');
    const hdr_bytes = if (nl) |i| first.data[0..i] else first.data;
    var hello = util.parse(a, hdr_bytes) catch return reject(conn, "bad hello");
    defer hello.deinit();
    if (!std.mem.eql(u8, util.str(hello.value, "t") orelse "", "hello")) return reject(conn, "expected hello");
    const token = util.str(hello.value, "token") orelse return reject(conn, "missing token");
    const machine_id = (f.store.machineIdByToken(a, token) catch null) orelse return reject(conn, "unknown machine token");
    defer a.free(machine_id);

    const info_json: ?[]u8 = if (util.field(hello.value, "info")) |v| (util.stringify(a, v) catch null) else null;
    const caps_json: ?[]u8 = if (util.field(hello.value, "capabilities")) |v| (util.stringify(a, v) catch null) else null;

    const link = a.create(Link) catch return;
    link.* = .{
        .fleet = f,
        .machine_id = a.dupe(u8, machine_id) catch return,
        .gen = 0,
        .conn = conn,
        .stream = stream,
        .connected_at = util.nowMs(),
        .info = info_json,
        .caps = caps_json,
        .read_only = util.boolean(util.field(hello.value, "info"), "readOnly") orelse false,
    };

    // Replace any previous link for this machine.
    var old: ?*Link = null;
    var old_done = false;
    {
        f.lock();
        defer f.unlock();
        link.gen = f.next_gen;
        f.next_gen += 1;
        if (f.links.fetchSwapRemove(link.machine_id)) |kv| {
            old = kv.value;
            old_done = kv.value.thread_done;
        }
        f.links.put(a, link.machine_id, link) catch {};
    }
    if (old) |o| {
        if (old_done) {
            destroyLink(f, o);
        } else {
            // Unblock the old reader; its serve() frees the link when it ends.
            o.conn.markClosed();
            o.stream.shutdown(f.io, .both) catch {};
            f.failLink(o);
        }
    }
    f.store.touchMachine(link.machine_id, info_json, util.nowMs());
    f.store.audit("agent", "agent.connect", link.machine_id, null, null, util.nowMs());

    // label for welcome
    var lb: [512]u8 = undefined;
    const welcome = std.fmt.bufPrint(&lb, "{{\"t\":\"welcome\",\"machineId\":{f}}}", .{std.json.fmt(link.machine_id, .{})}) catch "{\"t\":\"welcome\"}";
    conn.write(welcome, .text) catch {};

    maybeAutoUpdate(f, link);
    publishMachine(f, link.machine_id);
    bootstrap(f, link);
    @import("repos.zig").pokeScan();

    // ---- read loop
    while (true) {
        const msg = conn.read(a) catch break;
        defer a.free(msg.data);
        handleMessage(f, link, msg.data);
    }

    // ---- teardown
    conn.markClosed();
    f.failLink(link);
    var still_current = false;
    {
        f.lock();
        defer f.unlock();
        if (f.links.get(link.machine_id)) |cur| {
            if (cur == link) still_current = true;
        }
        // A still-current dead link stays in the map (stale sessions remain visible) and
        // is destroyed by the next connection for this machine.
        link.thread_done = true;
    }
    f.store.touchMachine(link.machine_id, null, util.nowMs());
    if (still_current) {
        f.store.audit("agent", "agent.disconnect", link.machine_id, null, null, util.nowMs());
        // Interactions answered nowhere are gone with the link (the host fails them closed
        // or re-asks on reconnect). Tell clients.
        clearInteractions(f, link);
        publishMachine(f, link.machine_id);
        notify.machineOffline(f, link.machine_id);
    } else {
        // replaced; free everything
        destroyLink(f, link);
    }
}

fn reject(conn: *ws.Conn, reason: []const u8) void {
    var b: [256]u8 = undefined;
    const m = std.fmt.bufPrint(&b, "{{\"t\":\"reject\",\"reason\":{f}}}", .{std.json.fmt(reason, .{})}) catch return;
    conn.write(m, .text) catch {};
    conn.write("", .close) catch {};
}

/// Free a dead link's contents. The Link struct itself is intentionally kept (a few
/// hundred bytes per reconnect) so pointers held by in-flight helper threads stay
/// valid; they observe alive == false and an empty pending map.
fn destroyLink(f: *Fleet, link: *Link) void {
    const a = f.gpa;
    f.lock();
    defer f.unlock();
    link.alive = false;
    for (link.sessions.values()) |sm| freeSession(a, sm);
    link.sessions.clearRetainingCapacity();
    for (link.interactions.values()) |it| freeInteraction(a, it);
    link.interactions.clearRetainingCapacity();
    link.pending.clearRetainingCapacity();
    inline for (.{ "info", "caps", "stats", "workspaces_raw", "last_error", "cursor_status", "events_client_id" }) |name| {
        if (@field(link, name)) |x| a.free(x);
        @field(link, name) = null;
    }
    @import("server.zig").retireConn(link.conn);
}

/// Drop a deleted machine's mirror. A still-running serve thread finishes on its own
/// (its stream was shut down) and then sees it is no longer current.
pub fn forgetMachine(f: *Fleet, machine_id: []const u8) void {
    f.lock();
    const kv = f.links.fetchSwapRemove(machine_id);
    const done = if (kv) |x| x.value.thread_done else false;
    f.unlock();
    if (kv) |x| if (done) destroyLink(f, x.value);
}

fn freeSession(a: Allocator, s: *SessionMirror) void {
    if (s.summary) |x| a.free(x);
    if (s.queue_raw) |x| a.free(x);
    if (s.jobs_raw) |x| a.free(x);
    for (s.proj.keys(), s.proj.values()) |k, v| {
        a.free(k);
        a.free(v);
    }
    s.proj.deinit(a);
    a.free(s.session_id);
    a.destroy(s);
}

fn freeInteraction(a: Allocator, it: fleet_mod.Interaction) void {
    a.free(it.event_id);
    a.free(it.session_id);
    a.free(it.request);
}

fn clearInteractions(f: *Fleet, link: *Link) void {
    var ids: std.ArrayList([]u8) = .empty;
    defer {
        for (ids.items) |x| f.gpa.free(x);
        ids.deinit(f.gpa);
    }
    f.lock();
    for (link.interactions.values()) |it| {
        ids.append(f.gpa, f.gpa.dupe(u8, it.event_id) catch continue) catch {};
        freeInteraction(f.gpa, it);
    }
    link.interactions.clearRetainingCapacity();
    f.unlock();
    for (ids.items) |id| publishInteractionRemove(f, link.machine_id, id, null);
}

// ---------------------------------------------------------------- inbound messages

fn handleMessage(f: *Fleet, link: *Link, data: []const u8) void {
    const a = f.gpa;
    const nl = std.mem.findScalar(u8, data, '\n');
    const hdr_bytes = if (nl) |i| data[0..i] else data;
    const body: ?[]const u8 = if (nl) |i| data[i + 1 ..] else null;
    var hdr = util.parse(a, hdr_bytes) catch return;
    defer hdr.deinit();
    const t = util.str(hdr.value, "t") orelse return;
    if (std.mem.eql(u8, t, "reply") or std.mem.eql(u8, t, "frame") or std.mem.eql(u8, t, "end")) {
        const id = util.int(hdr.value, "id") orelse return;
        f.routeFromAgent(link, t, @intCast(id), hdr.value, body);
    } else if (std.mem.eql(u8, t, "stats")) {
        const copy = a.dupe(u8, body orelse "null") catch return;
        f.lock();
        if (link.stats) |x| a.free(x);
        link.stats = copy;
        f.unlock();
        f.store.touchMachine(link.machine_id, null, util.nowMs());
        publishMachine(f, link.machine_id);
    } else if (std.mem.eql(u8, t, "pong")) {
        // keepalive
    } else if (std.mem.eql(u8, t, "update-ack")) {
        const ok = util.boolean(hdr.value, "ok") orelse false;
        const v = util.str(hdr.value, "version") orelse "unknown";
        const err = util.str(hdr.value, "error");
        f.store.audit("agent", if (ok) "agent.update.applied" else "agent.update.failed", link.machine_id, null, if (err) |e| e[0..@min(e.len, 800)] else v, util.nowMs());
        if (!ok) std.log.warn("agent {s} refused update {s}: {s}", .{ link.machine_id, v, err orelse "" });
    }
}

// ---------------------------------------------------------------- updates

const PushResult = enum { ok, offline, unsupported, failed };

var update_mu: Io.Mutex = .init;
var update_last: std.StringArrayHashMapUnmanaged(i64) = .empty;

/// Push the hub's loader/runtime to one machine. Returns unsupported for agents
/// older than the hot-update protocol (they need the one-time installer).
pub fn pushUpdate(f: *Fleet, machine_id: []const u8, automatic: bool) PushResult {
    var link: *Link = undefined;
    {
        f.lock();
        defer f.unlock();
        link = f.linkLocked(machine_id) orelse return .offline;
    }
    var caps_arena = std.heap.ArenaAllocator.init(f.gpa);
    defer caps_arena.deinit();
    if (!update.canUpdate(caps_arena.allocator(), link.caps)) return .unsupported;

    var arena = std.heap.ArenaAllocator.init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const shipped = update.shippedVersion(f, a) catch return .failed;
    if (!automatic) {
        const have = update.reportedVersion(a, link.info) orelse "unknown";
        if (std.mem.eql(u8, have, shipped)) return .ok; // already current; nothing to push
    }
    const msg = update.buildMessage(f, a) catch return .failed;
    f.sendToLink(link, msg, null) catch return .failed;
    f.store.audit("agent", "agent.update.push", machine_id, null, shipped, util.nowMs());
    return .ok;
}

/// On connect: bring a hot-updatable agent to the hub's version. Agents that
/// predate the protocol are left to the one-time installer and the UI notice.
fn maybeAutoUpdate(f: *Fleet, link: *Link) void {
    var arena = std.heap.ArenaAllocator.init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const shipped = update.shippedVersion(f, a) catch return;
    if (std.mem.eql(u8, shipped, "unknown")) return;
    const have = update.reportedVersion(a, link.info) orelse return;
    if (std.mem.eql(u8, have, shipped)) return;
    if (!update.canUpdate(a, link.caps)) return;

    const now = util.nowMs();
    update_mu.lockUncancelable(f.io);
    const last = update_last.get(link.machine_id) orelse 0;
    if (now - last < 30_000) {
        update_mu.unlock(f.io);
        return;
    }
    update_last.put(f.gpa, link.machine_id, now) catch {};
    update_mu.unlock(f.io);

    const msg = update.buildMessage(f, a) catch return;
    f.sendToLink(link, msg, null) catch return;
    f.store.audit("agent", "agent.update.push", link.machine_id, null, shipped, now);
    std.log.info("agent {s} {s} -> {s}: pushed hot update", .{ link.machine_id, have, shipped });
}

// ---------------------------------------------------------------- bootstrap

const StreamKind = enum { control, workspace, events };

const StreamCtx = struct {
    kind: StreamKind,
    fleet: *Fleet,
};

var ctx_control: StreamCtx = undefined;
var ctx_workspace: StreamCtx = undefined;
var ctx_events: StreamCtx = undefined;

/// Open the host-wide streams and seed the session list.
fn bootstrap(f: *Fleet, link: *Link) void {
    ctx_control = .{ .kind = .control, .fleet = f };
    ctx_workspace = .{ .kind = .workspace, .fleet = f };
    ctx_events = .{ .kind = .events, .fleet = f };
    // Session list first so control frames have rows to land on.
    refreshList(f, link);
    _ = f.openStream(link, "session/control", "{}", &ctx_control, onHostFrame, onHostEnd, null) catch {};
    _ = f.openStream(link, "workspace/follow", "{}", &ctx_workspace, onHostFrame, onHostEnd, null) catch {};
    _ = f.openStream(link, "$events", "{}", &ctx_events, onHostFrame, onHostEnd, null) catch {};
    // Cursor status & multi-harness probe, best effort.
    spawnForLink(f, link, cursorStatusThread);
    @import("orchestrate.zig").pokePoll();
}

/// Detached helper threads get (fleet, machine_id copy, gen) and re-resolve the link
/// under the lock, so a replaced or freed link is never dereferenced.
const LinkRef = struct {
    f: *Fleet,
    mid: []u8,
    gen: u64,
    fn deinit(r: LinkRef) void {
        r.f.gpa.free(r.mid);
    }
};

fn spawnForLink(f: *Fleet, link: *Link, comptime func: fn (LinkRef) void) void {
    const ref: LinkRef = .{ .f = f, .mid = f.gpa.dupe(u8, link.machine_id) catch return, .gen = link.gen };
    const t = std.Thread.spawn(.{}, func, .{ref}) catch {
        ref.deinit();
        return;
    };
    t.detach();
}

fn cursorStatusThread(ref: LinkRef) void {
    defer ref.deinit();
    const f = ref.f;
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const r = f.call(arena.allocator(), ref.mid, "cursor/status", "{}", 30_000) catch return;
    if (!r.ok) return;
    const copy = f.gpa.dupe(u8, r.body) catch return;
    f.lock();
    const link = f.linkGenLocked(ref.mid, ref.gen) orelse {
        f.unlock();
        f.gpa.free(copy);
        return;
    };
    if (link.cursor_status) |x| f.gpa.free(x);
    link.cursor_status = copy;
    f.unlock();
    publishMachine(f, ref.mid);
}

/// Reload session/list asynchronously (never synchronously from a link reader thread).
pub fn refreshList(f: *Fleet, link: *Link) void {
    spawnForLink(f, link, refreshListThread);
}

var list_mu: Io.Mutex = .init;

fn refreshListThread(ref: LinkRef) void {
    defer ref.deinit();
    const f = ref.f;
    list_mu.lockUncancelable(f.io);
    defer list_mu.unlock(f.io);
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const r = f.call(a, ref.mid, "session/list", "{\"_request\":{}}", 30_000) catch return;
    if (!r.ok) {
        f.lock();
        if (f.linkGenLocked(ref.mid, ref.gen)) |l| setErrorLocked(f, l, r.body);
        f.unlock();
        return;
    }
    var p = util.parse(a, r.body) catch return;
    defer p.deinit();
    const items = util.arr(p.value, "items") orelse return;
    var marks = f.store.finishMarks(a, ref.mid) catch std.StringHashMapUnmanaged(i64).empty;
    _ = &marks;
    var seen: std.StringArrayHashMapUnmanaged(void) = .empty;
    var changed: std.ArrayList([]const u8) = .empty;
    var removed: std.ArrayList([]u8) = .empty;
    f.lock();
    const link = f.linkGenLocked(ref.mid, ref.gen) orelse {
        f.unlock();
        return;
    };
    for (items) |it| {
        const sid = util.str(it, "sessionId") orelse continue;
        seen.put(a, sid, {}) catch {};
        const s = getOrCreateSession(f, link, sid) orelse continue;
        const sum = util.stringify(f.gpa, it) catch continue;
        if (s.summary) |x| f.gpa.free(x);
        s.summary = sum;
        const was_running = s.running;
        s.running = util.boolean(it, "running") orelse s.running;
        s.updated_at = util.int(it, "updatedAt") orelse s.updated_at;
        if (marks.get(sid)) |fa| {
            if (s.finished_at == null or s.finished_at.? < fa) s.finished_at = fa;
        }
        // A run that ended while the hub was not watching (e.g. hub restart).
        if (was_running and !s.running and s.finished_at == null) s.finished_at = util.nowMs();
        changed.append(a, s.session_id) catch {};
    }
    var i: usize = 0;
    while (i < link.sessions.count()) {
        const k = link.sessions.keys()[i];
        if (!seen.contains(k)) {
            const s = link.sessions.values()[i];
            removed.append(a, a.dupe(u8, k) catch "") catch {};
            link.sessions.swapRemoveAt(i);
            freeSession(f.gpa, s);
        } else i += 1;
    }
    for (link.sessions.values()) |sm| sm.dirty = true;
    f.unlock();
    f.dirty_any.store(true, .release);
    _ = &changed;
    for (removed.items) |sid| publishSessionRemove(f, ref.mid, sid);
    publishMachine(f, ref.mid);
    @import("repos.zig").pokeScan();
}

fn setErrorLocked(f: *Fleet, link: *Link, body: []const u8) void {
    const copy = f.gpa.dupe(u8, body[0..@min(body.len, 600)]) catch return;
    if (link.last_error) |x| f.gpa.free(x);
    link.last_error = copy;
}

fn setError(f: *Fleet, link: *Link, body: []const u8) void {
    f.lock();
    setErrorLocked(f, link, body);
    f.unlock();
}

fn getOrCreateSession(f: *Fleet, link: *Link, sid: []const u8) ?*SessionMirror {
    if (link.sessions.get(sid)) |s| return s;
    const s = f.gpa.create(SessionMirror) catch return null;
    s.* = .{ .session_id = f.gpa.dupe(u8, sid) catch {
        f.gpa.destroy(s);
        return null;
    } };
    link.sessions.put(f.gpa, s.session_id, s) catch {
        f.gpa.free(s.session_id);
        f.gpa.destroy(s);
        return null;
    };
    return s;
}

// ---------------------------------------------------------------- host stream frames

fn onHostEnd(ctx: *anyopaque, link: *Link, err: ?[]const u8) void {
    const c: *StreamCtx = @ptrCast(@alignCast(ctx));
    const f = c.fleet;
    if (err) |e| setError(f, link, e);
    // Re-open after a short delay if the link is still up (host reloads end streams).
    if (!link.alive) return;
    const ref: LinkRef = .{ .f = f, .mid = f.gpa.dupe(u8, link.machine_id) catch return, .gen = link.gen };
    const t = std.Thread.spawn(.{}, reopenThread, .{ ref, c.kind }) catch {
        ref.deinit();
        return;
    };
    t.detach();
}

fn reopenThread(ref: LinkRef, kind: StreamKind) void {
    defer ref.deinit();
    const f = ref.f;
    util.sleepMs(2000);
    // openStream takes the link pointer; it is only safe while the link is current.
    // The serve thread frees a replaced link only after its own reader exits, and
    // never frees the current one, so resolving under the lock and opening right away is safe
    // enough: a racing replacement makes openStream fail with Offline.
    f.lock();
    const link = f.linkGenLocked(ref.mid, ref.gen);
    f.unlock();
    const l = link orelse return;
    switch (kind) {
        .control => {
            refreshList(f, l);
            _ = f.openStream(l, "session/control", "{}", &ctx_control, onHostFrame, onHostEnd, null) catch {};
        },
        .workspace => _ = f.openStream(l, "workspace/follow", "{}", &ctx_workspace, onHostFrame, onHostEnd, null) catch {},
        .events => _ = f.openStream(l, "$events", "{}", &ctx_events, onHostFrame, onHostEnd, null) catch {},
    }
}

fn onHostFrame(ctx: *anyopaque, link: *Link, body: []const u8) void {
    const c: *StreamCtx = @ptrCast(@alignCast(ctx));
    const f = c.fleet;
    var p = util.parse(f.gpa, body) catch return;
    defer p.deinit();
    switch (c.kind) {
        .control => onControl(f, link, p.value),
        .workspace => onWorkspace(f, link, p.value),
        .events => onEvent(f, link, p.value),
    }
}

/// A subagent session: its origin is "subagent", or it carries the subagent projection.
/// A parentSessionId alone is not enough: forks name their source session there too, and
/// a fork is an ordinary session that should notify like any other. Caller holds f.mu.
fn isChildSession(s: *SessionMirror) bool {
    if (s.proj.get("subagent")) |raw| if (!std.mem.eql(u8, raw, "null")) return true;
    const sum = s.summary orelse return false;
    if (std.mem.find(u8, sum, "\"origin\":\"subagent\"") != null) return true;
    return false;
}

fn countArr(v: ?Value) usize {
    const x = v orelse return 0;
    return switch (x) {
        .array => |a| a.items.len,
        else => 0,
    };
}

fn setProj(gpa: Allocator, s: *SessionMirror, key: []const u8, v: Value) void {
    const raw = util.stringify(gpa, v) catch return;
    if (s.proj.getPtr(key)) |slot| {
        gpa.free(slot.*);
        slot.* = raw;
    } else {
        const k = gpa.dupe(u8, key) catch {
            gpa.free(raw);
            return;
        };
        s.proj.put(gpa, k, raw) catch {
            gpa.free(k);
            gpa.free(raw);
        };
    }
}

fn inboxMessageSourceKind(msg: Value) []const u8 {
    return util.str(util.field(msg, "source"), "kind") orelse "";
}

fn writeInboxQueueItem(jw: *Jw, msg: Value, placement: []const u8) !void {
    const id = util.str(msg, "id") orelse return;
    try jw.obj();
    try jw.kStr("id", id);
    try jw.kStr("placement", placement);
    if (util.str(util.field(msg, "source"), "rpcId")) |rpc_id| {
        try jw.kStr("rpcId", rpc_id);
    }
    try jw.key("content");
    if (util.field(msg, "content")) |c| {
        try jw.value(c);
    } else {
        try jw.arr();
        try jw.endArr();
    }
    try jw.end();
}

const InboxQueue = struct { raw: []u8, count: usize };

/// Convert a DSH 0.2.x `inbox` projection (`{"next-turn":[...],"next-step":[...]}`)
/// into the normalized `[SessionQueuedItem]` array consumed by UI followers.
/// Only user-facing items are surfaced: `next-turn` (excluding plugin injections) as
/// `queued`, and `next-step` with `source.kind == "user"` as `steering`.
fn inboxToQueueJson(a: Allocator, v: Value) !InboxQueue {
    var jw: Jw = undefined;
    jw.init(a);
    try jw.arr();
    var count: usize = 0;
    if (util.arr(v, "next-turn")) |nt_items| {
        for (nt_items) |msg| {
            if (std.mem.eql(u8, inboxMessageSourceKind(msg), "plugin")) continue;
            if (util.str(msg, "id") == null) continue;
            try writeInboxQueueItem(&jw, msg, "queued");
            count += 1;
        }
    }
    if (util.arr(v, "next-step")) |ns_items| {
        for (ns_items) |msg| {
            if (!std.mem.eql(u8, inboxMessageSourceKind(msg), "user")) continue;
            if (util.str(msg, "id") == null) continue;
            try writeInboxQueueItem(&jw, msg, "steering");
            count += 1;
        }
    }
    try jw.endArr();
    return .{ .raw = jw.written(), .count = count };
}

fn applyInboxQueue(gpa: Allocator, a: Allocator, s: *SessionMirror, v: Value) bool {
    const q = inboxToQueueJson(a, v) catch return false;
    const changed = if (s.queue_raw) |old| !std.mem.eql(u8, old, q.raw) else q.count > 0;
    const dup = gpa.dupe(u8, q.raw) catch return false;
    if (s.queue_raw) |old| gpa.free(old);
    s.queue_raw = dup;
    s.queue = q.count;
    return changed;
}

/// Apply one projection entry; returns true when the session's queue representation changed.
fn applyProjEntry(gpa: Allocator, a: Allocator, s: *SessionMirror, key: []const u8, val: Value) bool {
    setProj(gpa, s, key, val);
    if (std.mem.eql(u8, key, "inbox")) return applyInboxQueue(gpa, a, s, val);
    return false;
}

/// Apply a `projection` control frame: supports both DSH 0.2.x (`changes: [{key, val}]`)
/// and legacy DSH 0.1.x (top-level `key` + `value`). Returns true when the queue changed.
fn applyProjectionFrame(gpa: Allocator, a: Allocator, s: *SessionMirror, v: Value) bool {
    var queue_changed = false;
    if (util.arr(v, "changes")) |changes| {
        for (changes) |ch| {
            const key = util.str(ch, "key") orelse continue;
            const val = util.field(ch, "val") orelse util.field(ch, "value") orelse continue;
            if (applyProjEntry(gpa, a, s, key, val)) queue_changed = true;
        }
        return queue_changed;
    }
    const key = util.str(v, "key") orelse return false;
    if (util.field(v, "value")) |pv| {
        if (applyProjEntry(gpa, a, s, key, pv)) queue_changed = true;
    }
    return queue_changed;
}

fn appendUniqueSid(a: Allocator, list: *std.ArrayList([]const u8), sid: []const u8) void {
    for (list.items) |existing| if (std.mem.eql(u8, existing, sid)) return;
    list.append(a, a.dupe(u8, sid) catch return) catch {};
}

fn onControl(f: *Fleet, link: *Link, v: Value) void {
    const t = util.str(v, "type") orelse return;
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var touched: std.ArrayList([]const u8) = .empty;
    var queue_sids: std.ArrayList([]const u8) = .empty;
    var need_list = false;
    f.lock();
    if (std.mem.eql(u8, t, "baseline")) {
        const bv = util.field(v, "value");
        if (util.obj(util.field(bv, "projections"))) |projs| {
            var it = projs.iterator();
            while (it.next()) |e| {
                const s = link.sessions.get(e.key_ptr.*) orelse getOrCreateSession(f, link, e.key_ptr.*) orelse continue;
                var q_changed = false;
                if (util.obj(util.field(e.value_ptr.*, "values"))) |vals| {
                    var vi = vals.iterator();
                    while (vi.next()) |pv| {
                        if (applyProjEntry(f.gpa, a, s, pv.key_ptr.*, pv.value_ptr.*)) q_changed = true;
                    }
                }
                appendUniqueSid(a, &touched, s.session_id);
                if (q_changed) appendUniqueSid(a, &queue_sids, s.session_id);
            }
        }
        if (util.obj(util.field(bv, "queues"))) |qs| {
            var it = qs.iterator();
            while (it.next()) |e| if (link.sessions.get(e.key_ptr.*)) |s| {
                const raw = util.stringify(f.gpa, e.value_ptr.*) catch null;
                if (raw) |r| {
                    const changed = if (s.queue_raw) |old| !std.mem.eql(u8, old, r) else countArr(e.value_ptr.*) > 0;
                    if (s.queue_raw) |x| f.gpa.free(x);
                    s.queue_raw = r;
                    if (changed) appendUniqueSid(a, &queue_sids, s.session_id);
                }
                s.queue = countArr(e.value_ptr.*);
                appendUniqueSid(a, &touched, s.session_id);
            };
        }
        if (util.obj(util.field(bv, "jobs"))) |js| {
            var it = js.iterator();
            while (it.next()) |e| if (link.sessions.get(e.key_ptr.*)) |s| {
                const raw = util.stringify(f.gpa, e.value_ptr.*) catch null;
                if (raw) |r| {
                    const changed = if (s.jobs_raw) |old| !std.mem.eql(u8, old, r) else countRunningJobs(e.value_ptr.*) > 0;
                    if (s.jobs_raw) |x| f.gpa.free(x);
                    s.jobs_raw = r;
                    if (changed) appendUniqueSid(a, &queue_sids, s.session_id);
                }
                s.jobs = countRunningJobs(e.value_ptr.*);
                appendUniqueSid(a, &touched, s.session_id);
            };
        }
    } else if (std.mem.eql(u8, t, "projection")) {
        const sid = util.str(v, "sessionId") orelse {
            f.unlock();
            return;
        };
        if (link.sessions.get(sid) == null) need_list = true;
        if (getOrCreateSession(f, link, sid)) |s| {
            const q_changed = applyProjectionFrame(f.gpa, a, s, v);
            appendUniqueSid(a, &touched, sid);
            if (q_changed) appendUniqueSid(a, &queue_sids, sid);
        }
    } else if (std.mem.eql(u8, t, "queue") or std.mem.eql(u8, t, "jobs")) {
        const sid = util.str(v, "sessionId") orelse {
            f.unlock();
            return;
        };
        if (getOrCreateSession(f, link, sid)) |s| {
            const is_q = std.mem.eql(u8, t, "queue");
            const field_v = util.field(v, if (is_q) "items" else "jobs");
            if (field_v) |fv| {
                const raw = util.stringify(f.gpa, fv) catch null;
                if (is_q) {
                    if (s.queue_raw) |x| f.gpa.free(x);
                    s.queue_raw = raw;
                    s.queue = countArr(fv);
                } else {
                    if (s.jobs_raw) |x| f.gpa.free(x);
                    s.jobs_raw = raw;
                    s.jobs = countRunningJobs(fv);
                }
            }
            appendUniqueSid(a, &touched, sid);
            appendUniqueSid(a, &queue_sids, sid);
        }
    }
    f.unlock();
    for (touched.items) |sid| markDirty(f, link, sid);
    for (queue_sids.items) |sid| @import("follow.zig").pushControl(f, link.machine_id, sid);
    if (need_list) refreshList(f, link);
}

fn countRunningJobs(v: Value) usize {
    const items = switch (v) {
        .array => |x| x.items,
        else => return 0,
    };
    var n: usize = 0;
    for (items) |j| {
        const st = util.str(j, "status") orelse "";
        if (std.mem.eql(u8, st, "running") or std.mem.eql(u8, st, "stopping")) n += 1;
    }
    return n;
}

fn onWorkspace(f: *Fleet, link: *Link, v: Value) void {
    const t = util.str(v, "type") orelse return;
    const a = f.gpa;
    // We keep a normalized {"items":[...],"archived":[...]} document.
    f.lock();
    var doc: std.json.Parsed(Value) = blk: {
        const cur = link.workspaces_raw orelse "{\"items\":[],\"archived\":[]}";
        break :blk util.parse(a, cur) catch {
            f.unlock();
            return;
        };
    };
    f.unlock();
    defer doc.deinit();
    const da = doc.arena.allocator();
    var items: std.json.Array = if (util.field(doc.value, "items")) |x| switch (x) {
        .array => |arr| arr,
        else => std.json.Array.init(da),
    } else std.json.Array.init(da);
    var archived: Value = util.field(doc.value, "archived") orelse .{ .array = std.json.Array.init(da) };
    if (std.mem.eql(u8, t, "baseline")) {
        const bv = util.field(v, "value");
        items = std.json.Array.init(da);
        if (util.arr(bv, "items")) |xs| for (xs) |x| items.append(x) catch {};
        if (util.field(bv, "archivedSessionIds")) |x| archived = x;
    } else if (std.mem.eql(u8, t, "upsert")) {
        const w = util.field(v, "workspace") orelse return;
        const wid = util.str(w, "workspaceId") orelse return;
        var replaced = false;
        for (items.items) |*x| if (std.mem.eql(u8, util.str(x.*, "workspaceId") orelse "", wid)) {
            x.* = w;
            replaced = true;
        };
        if (!replaced) {
            items.append(w) catch {};
            @import("repos.zig").pokeScan();
        }
    } else if (std.mem.eql(u8, t, "remove")) {
        const wid = util.str(v, "workspaceId") orelse return;
        var i: usize = 0;
        while (i < items.items.len) {
            if (std.mem.eql(u8, util.str(items.items[i], "workspaceId") orelse "", wid)) _ = items.orderedRemove(i) else i += 1;
        }
    } else if (std.mem.eql(u8, t, "order")) {
        const ids = util.arr(v, "workspaceIds") orelse return;
        var next = std.json.Array.init(da);
        for (ids) |id| {
            const ids_s = switch (id) {
                .string => |x| x,
                else => continue,
            };
            for (items.items) |x| if (std.mem.eql(u8, util.str(x, "workspaceId") orelse "", ids_s)) next.append(x) catch {};
        }
        for (items.items) |x| {
            var found = false;
            for (next.items) |y| if (std.mem.eql(u8, util.str(x, "workspaceId") orelse "", util.str(y, "workspaceId") orelse "")) {
                found = true;
            };
            if (!found) next.append(x) catch {};
        }
        items = next;
    } else if (std.mem.eql(u8, t, "archived")) {
        archived = util.field(v, "archivedSessionIds") orelse archived;
    } else return;

    var jw: Jw = undefined;
    jw.init(a);
    defer jw.deinit();
    jw.obj() catch return;
    jw.key("items") catch return;
    jw.value(.{ .array = items }) catch return;
    jw.key("archived") catch return;
    jw.value(archived) catch return;
    jw.end() catch return;
    const out = jw.toOwned() catch return;

    // Apply archived flags to sessions.
    var changed: std.ArrayList([]u8) = .empty;
    defer {
        for (changed.items) |x| a.free(x);
        changed.deinit(a);
    }
    f.lock();
    if (link.workspaces_raw) |x| a.free(x);
    link.workspaces_raw = out;
    const arch_items: []Value = switch (archived) {
        .array => |x| x.items,
        else => &.{},
    };
    for (link.sessions.values()) |s| {
        var is_arch = false;
        for (arch_items) |x| switch (x) {
            .string => |sid| if (std.mem.eql(u8, sid, s.session_id)) {
                is_arch = true;
            },
            else => {},
        };
        if (is_arch != s.archived) {
            s.archived = is_arch;
            changed.append(a, a.dupe(u8, s.session_id) catch continue) catch {};
        }
    }
    const raw_copy = a.dupe(u8, out) catch null;
    f.unlock();
    if (raw_copy) |rc| {
        defer a.free(rc);
        var mb: Jw = undefined;
        mb.init(a);
        defer mb.deinit();
        mb.obj() catch return;
        mb.kStr("t", "workspaces") catch return;
        mb.kStr("machineId", link.machine_id) catch return;
        mb.kRaw("workspaces", rc) catch return;
        mb.end() catch return;
        f.broadcast(mb.written());
    }
    for (changed.items) |sid| markDirty(f, link, sid);
}

fn onEvent(f: *Fleet, link: *Link, v: Value) void {
    const a = f.gpa;
    const t = util.str(v, "type") orelse return;
    if (std.mem.eql(u8, t, "ready")) {
        const cid = util.str(v, "clientId") orelse return;
        const copy = a.dupe(u8, cid) catch return;
        f.lock();
        if (link.events_client_id) |x| a.free(x);
        link.events_client_id = copy;
        f.unlock();
    } else if (std.mem.eql(u8, t, "emit")) {
        const ev = util.str(v, "event") orelse return;
        const args = util.arr(v, "args") orelse &.{};
        if (std.mem.eql(u8, ev, "api-session/status") and args.len >= 2) {
            const sid = switch (args[0]) {
                .string => |s| s,
                else => return,
            };
            const running = switch (args[1]) {
                .bool => |b| b,
                else => return,
            };
            var was_running = false;
            var exists = true;
            var child = false;
            const now = util.nowMs();
            f.lock();
            if (link.sessions.get(sid)) |s| {
                child = isChildSession(s);
                was_running = s.running;
                s.running = running;
                if (!running) s.updated_at = now;
                if (was_running and !running) {
                    s.finished_at = now;
                    @import("repos.zig").pokeScan();
                }
            } else exists = false;
            f.unlock();
            if (!exists) refreshList(f, link) else markDirty(f, link, sid);
            if (was_running and !running) {
                f.store.markFinished(link.machine_id, sid, now);
                @import("orchestrate.zig").onDshSessionFinished(link.machine_id, sid);
                // Subagents report to their parent; only top-level sessions page you.
                if (!child) notify.sessionFinished(f, link.machine_id, sid);
            }
        } else if (std.mem.eql(u8, ev, "api-session/activity") and args.len >= 2) {
            const sid = switch (args[0]) {
                .string => |s| s,
                else => return,
            };
            f.lock();
            if (link.sessions.get(sid)) |s| s.updated_at = switch (args[1]) {
                .integer => |i| i,
                else => s.updated_at,
            };
            f.unlock();
            markDirty(f, link, sid);
        } else if (std.mem.eql(u8, ev, "api-session/added") or std.mem.eql(u8, ev, "api-session/removed")) {
            refreshList(f, link);
        } else if (std.mem.eql(u8, ev, "api-session/error") and args.len >= 2) {
            const msg = switch (args[1]) {
                .string => |s| s,
                else => "session error",
            };
            var b: [600]u8 = undefined;
            const m = std.fmt.bufPrint(&b, "{s}", .{msg[0..@min(msg.len, 500)]}) catch return;
            f.toast("error", m);
        }
    } else if (std.mem.eql(u8, t, "waterfall")) {
        const ev = util.str(v, "event") orelse return;
        const eid = util.str(v, "eventId") orelse return;
        const agent_id = util.str(v, "agentId") orelse return;
        const kind: []const u8 = if (std.mem.eql(u8, ev, "approval/request")) "approval" else if (std.mem.eql(u8, ev, "user-questions/request")) "question" else {
            // Unknown waterfall: delegate immediately so the host is never blocked by us.
            answerNext(f, link, eid);
            return;
        };
        const req_raw = util.stringify(a, util.field(v, "request") orelse .null) catch return;
        const it: fleet_mod.Interaction = .{
            .event_id = a.dupe(u8, eid) catch return,
            .session_id = a.dupe(u8, agent_id) catch return,
            .kind = kind,
            .request = req_raw,
            .received_at = util.nowMs(),
        };
        f.lock();
        link.interactions.put(a, it.event_id, it) catch {};
        f.unlock();
        var jw: Jw = undefined;
        jw.init(a);
        defer jw.deinit();
        jw.obj() catch return;
        jw.kStr("t", "interaction") catch return;
        jw.key("interaction") catch return;
        Fleet.writeInteraction(&jw, link.machine_id, it) catch return;
        jw.end() catch return;
        f.broadcast(jw.written());
        markDirty(f, link, agent_id);
        publishMachine(f, link.machine_id);
        notify.interaction(f, link.machine_id, agent_id, kind, req_raw);
    } else if (std.mem.eql(u8, t, "cancel")) {
        const eid = util.str(v, "eventId") orelse return;
        removeInteraction(f, link, eid, "host");
    }
}

/// Remove a pending interaction and tell clients.
pub fn removeInteraction(f: *Fleet, link: *Link, event_id: []const u8, by: ?[]const u8) void {
    var sid: ?[]u8 = null;
    f.lock();
    if (link.interactions.fetchSwapRemove(event_id)) |kv| {
        sid = f.gpa.dupe(u8, kv.value.session_id) catch null;
        freeInteraction(f.gpa, kv.value);
    }
    f.unlock();
    if (sid) |s| {
        defer f.gpa.free(s);
        publishInteractionRemove(f, link.machine_id, event_id, by);
        markDirty(f, link, s);
        publishMachine(f, link.machine_id);
    }
}

fn answerNext(f: *Fleet, link: *Link, eid: []const u8) void {
    f.lock();
    const cid = if (link.events_client_id) |x| f.gpa.dupe(u8, x) catch null else null;
    f.unlock();
    const c = cid orelse return;
    defer f.gpa.free(c);
    const args = std.fmt.allocPrint(f.gpa, "{{\"clientId\":{f},\"eventId\":{f},\"outcome\":{{\"kind\":\"next\"}}}}", .{ std.json.fmt(c, .{}), std.json.fmt(eid, .{}) }) catch return;
    defer f.gpa.free(args);
    f.fireCall(link, "$events/result", args);
}

// ---------------------------------------------------------------- publishing

/// Coalesced session publishing: mark dirty; the flusher thread sends at most every 250ms.
/// Immediately mirror a renamed session's title so every browser sees it without waiting for session/list.
pub fn setSessionTitle(f: *Fleet, mid: []const u8, sid: []const u8, title: []const u8) void {
    f.lock();
    const link = f.links.get(mid);
    if (link) |l| {
        if (l.sessions.get(sid)) |s| {
            setProj(f.gpa, s, "title", .{ .string = title });
            s.dirty = true;
            f.dirty_any.store(true, .release);
        }
    }
    f.unlock();
}

pub fn markDirty(f: *Fleet, link: *Link, sid: []const u8) void {
    f.lock();
    if (link.sessions.get(sid)) |s| s.dirty = true;
    f.unlock();
    f.dirty_any.store(true, .release);
}

pub fn flusher(f: *Fleet) void {
    while (true) {
        util.sleepMs(250);
        if (!f.dirty_any.swap(false, .acq_rel)) continue;
        var arena: std.heap.ArenaAllocator = .init(f.gpa);
        defer arena.deinit();
        const a = arena.allocator();
        var msgs: std.ArrayList([]u8) = .empty;
        f.lock();
        for (f.links.keys(), f.links.values()) |mid, l| {
            for (l.sessions.values()) |s| {
                if (!s.dirty) continue;
                s.dirty = false;
                var jw: Jw = undefined;
                jw.init(a);
                jw.obj() catch continue;
                jw.kStr("t", "session") catch continue;
                jw.key("session") catch continue;
                f.writeSession(a, &jw, mid, l, s) catch continue;
                jw.end() catch continue;
                msgs.append(a, jw.written()) catch {};
            }
        }
        f.unlock();
        for (msgs.items) |m| f.broadcast(m);
    }
}

pub fn publishSession(f: *Fleet, link: *Link, sid: []const u8) void {
    markDirty(f, link, sid);
}

pub fn publishSessionRemove(f: *Fleet, machine_id: []const u8, sid: []const u8) void {
    var b: [512]u8 = undefined;
    const m = std.fmt.bufPrint(&b, "{{\"t\":\"session-remove\",\"machineId\":{f},\"sessionId\":{f}}}", .{ std.json.fmt(machine_id, .{}), std.json.fmt(sid, .{}) }) catch return;
    f.broadcast(m);
}

pub fn publishInteractionRemove(f: *Fleet, machine_id: []const u8, eid: []const u8, by: ?[]const u8) void {
    var b: [640]u8 = undefined;
    const m = std.fmt.bufPrint(&b, "{{\"t\":\"interaction-remove\",\"machineId\":{f},\"eventId\":{f},\"answeredBy\":{f}}}", .{ std.json.fmt(machine_id, .{}), std.json.fmt(eid, .{}), std.json.fmt(by, .{}) }) catch return;
    f.broadcast(m);
}

pub fn publishMachine(f: *Fleet, machine_id: []const u8) void {
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const rows = f.store.listMachines(a) catch return;
    for (rows) |r| {
        if (!std.mem.eql(u8, r.id, machine_id)) continue;
        var jw: Jw = undefined;
        jw.init(a);
        jw.obj() catch return;
        jw.kStr("t", "machine") catch return;
        jw.key("machine") catch return;
        f.lock();
        f.writeMachine(&jw, r) catch {
            f.unlock();
            return;
        };
        f.unlock();
        jw.end() catch return;
        f.broadcast(jw.written());
        return;
    }
}

/// Keepalive pings to every agent (every 20s).
pub fn pinger(f: *Fleet) void {
    while (true) {
        util.sleepMs(20_000);
        var conns: [64]*ws.Conn = undefined;
        var n: usize = 0;
        f.lock();
        for (f.links.values()) |l| {
            if (!l.alive or n == conns.len) continue;
            conns[n] = l.conn;
            n += 1;
        }
        f.unlock();
        var b: [64]u8 = undefined;
        const m = std.fmt.bufPrint(&b, "{{\"t\":\"ping\",\"ts\":{d}}}", .{util.nowMs()}) catch continue;
        for (conns[0..n]) |c| c.write(m, .text) catch {};
    }
}

test "inboxToQueueJson maps next-turn queued and next-step user steering, skipping plugin context" {
    const a = std.testing.allocator;
    var arena: std.heap.ArenaAllocator = .init(a);
    defer arena.deinit();
    const aa = arena.allocator();
    const raw =
        \\{
        \\  "next-turn": [
        \\    {"id":"m1","role":"user","content":[{"type":"text","text":"follow up"}],"source":{"kind":"user","rpcId":"r1"}},
        \\    {"id":"m-plug","role":"user","content":[{"type":"text","text":"internal"}],"source":{"kind":"plugin","plugin":"x"}}
        \\  ],
        \\  "next-step": [
        \\    {"id":"m-ctx","role":"user","content":[{"type":"text","text":"instructions"}],"source":{"kind":"plugin","plugin":"inst"}},
        \\    {"id":"m2","role":"user","content":[{"type":"text","text":"steer now"}],"source":{"kind":"user","rpcId":"r2"}}
        \\  ]
        \\}
    ;
    var parsed = try util.parse(aa, raw);
    defer parsed.deinit();
    const q = try inboxToQueueJson(aa, parsed.value);
    try std.testing.expectEqual(@as(usize, 2), q.count);
    var qp = try util.parse(aa, q.raw);
    defer qp.deinit();
    const arr = qp.value.array.items;
    try std.testing.expectEqual(@as(usize, 2), arr.len);
    try std.testing.expectEqualStrings("m1", util.str(arr[0], "id").?);
    try std.testing.expectEqualStrings("queued", util.str(arr[0], "placement").?);
    try std.testing.expectEqualStrings("r1", util.str(arr[0], "rpcId").?);
    try std.testing.expectEqualStrings("m2", util.str(arr[1], "id").?);
    try std.testing.expectEqualStrings("steering", util.str(arr[1], "placement").?);
    try std.testing.expectEqualStrings("r2", util.str(arr[1], "rpcId").?);
}

test "applyProjectionFrame handles DSH 0.2 changes array and legacy 0.1 key/value" {
    const gpa = std.testing.allocator;
    var arena: std.heap.ArenaAllocator = .init(gpa);
    defer arena.deinit();
    const aa = arena.allocator();
    var s: SessionMirror = .{ .session_id = try gpa.dupe(u8, "s1") };
    defer {
        gpa.free(s.session_id);
        if (s.summary) |x| gpa.free(x);
        if (s.queue_raw) |x| gpa.free(x);
        if (s.jobs_raw) |x| gpa.free(x);
        var it = s.proj.iterator();
        while (it.next()) |e| {
            gpa.free(e.key_ptr.*);
            gpa.free(e.value_ptr.*);
        }
        s.proj.deinit(gpa);
    }

    // DSH 0.2.x projection frame with changes array
    const f02 =
        \\{
        \\  "type": "projection",
        \\  "sessionId": "s1",
        \\  "seq": 12,
        \\  "changes": [
        \\    {"key": "title", "val": "Fix queue"},
        \\    {"key": "inbox", "val": {"next-turn": [{"id":"q1","role":"user","content":[{"type":"text","text":"next"}],"source":{"kind":"user"}}], "next-step": []}}
        \\  ]
        \\}
    ;
    var p02 = try util.parse(aa, f02);
    defer p02.deinit();
    try std.testing.expect(applyProjectionFrame(gpa, aa, &s, p02.value));
    try std.testing.expectEqual(@as(usize, 1), s.queue);
    try std.testing.expectEqualStrings("\"Fix queue\"", s.proj.get("title").?);
    try std.testing.expect(s.queue_raw != null);

    // Same inbox again -> queue_changed is false
    try std.testing.expect(!applyProjectionFrame(gpa, aa, &s, p02.value));

    // Emptying inbox -> queue_changed is true and queue returns to 0
    const f02_empty =
        \\{"type":"projection","sessionId":"s1","seq":13,"changes":[{"key":"inbox","val":{"next-turn":[],"next-step":[]}}]}
    ;
    var p02e = try util.parse(aa, f02_empty);
    defer p02e.deinit();
    try std.testing.expect(applyProjectionFrame(gpa, aa, &s, p02e.value));
    try std.testing.expectEqual(@as(usize, 0), s.queue);
    try std.testing.expectEqualStrings("[]", s.queue_raw.?);

    // Legacy DSH 0.1.x projection frame with top-level key + value
    const f01 =
        \\{"type":"projection","sessionId":"s1","key":"title","value":"Legacy Title"}
    ;
    var p01 = try util.parse(aa, f01);
    defer p01.deinit();
    try std.testing.expect(!applyProjectionFrame(gpa, aa, &s, p01.value));
    try std.testing.expectEqualStrings("\"Legacy Title\"", s.proj.get("title").?);
}