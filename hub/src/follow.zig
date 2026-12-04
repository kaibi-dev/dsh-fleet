//! Per-client session follows (live transcripts), interaction answers, and hub-owned
//! Cursor CLI runs.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const ws = @import("ws.zig");
const fleet_mod = @import("fleet.zig");
const agents = @import("agents.zig");
const Fleet = fleet_mod.Fleet;
const Link = fleet_mod.Link;
const LiveClient = fleet_mod.LiveClient;
const CursorRun = fleet_mod.CursorRun;
const Jw = util.Jw;
const Value = util.Value;

// ---------------------------------------------------------------- follows

/// Heap context for one follow stream. Released by the stream's on_release.
const FollowCtx = struct {
    f: *Fleet,
    client_id: u64,
    sub: []u8,
    machine_id: []u8,
    session_id: []u8,
};

fn findClient(f: *Fleet, id: u64) ?*LiveClient {
    const c = f.clients.get(id) orelse return null;
    return if (c.alive) c else null;
}

fn onFollowFrame(ctx: *anyopaque, _: *Link, body: []const u8) void {
    const c: *FollowCtx = @ptrCast(@alignCast(ctx));
    const f = c.f;
    var hb: [512]u8 = undefined;
    const head = std.fmt.bufPrint(&hb, "{{\"t\":\"frame\",\"sub\":{f},\"data\":", .{std.json.fmt(c.sub, .{})}) catch return;
    f.lock();
    const cl = findClient(f, c.client_id);
    const conn = if (cl) |x| x.conn else null;
    f.unlock();
    if (conn) |cn| cn.writeParts(&.{ head, body, "}" }, .text) catch {};
}

fn onFollowEnd(ctx: *anyopaque, _: *Link, err: ?[]const u8) void {
    const c: *FollowCtx = @ptrCast(@alignCast(ctx));
    const f = c.f;
    var b: [1024]u8 = undefined;
    const m = std.fmt.bufPrint(&b, "{{\"t\":\"end\",\"sub\":{f},\"error\":{f}}}", .{ std.json.fmt(c.sub, .{}), std.json.fmt(err, .{}) }) catch return;
    f.lock();
    const cl = findClient(f, c.client_id);
    const conn = if (cl) |x| x.conn else null;
    if (cl) |x| if (x.subs.fetchSwapRemove(c.sub)) |kv| {
        f.gpa.free(kv.key);
        f.gpa.free(kv.value.machine_id);
        f.gpa.free(kv.value.session_id);
    };
    f.unlock();
    if (conn) |cn| cn.write(m, .text) catch {};
}

fn onFollowRelease(ctx: *anyopaque) void {
    const c: *FollowCtx = @ptrCast(@alignCast(ctx));
    const a = c.f.gpa;
    a.free(c.sub);
    a.free(c.machine_id);
    a.free(c.session_id);
    a.destroy(c);
}

/// Handle {"t":"follow"} from a client.
pub fn follow(f: *Fleet, client: *LiveClient, v: Value) void {
    const a = f.gpa;
    const sub = util.str(v, "sub") orelse return;
    const mid = util.str(v, "machineId") orelse return;
    const sid = util.str(v, "sessionId") orelse return;
    if (sub.len > 128) return;
    unfollow(f, client, sub);
    var args: Jw = undefined;
    args.init(a);
    defer args.deinit();
    args.obj() catch return;
    args.key("request") catch return;
    args.obj() catch return;
    args.key("address") catch return;
    if (util.field(v, "address")) |addr| {
        args.value(addr) catch return;
    } else {
        args.obj() catch return;
        args.kStr("kind", "session") catch return;
        args.kStr("sessionId", sid) catch return;
        args.end() catch return;
    }
    if (util.int(v, "maxMessages")) |n| args.kInt("maxMessages", @max(1, @min(n, 500))) catch return;
    args.kBool("assistantStream", true) catch return;
    args.end() catch return;
    args.end() catch return;

    const ctx = a.create(FollowCtx) catch return;
    ctx.* = .{ .f = f, .client_id = client.id, .sub = a.dupe(u8, sub) catch return, .machine_id = a.dupe(u8, mid) catch return, .session_id = a.dupe(u8, sid) catch return };

    f.lock();
    const link = f.linkLocked(mid);
    const gen = if (link) |l| l.gen else 0;
    f.unlock();
    const l = link orelse {
        sendEnd(client, sub, "machine offline");
        onFollowRelease(ctx);
        return;
    };
    const id = f.openStream(l, "session/follow", args.written(), ctx, onFollowFrame, onFollowEnd, onFollowRelease) catch {
        sendEnd(client, sub, "machine offline");
        onFollowRelease(ctx);
        return;
    };
    f.lock();
    const key = a.dupe(u8, sub) catch {
        f.unlock();
        return;
    };
    client.subs.put(a, key, .{ .machine_id = a.dupe(u8, mid) catch "", .session_id = a.dupe(u8, sid) catch "", .gen = gen, .stream_id = id }) catch {};
    f.unlock();
    // Send the current queue/jobs for this session right away.
    sendControl(f, client, sub, mid, sid);
}

// ---------------------------------------------------------------- terminals

/// True when the machine's registry row (or its live link) says read-only.
fn machineReadOnly(f: *Fleet, a: Allocator, mid: []const u8) bool {
    const rows = f.store.listMachines(a) catch return true;
    for (rows) |r| if (std.mem.eql(u8, r.id, mid)) return r.read_only;
    return true; // unknown machine: refuse
}

/// The live link for a writable machine, or null (offline, read-only, unknown).
fn writableLink(f: *Fleet, a: Allocator, mid: []const u8) ?*Link {
    if (machineReadOnly(f, a, mid)) return null;
    f.lock();
    defer f.unlock();
    const l = f.linkLocked(mid) orelse return null;
    return if (l.read_only) null else l;
}

/// Handle {"t":"term-attach","sub","machineId","termId"}: relay the agent's
/// term/attach stream to this client as frame/end messages, like a follow.
pub fn termAttach(f: *Fleet, client: *LiveClient, v: Value) void {
    const a = f.gpa;
    const sub = util.str(v, "sub") orelse return;
    const mid = util.str(v, "machineId") orelse return;
    const tid = util.str(v, "termId") orelse return;
    if (sub.len > 128 or tid.len == 0 or tid.len > 128) return;
    unfollow(f, client, sub);
    var arena: std.heap.ArenaAllocator = .init(a);
    defer arena.deinit();
    if (machineReadOnly(f, arena.allocator(), mid)) return sendEnd(client, sub, "machine is read-only");

    var args: Jw = undefined;
    args.init(a);
    defer args.deinit();
    args.obj() catch return;
    args.kStr("id", tid) catch return;
    args.end() catch return;

    const ctx = a.create(FollowCtx) catch return;
    ctx.* = .{ .f = f, .client_id = client.id, .sub = a.dupe(u8, sub) catch return, .machine_id = a.dupe(u8, mid) catch return, .session_id = a.dupe(u8, tid) catch return };

    f.lock();
    const link = f.linkLocked(mid);
    const gen = if (link) |l| l.gen else 0;
    const ro = if (link) |l| l.read_only else false;
    f.unlock();
    const l = link orelse {
        sendEnd(client, sub, "machine offline");
        onFollowRelease(ctx);
        return;
    };
    if (ro) {
        sendEnd(client, sub, "machine is read-only");
        onFollowRelease(ctx);
        return;
    }
    const id = f.openStream(l, "term/attach", args.written(), ctx, onFollowFrame, onFollowEnd, onFollowRelease) catch {
        sendEnd(client, sub, "machine offline");
        onFollowRelease(ctx);
        return;
    };
    f.lock();
    const key = a.dupe(u8, sub) catch {
        f.unlock();
        return;
    };
    client.subs.put(a, key, .{ .machine_id = a.dupe(u8, mid) catch "", .session_id = a.dupe(u8, tid) catch "", .gen = gen, .stream_id = id }) catch {};
    f.unlock();
}

const max_term_input = 64 << 10;

/// Handle {"t":"term-input","machineId","termId","data"} (fire-and-forget keystrokes).
pub fn termInput(f: *Fleet, v: Value) void {
    const mid = util.str(v, "machineId") orelse return;
    const tid = util.str(v, "termId") orelse return;
    const data = util.str(v, "data") orelse return;
    if (tid.len == 0 or tid.len > 128 or data.len == 0) return;
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const l = writableLink(f, a, mid) orelse return;
    var jw: Jw = undefined;
    jw.init(a);
    jw.obj() catch return;
    jw.kStr("id", tid) catch return;
    jw.kStr("data", utf8Prefix(data, max_term_input)) catch return;
    jw.end() catch return;
    f.fireCall(l, "term/input", jw.written());
}

/// Handle {"t":"term-resize","machineId","termId","cols","rows"}.
pub fn termResize(f: *Fleet, v: Value) void {
    const mid = util.str(v, "machineId") orelse return;
    const tid = util.str(v, "termId") orelse return;
    const cols = util.int(v, "cols") orelse return;
    const rows = util.int(v, "rows") orelse return;
    if (tid.len == 0 or tid.len > 128) return;
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const l = writableLink(f, a, mid) orelse return;
    var jw: Jw = undefined;
    jw.init(a);
    jw.obj() catch return;
    jw.kStr("id", tid) catch return;
    jw.kInt("cols", std.math.clamp(cols, 2, 500)) catch return;
    jw.kInt("rows", std.math.clamp(rows, 1, 300)) catch return;
    jw.end() catch return;
    f.fireCall(l, "term/resize", jw.written());
}

/// Longest prefix of s no longer than max bytes that does not split a UTF-8 sequence.
fn utf8Prefix(s: []const u8, max: usize) []const u8 {
    if (s.len <= max) return s;
    var n = max;
    while (n > 0 and (s[n] & 0xC0) == 0x80) n -= 1;
    return s[0..n];
}

test "utf8Prefix keeps whole code points" {
    try std.testing.expectEqualStrings("ab", utf8Prefix("ab", 4));
    try std.testing.expectEqualStrings("a", utf8Prefix("a\xc3\xa9", 2));
    try std.testing.expectEqualStrings("a\xc3\xa9", utf8Prefix("a\xc3\xa9b", 3));
}

fn sendEnd(client: *LiveClient, sub: []const u8, err: []const u8) void {
    var b: [512]u8 = undefined;
    const m = std.fmt.bufPrint(&b, "{{\"t\":\"end\",\"sub\":{f},\"error\":{f}}}", .{ std.json.fmt(sub, .{}), std.json.fmt(err, .{}) }) catch return;
    client.conn.write(m, .text) catch {};
}

pub fn unfollow(f: *Fleet, client: *LiveClient, sub: []const u8) void {
    f.lock();
    const kv = client.subs.fetchSwapRemove(sub);
    var link: ?*Link = null;
    if (kv) |x| link = f.linkGenLocked(x.value.machine_id, x.value.gen);
    f.unlock();
    if (kv) |x| {
        if (link) |l| f.closeStream(l, x.value.stream_id);
        f.gpa.free(x.key);
        f.gpa.free(x.value.machine_id);
        f.gpa.free(x.value.session_id);
    }
}

pub fn unfollowAll(f: *Fleet, client: *LiveClient) void {
    while (true) {
        f.lock();
        const k: ?[]const u8 = if (client.subs.count() > 0) client.subs.keys()[0] else null;
        const copy = if (k) |x| f.gpa.dupe(u8, x) catch null else null;
        f.unlock();
        const c = copy orelse return;
        defer f.gpa.free(c);
        unfollow(f, client, c);
    }
}

fn sendControl(f: *Fleet, client: *LiveClient, sub: []const u8, mid: []const u8, sid: []const u8) void {
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    f.lock();
    var q: []const u8 = "[]";
    var j: []const u8 = "[]";
    if (f.links.get(mid)) |l| if (l.sessions.get(sid)) |s| {
        q = a.dupe(u8, s.queue_raw orelse "[]") catch "[]";
        j = a.dupe(u8, s.jobs_raw orelse "[]") catch "[]";
    };
    f.unlock();
    const m = std.fmt.allocPrint(a, "{{\"t\":\"control\",\"sub\":{f},\"queue\":{s},\"jobs\":{s}}}", .{ std.json.fmt(sub, .{}), q, j }) catch return;
    client.conn.write(m, .text) catch {};
}

/// A session's queue/jobs changed: push to every follower of it.
pub fn pushControl(f: *Fleet, mid: []const u8, sid: []const u8) void {
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const Target = struct { client: *LiveClient, sub: []u8 };
    var targets: std.ArrayList(Target) = .empty;
    f.lock();
    for (f.clients.values()) |c| {
        if (!c.alive) continue;
        for (c.subs.keys(), c.subs.values()) |k, fo| {
            if (std.mem.eql(u8, fo.machine_id, mid) and std.mem.eql(u8, fo.session_id, sid))
                targets.append(a, .{ .client = c, .sub = a.dupe(u8, k) catch continue }) catch {};
        }
    }
    f.unlock();
    for (targets.items) |t| sendControl(f, t.client, t.sub, mid, sid);
}

// ---------------------------------------------------------------- interactions

pub const AnswerError = error{ NotFound, Offline, BadRequest, OutOfMemory };

/// Answer a pending approval/question on a machine. outcome_json is the outcome object.
pub fn answer(f: *Fleet, a: Allocator, mid: []const u8, event_id: []const u8, outcome_json: []const u8, actor: []const u8) AnswerError!void {
    f.lock();
    const link = f.linkLocked(mid) orelse {
        f.unlock();
        return error.Offline;
    };
    const it = link.interactions.get(event_id) orelse {
        f.unlock();
        return error.NotFound;
    };
    const sid = try a.dupe(u8, it.session_id);
    const cid = if (link.events_client_id) |x| try a.dupe(u8, x) else {
        f.unlock();
        return error.Offline;
    };
    f.unlock();
    const args = try std.fmt.allocPrint(a, "{{\"clientId\":{f},\"eventId\":{f},\"outcome\":{s}}}", .{ std.json.fmt(cid, .{}), std.json.fmt(event_id, .{}), outcome_json });
    const r = f.call(a, mid, "$events/result", args, 15_000) catch return error.Offline;
    if (!r.ok) return error.BadRequest;
    f.store.audit(actor, "interaction.answer", mid, sid, outcome_json, util.nowMs());
    f.lock();
    const l2 = f.linkLocked(mid);
    f.unlock();
    if (l2) |l| agents.removeInteraction(f, l, event_id, "fleet");
}

// ---------------------------------------------------------------- cursor runs

const max_frames = 4000;

const RunCtx = struct { f: *Fleet, run_id: []u8 };

fn findRun(f: *Fleet, run_id: []const u8) ?*CursorRun {
    return f.cursor_runs.get(run_id);
}

fn broadcastRun(f: *Fleet, r: *CursorRun) void {
    var jw: Jw = undefined;
    jw.init(f.gpa);
    defer jw.deinit();
    jw.obj() catch return;
    jw.kStr("t", "cursor-run") catch return;
    jw.key("run") catch return;
    Fleet.writeCursorRun(&jw, r) catch return;
    jw.end() catch return;
    f.broadcast(jw.written());
}

fn onRunFrame(ctx: *anyopaque, _: *Link, body: []const u8) void {
    const c: *RunCtx = @ptrCast(@alignCast(ctx));
    const f = c.f;
    var exit_code: ?i64 = null;
    var is_exit = false;
    var chat_id: ?[]u8 = null;
    if (std.mem.indexOf(u8, body[0..@min(body.len, 64)], "\"exit\"") != null or std.mem.indexOf(u8, body[0..@min(body.len, 64)], "\"system\"") != null) {
        if (util.parse(f.gpa, body)) |p| {
            defer p.deinit();
            const t = util.str(p.value, "type") orelse "";
            if (std.mem.eql(u8, t, "exit")) {
                is_exit = true;
                exit_code = util.int(p.value, "code");
            } else if (std.mem.eql(u8, t, "system")) {
                if (util.str(p.value, "session_id")) |s| chat_id = f.gpa.dupe(u8, s) catch null;
            }
        } else |_| {}
    }
    const copy = f.gpa.dupe(u8, body) catch return;
    var chat_changed = false;
    f.lock();
    const r = findRun(f, c.run_id) orelse {
        f.unlock();
        f.gpa.free(copy);
        if (chat_id) |x| f.gpa.free(x);
        return;
    };
    if (r.frames.items.len >= max_frames) {
        f.gpa.free(r.frames.orderedRemove(0));
    }
    r.frames.append(f.gpa, copy) catch f.gpa.free(copy);
    if (chat_id) |x| {
        if (r.chat_id == null) {
            r.chat_id = x;
            chat_changed = true;
        } else f.gpa.free(x);
    }
    if (is_exit) {
        r.exit_code = exit_code;
        if (!std.mem.eql(u8, r.status, "cancelled")) r.status = if (exit_code != null and exit_code.? == 0) "done" else "failed";
    }
    f.unlock();
    var hb: [256]u8 = undefined;
    const head = std.fmt.bufPrint(&hb, "{{\"t\":\"cursor-run-frame\",\"runId\":{f},\"frame\":", .{std.json.fmt(c.run_id, .{})}) catch return;
    var targets: [256]*ws.Conn = undefined;
    var n: usize = 0;
    f.lock();
    for (f.clients.values()) |cl| {
        if (!cl.alive or n == targets.len) continue;
        targets[n] = cl.conn;
        n += 1;
    }
    f.unlock();
    for (targets[0..n]) |cn| cn.writeParts(&.{ head, body, "}" }, .text) catch {};
    if (chat_changed or is_exit) {
        f.lock();
        const r2 = findRun(f, c.run_id);
        f.unlock();
        if (r2) |x| broadcastRun(f, x);
    }
}

fn onRunEnd(ctx: *anyopaque, _: *Link, err: ?[]const u8) void {
    const c: *RunCtx = @ptrCast(@alignCast(ctx));
    const f = c.f;
    f.lock();
    const r = findRun(f, c.run_id);
    if (r) |x| {
        x.ended_at = util.nowMs();
        if (std.mem.eql(u8, x.status, "running")) x.status = if (err != null) "failed" else "done";
        if (err) |e| {
            const frame = std.fmt.allocPrint(f.gpa, "{{\"type\":\"error\",\"message\":{f}}}", .{std.json.fmt(e, .{})}) catch null;
            if (frame) |fr| x.frames.append(f.gpa, fr) catch f.gpa.free(fr);
        }
    }
    f.unlock();
    if (r) |x| broadcastRun(f, x);
}

fn onRunRelease(ctx: *anyopaque) void {
    const c: *RunCtx = @ptrCast(@alignCast(ctx));
    c.f.gpa.free(c.run_id);
    c.f.gpa.destroy(c);
}

pub const StartRunArgs = struct {
    chat_id: ?[]const u8,
    cwd: []const u8,
    prompt: []const u8,
    model: ?[]const u8,
    mode: ?[]const u8,
    force: bool,
};

/// Start a cursor-agent run on a machine. Returns the run id (allocated with a).
pub fn startCursorRun(f: *Fleet, a: Allocator, mid: []const u8, args: StartRunArgs) ![]u8 {
    const run_id = try std.fmt.allocPrint(f.gpa, "cr_{s}", .{try util.randomHex(a, 8)});
    var jw: Jw = undefined;
    jw.init(a);
    defer jw.deinit();
    try jw.obj();
    try jw.kStr("runId", run_id);
    if (args.chat_id) |x| try jw.kStr("chatId", x);
    try jw.kStr("cwd", args.cwd);
    try jw.kStr("prompt", args.prompt);
    if (args.model) |x| try jw.kStr("model", x);
    if (args.mode) |x| try jw.kStr("mode", x);
    try jw.kBool("force", args.force);
    try jw.end();

    const r = try f.gpa.create(CursorRun);
    r.* = .{
        .run_id = run_id,
        .machine_id = try f.gpa.dupe(u8, mid),
        .chat_id = if (args.chat_id) |x| try f.gpa.dupe(u8, x) else null,
        .cwd = try f.gpa.dupe(u8, args.cwd),
        .prompt = try f.gpa.dupe(u8, args.prompt),
        .started_at = util.nowMs(),
    };
    const ctx = try f.gpa.create(RunCtx);
    ctx.* = .{ .f = f, .run_id = try f.gpa.dupe(u8, run_id) };
    f.lock();
    const link = f.linkLocked(mid);
    f.cursor_runs.put(f.gpa, r.run_id, r) catch {};
    pruneRunsLocked(f);
    f.unlock();
    const l = link orelse {
        markRunFailed(f, run_id, "machine offline");
        onRunRelease(ctx);
        return error.Offline;
    };
    const sid = f.openStream(l, "cursor/run", jw.written(), ctx, onRunFrame, onRunEnd, onRunRelease) catch {
        markRunFailed(f, run_id, "machine offline");
        onRunRelease(ctx);
        return error.Offline;
    };
    f.lock();
    r.stream_id = sid;
    f.unlock();
    broadcastRun(f, r);
    return a.dupe(u8, run_id);
}

fn markRunFailed(f: *Fleet, run_id: []const u8, msg: []const u8) void {
    _ = msg;
    f.lock();
    const r = findRun(f, run_id);
    if (r) |x| {
        x.status = "failed";
        x.ended_at = util.nowMs();
    }
    f.unlock();
    if (r) |x| broadcastRun(f, x);
}

/// Keep at most 50 finished runs.
fn pruneRunsLocked(f: *Fleet) void {
    var finished: usize = 0;
    for (f.cursor_runs.values()) |r| {
        if (!std.mem.eql(u8, r.status, "running")) finished += 1;
    }
    var i: usize = 0;
    while (finished > 50 and i < f.cursor_runs.count()) {
        const r = f.cursor_runs.values()[i];
        if (!std.mem.eql(u8, r.status, "running")) {
            f.cursor_runs.orderedRemoveAt(i);
            for (r.frames.items) |fr| f.gpa.free(fr);
            r.frames.deinit(f.gpa);
            f.gpa.free(r.run_id);
            f.gpa.free(r.machine_id);
            if (r.chat_id) |x| f.gpa.free(x);
            f.gpa.free(r.cwd);
            f.gpa.free(r.prompt);
            f.gpa.destroy(r);
            finished -= 1;
        } else i += 1;
    }
}

pub fn cancelCursorRun(f: *Fleet, a: Allocator, mid: []const u8, run_id: []const u8) !void {
    f.lock();
    const r = findRun(f, run_id) orelse {
        f.unlock();
        return error.NotFound;
    };
    if (!std.mem.eql(u8, r.machine_id, mid)) {
        f.unlock();
        return error.NotFound;
    }
    r.status = "cancelled";
    f.unlock();
    const args = try std.fmt.allocPrint(a, "{{\"runId\":{f}}}", .{std.json.fmt(run_id, .{})});
    _ = f.call(a, mid, "cursor/cancel", args, 10_000) catch {};
    broadcastRun(f, r);
}

/// Resend buffered frames of a run to one client.
pub fn replayRun(f: *Fleet, client: *LiveClient, run_id: []const u8) void {
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var frames: std.ArrayList([]u8) = .empty;
    f.lock();
    if (findRun(f, run_id)) |r| for (r.frames.items) |fr| frames.append(a, a.dupe(u8, fr) catch continue) catch {};
    f.unlock();
    var hb: [256]u8 = undefined;
    const head = std.fmt.bufPrint(&hb, "{{\"t\":\"cursor-run-frame\",\"runId\":{f},\"replay\":true,\"frame\":", .{std.json.fmt(run_id, .{})}) catch return;
    for (frames.items) |fr| client.conn.writeParts(&.{ head, fr, "}" }, .text) catch return;
}
