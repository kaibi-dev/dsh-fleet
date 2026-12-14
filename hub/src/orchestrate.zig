//! Orchestrator V2 (DSH-primary):
//!   1. Multi-harness mirror (Antigravity, Codex, Claude Code, Cursor, ACP) per machine
//!   2. Streaming harness runs with live UI replay, Inbox approval bridging, and Limited/auto-resume
//!   3. Cross-harness & cross-machine delegation (delegate_task) with automatic DSH parent wake-up
//!   4. Plan Pool auto-routing (<driver>:any) and Portable Handoffs (DSH <-> external harnesses)
//!   5. Schedules / automations ticker & MCP Events milestone log
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const server = @import("server.zig");
const fleet_mod = @import("fleet.zig");
const agents = @import("agents.zig");
const ws = @import("ws.zig");
const Fleet = fleet_mod.Fleet;
const Link = fleet_mod.Link;
const LiveClient = fleet_mod.LiveClient;
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;

fn f() *Fleet {
    return server.fleet;
}
fn eq(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}

var mu: Io.Mutex = .init;
/// machineId -> raw JSON of harness/instances reply
var instances_map: std.StringArrayHashMapUnmanaged([]u8) = .empty;
/// machineId -> raw JSON of harness/list reply
var threads_map: std.StringArrayHashMapUnmanaged([]u8) = .empty;
/// runId -> active/recent HarnessRun
var runs_map: std.StringArrayHashMapUnmanaged(*HarnessRun) = .empty;
var wake_poll: std.atomic.Value(bool) = .init(false);

pub const HarnessRun = struct {
    run_id: []u8,
    machine_id: []u8,
    instance_id: []u8,
    driver: []u8,
    thread_id: ?[]u8 = null,
    cwd: []u8,
    prompt: []u8,
    model: ?[]u8 = null,
    status: []const u8 = "running", // running | done | failed | cancelled | limited
    started_at: i64,
    ended_at: ?i64 = null,
    exit_code: ?i64 = null,
    last_text: ?[]u8 = null,
    limited_until: ?i64 = null,
    limited_reason: ?[]u8 = null,
    delegation_id: ?[]u8 = null,
    handoff_from: ?[]u8 = null,
    frames: std.ArrayList([]u8) = .empty,
};

pub fn pokePoll() void {
    wake_poll.store(true, .release);
}

pub fn forgetMachine(mid: []const u8) void {
    const g = util.gpa;
    mu.lockUncancelable(util.io);
    if (instances_map.fetchSwapRemove(mid)) |kv| {
        g.free(kv.key);
        g.free(kv.value);
    }
    if (threads_map.fetchSwapRemove(mid)) |kv| {
        g.free(kv.key);
        g.free(kv.value);
    }
    mu.unlock(util.io);
}

// ---------------------------------------------------------------- JSON snapshot helpers (called from fleet.writeState)

pub fn writeStateFields(a: Allocator, jw: *Jw) !void {
    mu.lockUncancelable(util.io);
    try jw.key("harnessInstances");
    try jw.obj();
    for (instances_map.keys(), instances_map.values()) |mid, raw| try jw.kRaw(mid, raw);
    try jw.end();
    try jw.key("harnessThreads");
    try jw.obj();
    for (threads_map.keys(), threads_map.values()) |mid, raw| try jw.kRaw(mid, raw);
    try jw.end();
    try jw.key("harnessRuns");
    try jw.arr();
    for (runs_map.values()) |r| try writeRun(jw, r);
    try jw.endArr();
    mu.unlock(util.io);

    try jw.key("harnessMeta");
    try f().store.harnessMetaJson(a, jw);
    try jw.key("delegations");
    try f().store.delegationsJson(a, jw, 80);
    try jw.key("schedules");
    try f().store.schedulesJson(a, jw);
}

fn writeRun(jw: *Jw, r: *HarnessRun) !void {
    try jw.obj();
    try jw.kStr("runId", r.run_id);
    try jw.kStr("machineId", r.machine_id);
    try jw.kStr("instanceId", r.instance_id);
    try jw.kStr("driver", r.driver);
    try jw.kOptStr("threadId", r.thread_id);
    try jw.kStr("cwd", r.cwd);
    try jw.kStr("prompt", r.prompt[0..@min(r.prompt.len, 1500)]);
    try jw.kOptStr("model", r.model);
    try jw.kStr("status", r.status);
    try jw.kInt("startedAt", r.started_at);
    try jw.kOptInt("endedAt", r.ended_at);
    try jw.kOptInt("exitCode", r.exit_code);
    try jw.kOptInt("limitedUntil", r.limited_until);
    try jw.kOptStr("limitedReason", r.limited_reason);
    try jw.kOptStr("delegationId", r.delegation_id);
    try jw.kOptStr("handoffFrom", r.handoff_from);
    try jw.kInt("frameCount", @intCast(r.frames.items.len));
    try jw.end();
}

fn broadcastRun(r: *HarnessRun) void {
    var jw: Jw = undefined;
    jw.init(util.gpa);
    defer jw.deinit();
    jw.obj() catch return;
    jw.kStr("t", "harness-run") catch return;
    jw.key("run") catch return;
    writeRun(&jw, r) catch return;
    jw.end() catch return;
    f().broadcast(jw.written());
}

fn broadcastDelegations() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var jw: Jw = undefined;
    jw.init(a);
    jw.obj() catch return;
    jw.kStr("t", "delegations") catch return;
    jw.key("items") catch return;
    f().store.delegationsJson(a, &jw, 80) catch return;
    jw.end() catch return;
    f().broadcast(jw.written());
}

fn broadcastSchedules() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var jw: Jw = undefined;
    jw.init(a);
    jw.obj() catch return;
    jw.kStr("t", "schedules") catch return;
    jw.key("items") catch return;
    f().store.schedulesJson(a, &jw) catch return;
    jw.end() catch return;
    f().broadcast(jw.written());
}

fn broadcastHarnessMeta() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var jw: Jw = undefined;
    jw.init(a);
    jw.obj() catch return;
    jw.kStr("t", "harness-meta") catch return;
    jw.key("items") catch return;
    f().store.harnessMetaJson(a, &jw) catch return;
    jw.end() catch return;
    f().broadcast(jw.written());
}

pub fn emitEvent(kind: []const u8, mid: ?[]const u8, sid: ?[]const u8, payload: ?[]const u8) void {
    f().store.appendEvent(kind, mid, sid, payload, util.nowMs());
}

// ---------------------------------------------------------------- background poller (instances, threads, auto-resume, schedules)

pub fn poller() void {
    util.sleepMs(4000);
    var tick: u64 = 0;
    while (true) {
        if (tick % 4 == 0 or wake_poll.swap(false, .acq_rel)) {
            scanMachines();
        }
        checkAutoResume();
        checkDueSchedules();
        tick += 1;
        var waited: i64 = 0;
        while (waited < 15_000) : (waited += 500) {
            util.sleepMs(500);
            if (wake_poll.load(.acquire)) break;
        }
    }
}

fn scanMachines() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var mids: std.ArrayList([]const u8) = .empty;
    f().lock();
    for (f().links.keys(), f().links.values()) |mid, l| {
        if (!l.alive) continue;
        const caps = l.caps orelse continue;
        if (std.mem.find(u8, caps, "\"harness/instances\"") != null) {
            mids.append(a, a.dupe(u8, mid) catch continue) catch {};
        }
    }
    f().unlock();
    for (mids.items) |mid| {
        refreshMachine(a, mid);
    }
}

pub fn refreshMachine(a: Allocator, mid: []const u8) void {
    const g = util.gpa;
    if (f().call(a, mid, "harness/instances", "{\"includeModels\":true}", 25_000)) |ir| {
        if (ir.ok) {
            var changed = false;
            mu.lockUncancelable(util.io);
            if (instances_map.getPtr(mid)) |slot| {
                if (!eq(slot.*, ir.body)) {
                    if (g.dupe(u8, ir.body)) |c| {
                        g.free(slot.*);
                        slot.* = c;
                        changed = true;
                    } else |_| {}
                }
            } else if (g.dupe(u8, mid)) |k| {
                if (g.dupe(u8, ir.body)) |v| {
                    instances_map.put(g, k, v) catch {
                        g.free(k);
                        g.free(v);
                    };
                    changed = true;
                } else |_| g.free(k);
            } else |_| {}
            mu.unlock(util.io);
            if (changed) {
                if (std.fmt.allocPrint(a, "{{\"t\":\"harness-instances\",\"machineId\":{f},\"doc\":{s}}}", .{ std.json.fmt(mid, .{}), ir.body })) |m| f().broadcast(m) else |_| {}
            }
        }
    } else |_| {}

    if (f().call(a, mid, "harness/list", "{\"limit\":40}", 25_000)) |lr| {
        if (lr.ok) {
            var changed = false;
            mu.lockUncancelable(util.io);
            if (threads_map.getPtr(mid)) |slot| {
                if (!eq(slot.*, lr.body)) {
                    if (g.dupe(u8, lr.body)) |c| {
                        g.free(slot.*);
                        slot.* = c;
                        changed = true;
                    } else |_| {}
                }
            } else if (g.dupe(u8, mid)) |k| {
                if (g.dupe(u8, lr.body)) |v| {
                    threads_map.put(g, k, v) catch {
                        g.free(k);
                        g.free(v);
                    };
                    changed = true;
                } else |_| g.free(k);
            } else |_| {}
            mu.unlock(util.io);
            if (changed) {
                if (std.fmt.allocPrint(a, "{{\"t\":\"harness-threads\",\"machineId\":{f},\"doc\":{s}}}", .{ std.json.fmt(mid, .{}), lr.body })) |m| f().broadcast(m) else |_| {}
            }
        }
    } else |_| {}
}

// ---------------------------------------------------------------- Plan Pool Auto-Routing

pub const ResolvedTarget = struct {
    instance_id: []const u8,
    driver: []const u8,
};

/// Resolve either an explicit instanceId or a pool selector "<driver>:any".
/// Skips disabled, uninstalled, or currently rate-limited instances.
pub fn resolvePoolInstance(a: Allocator, mid: []const u8, spec: []const u8) ?ResolvedTarget {
    mu.lockUncancelable(util.io);
    const raw = if (instances_map.get(mid)) |x| a.dupe(u8, x) catch null else null;
    mu.unlock(util.io);
    const json_str = raw orelse return null;
    return resolvePoolFromJson(a, json_str, spec, util.nowMs());
}

pub fn resolvePoolFromJson(a: Allocator, json_str: []const u8, spec: []const u8, now: i64) ?ResolvedTarget {
    const v = std.json.parseFromSliceLeaky(Value, a, json_str, .{}) catch return null;
    const items = util.arr(v, "items") orelse return null;
    const is_pool = std.mem.endsWith(u8, spec, ":any");
    const want_driver = if (is_pool) spec[0 .. spec.len - 4] else "";

    var fallback: ?ResolvedTarget = null;
    for (items) |it| {
        const id = util.str(it, "id") orelse continue;
        const drv = util.str(it, "driver") orelse continue;
        const enabled = util.boolean(it, "enabled") orelse true;
        const installed = util.boolean(it, "installed") orelse false;
        if (!is_pool) {
            if (eq(id, spec)) return .{ .instance_id = id, .driver = drv };
            continue;
        }
        if (!enabled or !installed or !eq(drv, want_driver)) continue;
        const q = util.field(it, "quota");
        const limited = util.boolean(q, "limited") orelse false;
        const reset_at = util.int(q, "resetAt") orelse 0;
        if (limited and (reset_at == 0 or reset_at > now)) {
            if (fallback == null) fallback = .{ .instance_id = id, .driver = drv };
            continue;
        }
        const logged_in = util.boolean(it, "loggedIn") orelse true;
        if (logged_in) return .{ .instance_id = id, .driver = drv };
        if (fallback == null) fallback = .{ .instance_id = id, .driver = drv };
    }
    return fallback;
}

// ---------------------------------------------------------------- Harness Streaming Runs

const RunCtx = struct { run_id: []u8 };
const max_frames = 4000;

pub const StartRunOpts = struct {
    machine_id: []const u8,
    instance_id: []const u8,
    driver: []const u8,
    thread_id: ?[]const u8 = null,
    cwd: []const u8,
    prompt: []const u8,
    model: ?[]const u8 = null,
    effort: ?[]const u8 = null,
    permission_mode: ?[]const u8 = null,
    use_acp: bool = false,
    delegation_id: ?[]const u8 = null,
    handoff_from: ?[]const u8 = null,
};

pub fn startHarnessRun(a: Allocator, opts: StartRunOpts, actor: []const u8) ![]const u8 {
    f().lock();
    const link = f().linkLocked(opts.machine_id);
    const ro = if (link) |l| l.read_only else true;
    f().unlock();
    const l = link orelse return error.Offline;
    if (ro) return error.ReadOnly;

    const g = util.gpa;
    const rid = try std.fmt.allocPrint(g, "hr_{s}", .{try util.randomHex(a, 6)});
    const r = try g.create(HarnessRun);
    const now = util.nowMs();
    r.* = .{
        .run_id = rid,
        .machine_id = try g.dupe(u8, opts.machine_id),
        .instance_id = try g.dupe(u8, opts.instance_id),
        .driver = try g.dupe(u8, opts.driver),
        .thread_id = if (opts.thread_id) |t| try g.dupe(u8, t) else null,
        .cwd = try g.dupe(u8, opts.cwd),
        .prompt = try g.dupe(u8, opts.prompt),
        .model = if (opts.model) |m| try g.dupe(u8, m) else null,
        .started_at = now,
        .delegation_id = if (opts.delegation_id) |d| try g.dupe(u8, d) else null,
        .handoff_from = if (opts.handoff_from) |h| try g.dupe(u8, h) else null,
    };

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("runId", rid);
    try jw.kStr("instanceId", opts.instance_id);
    if (opts.thread_id) |t| try jw.kStr("threadId", t);
    try jw.kStr("cwd", opts.cwd);
    try jw.kStr("prompt", opts.prompt);
    if (opts.model) |m| try jw.kStr("model", m);
    if (opts.effort) |e| try jw.kStr("effort", e);
    if (opts.permission_mode) |pm| try jw.kStr("permissionMode", pm);
    if (opts.use_acp) try jw.kBool("useAcp", true);
    try jw.end();

    mu.lockUncancelable(util.io);
    try runs_map.put(g, rid, r);
    mu.unlock(util.io);

    const ctx = try g.create(RunCtx);
    ctx.* = .{ .run_id = try g.dupe(u8, rid) };
    _ = f().openStream(l, "harness/run", jw.written(), ctx, onRunFrame, onRunEnd, onRunRelease) catch |e| {
        mu.lockUncancelable(util.io);
        _ = runs_map.swapRemove(rid);
        mu.unlock(util.io);
        g.free(ctx.run_id);
        g.destroy(ctx);
        return e;
    };

    const title_snip = opts.prompt[0..@min(opts.prompt.len, 90)];
    if (opts.thread_id) |t| {
        f().store.upsertHarnessMeta(opts.machine_id, opts.instance_id, t, opts.driver, opts.cwd, title_snip, opts.model, "running", null, null, opts.handoff_from, now);
    }
    f().store.audit(actor, "harness.run", opts.machine_id, opts.thread_id, opts.instance_id, now);
    broadcastRun(r);
    return try a.dupe(u8, rid);
}

fn onRunFrame(raw_ctx: *anyopaque, link: *Link, body: []const u8) void {
    const c: *RunCtx = @ptrCast(@alignCast(raw_ctx));
    const g = util.gpa;
    var arena: std.heap.ArenaAllocator = .init(g);
    defer arena.deinit();
    const a = arena.allocator();

    var tid: ?[]const u8 = null;
    var is_exit = false;
    var exit_code: ?i64 = null;
    var last_text: ?[]const u8 = null;
    var is_limit = false;
    var lim_reset: ?i64 = null;
    var lim_reason: ?[]const u8 = null;
    var inter_eid: ?[]const u8 = null;
    var inter_kind: []const u8 = "approval";
    var inter_req: ?[]const u8 = null;

    if (util.parse(a, body)) |p| {
        const t = util.str(p.value, "type") orelse "";
        if (eq(t, "system")) {
            tid = util.str(p.value, "sessionId") orelse util.str(p.value, "session_id");
        } else if (eq(t, "limit")) {
            is_limit = true;
            lim_reset = util.int(p.value, "resetAt");
            lim_reason = util.str(p.value, "reason");
        } else if (eq(t, "interaction")) {
            inter_eid = util.str(p.value, "eventId");
            inter_kind = util.str(p.value, "kind") orelse "approval";
            if (util.field(p.value, "request")) |rv| inter_req = util.stringify(a, rv) catch null;
        } else if (eq(t, "exit")) {
            is_exit = true;
            exit_code = util.int(p.value, "code");
            tid = util.str(p.value, "threadId");
            last_text = util.str(p.value, "lastText");
        }
    } else |_| {}

    const copy = g.dupe(u8, body) catch return;
    var changed = false;
    var mid_copy: ?[]const u8 = null;
    var inst_copy: ?[]const u8 = null;
    var drv_copy: ?[]const u8 = null;
    var tid_copy: ?[]const u8 = null;
    var cwd_copy: ?[]const u8 = null;
    var title_copy: ?[]const u8 = null;
    var mod_copy: ?[]const u8 = null;
    var handoff_copy: ?[]const u8 = null;
    var del_copy: ?[]const u8 = null;
    var status_copy: []const u8 = "running";
    var lim_until_copy: ?i64 = null;
    var lim_reason_copy: ?[]const u8 = null;

    mu.lockUncancelable(util.io);
    if (runs_map.get(c.run_id)) |r| {
        if (r.frames.items.len >= max_frames) g.free(r.frames.orderedRemove(0));
        r.frames.append(g, copy) catch g.free(copy);
        if (tid) |nt| if (r.thread_id == null) {
            r.thread_id = g.dupe(u8, nt) catch null;
            changed = true;
        };
        if (is_limit) {
            r.status = "limited";
            r.limited_until = lim_reset;
            if (r.limited_reason) |x| g.free(x);
            r.limited_reason = if (lim_reason) |x| g.dupe(u8, x) catch null else null;
            changed = true;
        }
        if (last_text) |lt| if (lt.len > 0) {
            if (r.last_text) |x| g.free(x);
            r.last_text = g.dupe(u8, lt) catch null;
        };
        if (is_exit) {
            r.exit_code = exit_code;
            r.ended_at = util.nowMs();
            if (!eq(r.status, "cancelled") and !eq(r.status, "limited")) {
                r.status = if (exit_code != null and exit_code.? == 0) "done" else "failed";
            }
            changed = true;
        }
        if (changed or inter_eid != null) {
            mid_copy = a.dupe(u8, r.machine_id) catch null;
            inst_copy = a.dupe(u8, r.instance_id) catch null;
            drv_copy = a.dupe(u8, r.driver) catch null;
            tid_copy = if (r.thread_id) |x| a.dupe(u8, x) catch null else null;
            cwd_copy = a.dupe(u8, r.cwd) catch null;
            title_copy = a.dupe(u8, r.prompt[0..@min(r.prompt.len, 90)]) catch null;
            mod_copy = if (r.model) |x| a.dupe(u8, x) catch null else null;
            handoff_copy = if (r.handoff_from) |x| a.dupe(u8, x) catch null else null;
            del_copy = if (r.delegation_id) |x| a.dupe(u8, x) catch null else null;
            status_copy = r.status;
            lim_until_copy = r.limited_until;
            lim_reason_copy = if (r.limited_reason) |x| a.dupe(u8, x) catch null else null;
        }
    } else {
        g.free(copy);
    }
    mu.unlock(util.io);

    // Bridge ACP/harness permission requests right into the unified Fleet Inbox.
    if (inter_eid) |eid| if (inter_req) |rq| {
        const sid_for_inbox = tid_copy orelse c.run_id;
        const now = util.nowMs();
        f().lock();
        const ek = g.dupe(u8, eid) catch null;
        const sk = g.dupe(u8, sid_for_inbox) catch null;
        const rqk = g.dupe(u8, rq) catch null;
        if (ek != null and sk != null and rqk != null) {
            const it: fleet_mod.Interaction = .{
                .event_id = ek.?,
                .session_id = sk.?,
                .kind = if (eq(inter_kind, "question")) "question" else "approval",
                .request = rqk.?,
                .received_at = now,
            };
            link.interactions.put(g, ek.?, it) catch {};
        } else {
            if (ek) |x| g.free(x);
            if (sk) |x| g.free(x);
            if (rqk) |x| g.free(x);
        }
        f().unlock();
        var ij: Jw = undefined;
        ij.init(a);
        ij.obj() catch {};
        ij.kStr("t", "interaction") catch {};
        ij.key("interaction") catch {};
        Fleet.writeInteraction(&ij, link.machine_id, .{
            .event_id = @constCast(eid),
            .session_id = @constCast(sid_for_inbox),
            .kind = if (eq(inter_kind, "question")) "question" else "approval",
            .request = @constCast(rq),
            .received_at = now,
        }) catch {};
        ij.end() catch {};
        f().broadcast(ij.written());
        emitEvent("interaction.opened", link.machine_id, sid_for_inbox, eid);
    };

    // Push frame to live UI sockets.
    var hb: [256]u8 = undefined;
    const head = std.fmt.bufPrint(&hb, "{{\"t\":\"harness-run-frame\",\"runId\":{f},\"frame\":", .{std.json.fmt(c.run_id, .{})}) catch return;
    var targets: [256]*ws.Conn = undefined;
    var n: usize = 0;
    f().lock();
    for (f().clients.values()) |cl| {
        if (!cl.alive or n == targets.len) continue;
        targets[n] = cl.conn;
        n += 1;
    }
    f().unlock();
    for (targets[0..n]) |cn| cn.writeParts(&.{ head, body, "}" }, .text) catch {};

    if (changed) {
        mu.lockUncancelable(util.io);
        const r2 = runs_map.get(c.run_id);
        mu.unlock(util.io);
        if (r2) |x| broadcastRun(x);
        if (mid_copy != null and inst_copy != null and drv_copy != null) {
            const eff_tid = tid_copy orelse c.run_id;
            f().store.upsertHarnessMeta(mid_copy.?, inst_copy.?, eff_tid, drv_copy.?, cwd_copy, title_copy, mod_copy, status_copy, lim_until_copy, lim_reason_copy, handoff_copy, util.nowMs());
            broadcastHarnessMeta();
            if (del_copy) |did| {
                if (tid_copy) |t2| f().store.setDelegationChild(did, t2, util.nowMs());
                if (is_exit) {
                    completeDelegationAndWake(did, status_copy, last_text, lim_reason_copy);
                }
            }
            if (is_exit) {
                emitEvent(if (eq(status_copy, "limited")) "harness.limited" else "harness.finished", mid_copy, eff_tid, status_copy);
                pokePoll();
            }
        }
    }
}

fn onRunEnd(raw_ctx: *anyopaque, _: *Link, err: ?[]const u8) void {
    const c: *RunCtx = @ptrCast(@alignCast(raw_ctx));
    const g = util.gpa;
    var arena: std.heap.ArenaAllocator = .init(g);
    defer arena.deinit();
    const a = arena.allocator();
    var del_id: ?[]u8 = null;
    var fin_status: []const u8 = "done";
    var err_frame: ?[]const u8 = null;
    mu.lockUncancelable(util.io);
    const r = runs_map.get(c.run_id);
    if (r) |x| {
        if (x.ended_at == null) x.ended_at = util.nowMs();
        if (eq(x.status, "running")) x.status = if (err != null) "failed" else "done";
        fin_status = x.status;
        if (err) |emsg| {
            if (std.fmt.allocPrint(a, "{{\"type\":\"error\",\"message\":{f}}}", .{std.json.fmt(emsg, .{})})) |ef| {
                err_frame = ef;
                if (g.dupe(u8, ef)) |ef_copy| {
                    if (x.frames.items.len >= max_frames) g.free(x.frames.orderedRemove(0));
                    x.frames.append(g, ef_copy) catch g.free(ef_copy);
                } else |_| {}
            } else |_| {}
        }
        if (x.delegation_id) |d| del_id = g.dupe(u8, d) catch null;
    }
    mu.unlock(util.io);
    if (err_frame) |ef| {
        var hb: [256]u8 = undefined;
        if (std.fmt.bufPrint(&hb, "{{\"t\":\"harness-run-frame\",\"runId\":{f},\"frame\":", .{std.json.fmt(c.run_id, .{})})) |head| {
            var targets: [256]*ws.Conn = undefined;
            var n: usize = 0;
            f().lock();
            for (f().clients.values()) |cl| {
                if (!cl.alive or n == targets.len) continue;
                targets[n] = cl.conn;
                n += 1;
            }
            f().unlock();
            for (targets[0..n]) |cn| cn.writeParts(&.{ head, ef, "}" }, .text) catch {};
        } else |_| {}
    }
    if (r) |x| broadcastRun(x);
    if (del_id) |d| {
        defer g.free(d);
        completeDelegationAndWake(d, fin_status, null, err);
    }
    pokePoll();
}

fn onRunRelease(raw_ctx: *anyopaque) void {
    const c: *RunCtx = @ptrCast(@alignCast(raw_ctx));
    util.gpa.free(c.run_id);
    util.gpa.destroy(c);
}

pub fn replayRun(client: *LiveClient, run_id: []const u8) void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var frames: std.ArrayList([]const u8) = .empty;
    mu.lockUncancelable(util.io);
    if (runs_map.get(run_id)) |r| {
        for (r.frames.items) |fr| frames.append(a, a.dupe(u8, fr) catch continue) catch {};
    }
    mu.unlock(util.io);
    var hb: [256]u8 = undefined;
    const head = std.fmt.bufPrint(&hb, "{{\"t\":\"harness-run-frame\",\"runId\":{f},\"frame\":", .{std.json.fmt(run_id, .{})}) catch return;
    for (frames.items) |fr| client.conn.writeParts(&.{ head, fr, "}" }, .text) catch return;
}

// ---------------------------------------------------------------- DSH-Primary Delegations (delegate_task)

pub const DelegateOpts = struct {
    parent_machine: []const u8,
    parent_session: []const u8,
    target_machine: []const u8,
    driver: []const u8 = "dsh", // dsh | antigravity | codex | claude | cursor | acp
    instance_id: ?[]const u8 = null,
    cwd: []const u8,
    prompt: []const u8,
    model: ?[]const u8 = null,
    permission: ?[]const u8 = null,
    worktree_branch: ?[]const u8 = null,
    worktree_base: ?[]const u8 = null,
    wake_parent: bool = true,
};

pub const DelegateOutcome = struct {
    id: []const u8,
    child_session: []const u8,
    driver: []const u8,
    instance_id: ?[]const u8,
    cwd: []const u8,
};

pub fn delegateTask(a: Allocator, opts: DelegateOpts, actor: []const u8) !DelegateOutcome {
    var eff_cwd = opts.cwd;
    // Optional fresh worktree creation on the target machine before starting child.
    if (opts.worktree_branch) |br| if (br.len > 0) {
        var wj: Jw = undefined;
        wj.init(a);
        try wj.obj();
        try wj.kStr("path", opts.cwd);
        try wj.kStr("branch", br);
        if (opts.worktree_base) |b| try wj.kStr("base", b);
        try wj.end();
        const wr = try f().call(a, opts.target_machine, "git/worktree", wj.written(), 120_000);
        if (!wr.ok) return error.WorktreeFailed;
        const wv = std.json.parseFromSliceLeaky(Value, a, wr.body, .{}) catch return error.WorktreeFailed;
        eff_cwd = util.str(wv, "path") orelse return error.WorktreeFailed;
    };

    const now = util.nowMs();
    const id = try std.fmt.allocPrint(a, "del_{s}", .{try util.randomHex(a, 6)});

    if (eq(opts.driver, "dsh")) {
        // Launch a real DSH session on target_machine.
        var cj: Jw = undefined;
        cj.init(a);
        try cj.obj();
        try cj.key("request");
        try cj.obj();
        try cj.kStr("cwd", eff_cwd);
        try cj.end();
        try cj.end();
        const cr = try f().call(a, opts.target_machine, "session/create", cj.written(), 30_000);
        if (!cr.ok) return error.CreateFailed;
        const cv = std.json.parseFromSliceLeaky(Value, a, cr.body, .{}) catch return error.CreateFailed;
        const sid = util.str(cv, "sessionId") orelse return error.CreateFailed;
        if (opts.permission) |pm| {
            const pa = try std.fmt.allocPrint(a, "{{\"request\":{{\"sessionId\":{f},\"value\":{f}}}}}", .{ std.json.fmt(sid, .{}), std.json.fmt(pm, .{}) });
            _ = f().call(a, opts.target_machine, "agentPresets/select", pa, 15_000) catch {};
        }
        try f().store.insertDelegation(id, opts.parent_machine, opts.parent_session, opts.target_machine, "dsh", "dsh", sid, eff_cwd, opts.prompt, opts.wake_parent, now);
        // Send initial prompt.
        var pj: Jw = undefined;
        pj.init(a);
        try pj.obj();
        try pj.key("request");
        try pj.obj();
        try pj.kStr("sessionId", sid);
        try pj.key("content");
        try pj.arr();
        try pj.obj();
        try pj.kStr("type", "text");
        try pj.kStr("text", opts.prompt);
        try pj.end();
        try pj.endArr();
        try pj.end();
        try pj.end();
        _ = f().call(a, opts.target_machine, "session/prompt", pj.written(), 30_000) catch {};
        f().store.audit(actor, "delegation.start", opts.target_machine, sid, id, now);
        emitEvent("delegation.started", opts.target_machine, sid, id);
        broadcastDelegations();
        return .{ .id = id, .child_session = sid, .driver = "dsh", .instance_id = "dsh", .cwd = eff_cwd };
    }

    // External harness (supports explicit instanceId or pool "<driver>:any")
    const spec = opts.instance_id orelse try std.fmt.allocPrint(a, "{s}:any", .{opts.driver});
    const resolved = resolvePoolInstance(a, opts.target_machine, spec) orelse return error.NoProviderInstance;

    try f().store.insertDelegation(id, opts.parent_machine, opts.parent_session, opts.target_machine, resolved.driver, resolved.instance_id, null, eff_cwd, opts.prompt, opts.wake_parent, now);
    const rid = startHarnessRun(a, .{
        .machine_id = opts.target_machine,
        .instance_id = resolved.instance_id,
        .driver = resolved.driver,
        .cwd = eff_cwd,
        .prompt = opts.prompt,
        .model = opts.model,
        .permission_mode = opts.permission,
        .delegation_id = id,
    }, actor) catch |e| {
        f().store.finishDelegation(id, "failed", null, @errorName(e), util.nowMs());
        broadcastDelegations();
        return e;
    };
    f().store.setDelegationChild(id, rid, now);
    emitEvent("delegation.started", opts.target_machine, rid, id);
    broadcastDelegations();
    return .{ .id = id, .child_session = rid, .driver = resolved.driver, .instance_id = resolved.instance_id, .cwd = eff_cwd };
}

/// Called from agents.zig when any DSH session transitions running -> idle.
pub fn onDshSessionFinished(mid: []const u8, sid: []const u8) void {
    emitEvent("session.finished", mid, sid, null);
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const rows = f().store.listDelegations(a, 100) catch return;
    for (rows) |r| {
        if (!eq(r.status, "running") or !eq(r.child_driver, "dsh")) continue;
        if (!eq(r.child_machine, mid)) continue;
        const cs = r.child_session orelse continue;
        if (!eq(cs, sid)) continue;
        const did = util.gpa.dupe(u8, r.id) catch continue;
        const t = std.Thread.spawn(.{}, finishDshDelegationThread, .{did}) catch {
            util.gpa.free(did);
            continue;
        };
        t.detach();
    }
}

fn finishDshDelegationThread(did: []u8) void {
    defer util.gpa.free(did);
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const rows = f().store.listDelegations(a, 100) catch return;
    for (rows) |r| {
        if (!eq(r.id, did)) continue;
        const cs = r.child_session orelse "";
        var summary: []const u8 = "(completed)";
        if (cs.len > 0) {
            if (readLastAssistantFromDsh(a, r.child_machine, cs)) |txt| summary = txt;
        }
        completeDelegationAndWake(did, "done", summary, null);
        return;
    }
}

fn completeDelegationAndWake(did: []const u8, status: []const u8, result: ?[]const u8, err: ?[]const u8) void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const rows = f().store.listDelegations(a, 100) catch return;
    var hit: ?@import("store.zig").Store.DelegationRow = null;
    for (rows) |r| if (eq(r.id, did)) {
        hit = r;
        break;
    };
    const row = hit orelse return;
    if (!eq(row.status, "running")) return;
    f().store.finishDelegation(did, status, result, err, util.nowMs());
    emitEvent("delegation.finished", row.child_machine, row.child_session, status);
    broadcastDelegations();

    if (!row.wake_parent or row.parent_machine.len == 0 or row.parent_session.len == 0) return;
    // Wake parent DSH session on a detached thread so link reader never blocks.
    const WakeArgs = struct { pm: []u8, ps: []u8, msg: []u8 };
    const body = result orelse err orelse "(no text output)";
    const clipped = body[0..@min(body.len, 6000)];
    const notice = std.fmt.allocPrint(util.gpa,
        "<delegation_result id=\"{s}\" driver=\"{s}\" instance=\"{s}\" machine=\"{s}\" status=\"{s}\">\n{s}\n</delegation_result>",
        .{ did, row.child_driver, row.child_instance orelse "", row.child_machine, status, clipped },
    ) catch return;
    const wa = util.gpa.create(WakeArgs) catch {
        util.gpa.free(notice);
        return;
    };
    wa.* = .{
        .pm = util.gpa.dupe(u8, row.parent_machine) catch {
            util.gpa.free(notice);
            util.gpa.destroy(wa);
            return;
        },
        .ps = util.gpa.dupe(u8, row.parent_session) catch {
            util.gpa.free(wa.pm);
            util.gpa.free(notice);
            util.gpa.destroy(wa);
            return;
        },
        .msg = notice,
    };
    const t = std.Thread.spawn(.{}, struct {
        fn run(w: *WakeArgs) void {
            defer {
                util.gpa.free(w.pm);
                util.gpa.free(w.ps);
                util.gpa.free(w.msg);
                util.gpa.destroy(w);
            }
            var ar: std.heap.ArenaAllocator = .init(util.gpa);
            defer ar.deinit();
            const aa = ar.allocator();
            var jw: Jw = undefined;
            jw.init(aa);
            jw.obj() catch return;
            jw.key("request") catch return;
            jw.obj() catch return;
            jw.kStr("sessionId", w.ps) catch return;
            jw.key("content") catch return;
            jw.arr() catch return;
            jw.obj() catch return;
            jw.kStr("type", "text") catch return;
            jw.kStr("text", w.msg) catch return;
            jw.end() catch return;
            jw.endArr() catch return;
            jw.end() catch return;
            jw.end() catch return;
            _ = f().call(aa, w.pm, "session/prompt", jw.written(), 30_000) catch {};
        }
    }.run, .{wa}) catch {
        util.gpa.free(wa.pm);
        util.gpa.free(wa.ps);
        util.gpa.free(wa.msg);
        util.gpa.destroy(wa);
        return;
    };
    t.detach();
}

fn readLastAssistantFromDsh(a: Allocator, mid: []const u8, sid: []const u8) ?[]const u8 {
    const args = std.fmt.allocPrint(a, "{{\"request\":{{\"address\":{{\"kind\":\"session\",\"sessionId\":{f}}},\"maxMessages\":8}}}}", .{std.json.fmt(sid, .{})}) catch return null;
    const r = f().call(a, mid, "session/page", args, 20_000) catch return null;
    if (!r.ok) return null;
    const v = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch return null;
    const recs = util.arr(v, "records") orelse return null;
    var i: usize = recs.len;
    while (i > 0) {
        i -= 1;
        const rec = recs[i];
        const t = util.str(rec, "type") orelse continue;
        if (!eq(t, "assistant/message") and !eq(t, "message/assistant") and !eq(t, "step/end")) continue;
        const content = util.field(util.field(rec, "payload"), "content") orelse util.field(util.field(util.field(rec, "payload"), "message"), "content") orelse continue;
        if (extractPlainText(a, content)) |txt| if (txt.len > 0) return txt;
    }
    return null;
}

fn extractPlainText(a: Allocator, v: Value) ?[]const u8 {
    return switch (v) {
        .string => |s| s,
        .array => |arr| blk: {
            var out: std.ArrayList(u8) = .empty;
            for (arr.items) |b| {
                if (!eq(util.str(b, "type") orelse "", "text")) continue;
                const t = util.str(b, "text") orelse continue;
                if (out.items.len > 0) out.append(a, '\n') catch {};
                out.appendSlice(a, t) catch {};
            }
            break :blk if (out.items.len > 0) out.items else null;
        },
        else => null,
    };
}

// ---------------------------------------------------------------- Auto-resume at quota reset & Schedules ticker

fn checkAutoResume() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const now = util.nowMs();
    const rows = f().store.listHarnessMeta(a) catch return;
    for (rows) |r| {
        if (!r.auto_resume or !eq(r.status, "limited")) continue;
        const until = r.limited_until orelse continue;
        if (until > now) continue;
        f().store.setHarnessAutoResume(r.machine_id, r.instance_id, r.thread_id, false);
        const cwd = r.cwd orelse continue;
        _ = startHarnessRun(a, .{
            .machine_id = r.machine_id,
            .instance_id = r.instance_id,
            .driver = r.driver,
            .thread_id = r.thread_id,
            .cwd = cwd,
            .prompt = "Quota window has reset — please continue where you left off.",
            .model = r.model,
        }, "auto-resume") catch {};
    }
}

pub fn nextRunFor(kind: []const u8, spec: []const u8, now: i64) ?i64 {
    if (eq(kind, "once")) {
        const ts = std.fmt.parseInt(i64, std.mem.trim(u8, spec, " "), 10) catch return null;
        return if (ts > now) ts else null;
    }
    if (eq(kind, "interval")) {
        const mins = std.fmt.parseInt(i64, std.mem.trim(u8, spec, " "), 10) catch return null;
        if (mins < 1 or mins > 43200) return null;
        return now + mins * 60_000;
    }
    return null;
}

fn checkDueSchedules() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const now = util.nowMs();
    const rows = f().store.listSchedules(a) catch return;
    for (rows) |r| {
        if (!r.enabled) continue;
        const next = r.next_run_at orelse continue;
        if (next > now) continue;
        runScheduleRow(a, r, "schedule", now);
    }
}

fn runScheduleRow(a: Allocator, r: @import("store.zig").Store.ScheduleRow, actor: []const u8, now: i64) void {
    const is_once = eq(r.kind, "once");
    const next_at = if (is_once) null else nextRunFor(r.kind, r.spec, now);
    const branch = if (r.worktree_base) |wb| if (wb.len > 0) std.fmt.allocPrint(a, "sched-{s}-{d}", .{ r.id, @divFloor(now, 1000) }) catch null else null else null;
    const outcome = delegateTask(a, .{
        .parent_machine = "",
        .parent_session = "",
        .target_machine = r.target_machine,
        .driver = r.target_driver,
        .instance_id = r.target_instance,
        .cwd = r.cwd,
        .prompt = r.prompt,
        .model = r.model,
        .worktree_branch = branch,
        .worktree_base = r.worktree_base,
        .wake_parent = false,
    }, actor);
    if (outcome) |o| {
        f().store.markScheduleRun(r.id, now, next_at, "started", o.child_session, is_once);
        emitEvent("schedule.fired", r.target_machine, o.child_session, r.name);
    } else |e| {
        f().store.markScheduleRun(r.id, now, next_at, @errorName(e), null, false);
    }
    broadcastSchedules();
}

// ---------------------------------------------------------------- REST API handlers

fn reqBody(req: *Request) ?Value {
    if (req.body.len == 0) return null;
    return std.json.parseFromSliceLeaky(Value, req.a, req.body, .{ .max_value_len = std.math.maxInt(u32) }) catch null;
}

pub fn machineHarnessApi(req: *Request, mid: []const u8, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    const m = req.method;
    if (s.len == 0) return server.respondError(req, .not_found, "not-found", "unknown harness endpoint");

    if (eq(s[0], "refresh") and m == .POST) {
        refreshMachine(a, mid);
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    if (eq(s[0], "run") and m == .POST) {
        const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const spec = util.str(v, "instanceId") orelse return server.respondError(req, .bad_request, "bad-request", "instanceId required");
        const cwd = util.str(v, "cwd") orelse return server.respondError(req, .bad_request, "bad-request", "cwd required");
        const prompt = util.str(v, "prompt") orelse return server.respondError(req, .bad_request, "bad-request", "prompt required");
        const resolved = resolvePoolInstance(a, mid, spec) orelse ResolvedTarget{ .instance_id = spec, .driver = util.str(v, "driver") orelse "antigravity" };
        const rid = startHarnessRun(a, .{
            .machine_id = mid,
            .instance_id = resolved.instance_id,
            .driver = resolved.driver,
            .thread_id = util.str(v, "threadId"),
            .cwd = cwd,
            .prompt = prompt,
            .model = util.str(v, "model"),
            .effort = util.str(v, "effort"),
            .permission_mode = util.str(v, "permissionMode"),
            .use_acp = util.boolean(v, "useAcp") orelse false,
        }, actor) catch |e| return switch (e) {
            error.Offline => server.respondError(req, .bad_gateway, "fleet/offline", "machine is offline"),
            error.ReadOnly => server.respondError(req, .forbidden, "fleet/read-only", "machine is read-only"),
            else => server.respondError(req, .internal_server_error, "harness/run-failed", @errorName(e)),
        };
        return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"runId\":{f},\"instanceId\":{f},\"driver\":{f}}}", .{ std.json.fmt(rid, .{}), std.json.fmt(resolved.instance_id, .{}), std.json.fmt(resolved.driver, .{}) }));
    }
    if (eq(s[0], "cancel") and m == .POST) {
        const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const rid = util.str(v, "runId") orelse return server.respondError(req, .bad_request, "bad-request", "runId required");
        mu.lockUncancelable(util.io);
        if (runs_map.get(rid)) |r| r.status = "cancelled";
        mu.unlock(util.io);
        const args = try std.fmt.allocPrint(a, "{{\"runId\":{f}}}", .{std.json.fmt(rid, .{})});
        const res = try @import("api.zig").rpcEnvelope(a, mid, "harness/cancel", args, 15_000);
        return server.respondJson(req, res.http, res.json);
    }
    if (eq(s[0], "answer") and m == .POST) {
        const res = try @import("api.zig").rpcEnvelope(a, mid, "harness/answer", if (req.body.len > 0) req.body else "{}", 15_000);
        if (reqBody(req)) |v| if (util.str(v, "eventId")) |eid| {
            f().lock();
            const l = f().linkLocked(mid);
            f().unlock();
            if (l) |lk| agents.removeInteraction(f(), lk, eid, "fleet");
        };
        return server.respondJson(req, res.http, res.json);
    }
    if (eq(s[0], "install") and m == .POST) {
        const res = try @import("api.zig").rpcEnvelope(a, mid, "harness/install", if (req.body.len > 0) req.body else "{\"driver\":\"antigravity\"}", 300_000);
        const drv = if (reqBody(req)) |v| (util.str(v, "driver") orelse "antigravity") else "antigravity";
        f().store.audit(actor, "harness.install", mid, null, drv, util.nowMs());
        refreshMachine(a, mid);
        return server.respondJson(req, res.http, res.json);
    }
    if (eq(s[0], "instances") and s.len == 1 and m == .POST) {
        const res = try @import("api.zig").rpcEnvelope(a, mid, "harness/saveInstance", if (req.body.len > 0) req.body else "{}", 20_000);
        f().store.audit(actor, "harness.instance.save", mid, null, null, util.nowMs());
        refreshMachine(a, mid);
        return server.respondJson(req, res.http, res.json);
    }
    if (eq(s[0], "instances") and s.len == 2 and m == .DELETE) {
        const args = try std.fmt.allocPrint(a, "{{\"id\":{f}}}", .{std.json.fmt(s[1], .{})});
        const res = try @import("api.zig").rpcEnvelope(a, mid, "harness/deleteInstance", args, 20_000);
        f().store.audit(actor, "harness.instance.delete", mid, null, s[1], util.nowMs());
        refreshMachine(a, mid);
        return server.respondJson(req, res.http, res.json);
    }
    if (eq(s[0], "auth") and m == .POST) {
        const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const action = util.str(v, "action") orelse "start";
        const method = if (eq(action, "submit")) "harness/authSubmit" else if (eq(action, "cancel")) "harness/authCancel" else if (eq(action, "status")) "harness/authStatus" else "harness/authStart";
        const res = try @import("api.zig").rpcEnvelope(a, mid, method, req.body, 45_000);
        if (eq(action, "submit") or eq(action, "status") or (util.boolean(v, "syncFromWindows") orelse false)) refreshMachine(a, mid);
        return server.respondJson(req, res.http, res.json);
    }
    return server.respondError(req, .not_found, "not-found", "unknown harness endpoint");
}

pub fn harnessApi(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const m = req.method;
    if (s.len == 1 and eq(s[0], "handoff") and m == .POST) return handoffApi(req, actor);
    if (s.len == 1 and eq(s[0], "auto-resume") and m == .POST) {
        const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const mid = util.str(v, "machineId") orelse return server.respondError(req, .bad_request, "bad-request", "machineId required");
        const inst = util.str(v, "instanceId") orelse return server.respondError(req, .bad_request, "bad-request", "instanceId required");
        const tid = util.str(v, "threadId") orelse return server.respondError(req, .bad_request, "bad-request", "threadId required");
        const en = util.boolean(v, "enabled") orelse true;
        f().store.setHarnessAutoResume(mid, inst, tid, en);
        broadcastHarnessMeta();
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    return server.respondError(req, .not_found, "not-found", "unknown harness endpoint");
}

/// Portable Handoff: transfer budgeted context from ANY DSH or harness thread to ANY DSH or harness target.
fn handoffApi(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const to_mid = util.str(v, "targetMachine") orelse return server.respondError(req, .bad_request, "bad-request", "targetMachine required");
    const to_driver = util.str(v, "targetDriver") orelse "dsh";
    const to_inst = util.str(v, "targetInstance");
    const cwd = util.str(v, "cwd") orelse return server.respondError(req, .bad_request, "bad-request", "cwd required");
    const source_label = util.str(v, "sourceLabel") orelse "previous thread";
    const context = util.str(v, "context") orelse "";
    const note = util.str(v, "note") orelse "Continue this task from the handoff context above.";
    const prompt = if (context.len > 0)
        try std.fmt.allocPrint(a, "<handoff_context source=\"{s}\">\n{s}\n</handoff_context>\n\n{s}", .{ source_label, context[0..@min(context.len, 24_000)], note })
    else
        note;

    const outcome = delegateTask(a, .{
        .parent_machine = "",
        .parent_session = "",
        .target_machine = to_mid,
        .driver = to_driver,
        .instance_id = to_inst,
        .cwd = cwd,
        .prompt = prompt,
        .model = util.str(v, "model"),
        .permission = util.str(v, "permission"),
        .wake_parent = false,
    }, actor) catch |e| return server.respondError(req, .bad_gateway, "harness/handoff-failed", @errorName(e));

    emitEvent("harness.handoff", to_mid, outcome.child_session, to_driver);
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kBool("ok", true);
    try jw.kStr("machineId", to_mid);
    try jw.kStr("driver", outcome.driver);
    try jw.kOptStr("instanceId", outcome.instance_id);
    try jw.kStr("sessionId", outcome.child_session);
    try jw.kStr("cwd", outcome.cwd);
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

pub fn delegationsApi(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    const m = req.method;
    if (s.len == 0 and m == .GET) {
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.key("items");
        try f().store.delegationsJson(a, &jw, 100);
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }
    if (s.len == 0 and m == .POST) {
        const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const tm = util.str(v, "targetMachine") orelse util.str(v, "machineId") orelse return server.respondError(req, .bad_request, "bad-request", "targetMachine required");
        const cwd = util.str(v, "cwd") orelse return server.respondError(req, .bad_request, "bad-request", "cwd required");
        const prompt = util.str(v, "prompt") orelse return server.respondError(req, .bad_request, "bad-request", "prompt required");
        const out = delegateTask(a, .{
            .parent_machine = util.str(v, "parentMachine") orelse "",
            .parent_session = util.str(v, "parentSession") orelse "",
            .target_machine = tm,
            .driver = util.str(v, "driver") orelse "dsh",
            .instance_id = util.str(v, "instanceId"),
            .cwd = cwd,
            .prompt = prompt,
            .model = util.str(v, "model"),
            .permission = util.str(v, "permission"),
            .worktree_branch = util.str(v, "worktreeBranch"),
            .worktree_base = util.str(v, "worktreeBase"),
            .wake_parent = util.boolean(v, "wakeParent") orelse true,
        }, actor) catch |e| return server.respondError(req, .bad_gateway, "delegation/failed", @errorName(e));
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.kBool("ok", true);
        try jw.kStr("id", out.id);
        try jw.kStr("childSession", out.child_session);
        try jw.kStr("driver", out.driver);
        try jw.kOptStr("instanceId", out.instance_id);
        try jw.kStr("cwd", out.cwd);
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }
    if (s.len == 2 and eq(s[1], "cancel") and m == .POST) {
        const id = s[0];
        const rows = try f().store.listDelegations(a, 100);
        for (rows) |r| {
            if (!eq(r.id, id)) continue;
            if (r.child_session) |cs| {
                if (eq(r.child_driver, "dsh")) {
                    const args = try std.fmt.allocPrint(a, "{{\"request\":{{\"sessionId\":{f}}}}}", .{std.json.fmt(cs, .{})});
                    _ = f().call(a, r.child_machine, "session/cancel", args, 15_000) catch {};
                } else {
                    const args = try std.fmt.allocPrint(a, "{{\"runId\":{f}}}", .{std.json.fmt(cs, .{})});
                    _ = f().call(a, r.child_machine, "harness/cancel", args, 15_000) catch {};
                }
            }
            f().store.finishDelegation(id, "cancelled", null, "cancelled by user", util.nowMs());
            broadcastDelegations();
            return server.respondJson(req, .ok, "{\"ok\":true}");
        }
        return server.respondError(req, .not_found, "not-found", "unknown delegation");
    }
    return server.respondError(req, .not_found, "not-found", "unknown delegations endpoint");
}

pub fn schedulesApi(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    const m = req.method;
    if (s.len == 0 and m == .GET) {
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.key("items");
        try f().store.schedulesJson(a, &jw);
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }
    if (s.len == 0 and m == .POST) {
        const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const name = std.mem.trim(u8, util.str(v, "name") orelse "", " ");
        const kind = util.str(v, "kind") orelse "interval";
        const spec = util.str(v, "spec") orelse "60";
        const tm = util.str(v, "targetMachine") orelse return server.respondError(req, .bad_request, "bad-request", "targetMachine required");
        const cwd = util.str(v, "cwd") orelse return server.respondError(req, .bad_request, "bad-request", "cwd required");
        const prompt = util.str(v, "prompt") orelse return server.respondError(req, .bad_request, "bad-request", "prompt required");
        if (name.len == 0) return server.respondError(req, .bad_request, "bad-request", "name required");
        const now = util.nowMs();
        const id = util.str(v, "id") orelse try std.fmt.allocPrint(a, "sch_{s}", .{try util.randomHex(a, 5)});
        const enabled = util.boolean(v, "enabled") orelse true;
        const next_at = if (enabled) nextRunFor(kind, spec, now) else null;
        try f().store.upsertSchedule(id, name, enabled, kind, spec, tm, util.str(v, "targetDriver") orelse "dsh", util.str(v, "targetInstance"), cwd, util.str(v, "worktreeBase"), util.str(v, "model"), prompt, next_at, now);
        f().store.audit(actor, "schedule.save", tm, null, name, now);
        broadcastSchedules();
        return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"id\":{f}}}", .{std.json.fmt(id, .{})}));
    }
    if (s.len == 1 and m == .DELETE) {
        try f().store.deleteSchedule(s[0]);
        f().store.audit(actor, "schedule.delete", null, null, s[0], util.nowMs());
        broadcastSchedules();
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    if (s.len == 2 and eq(s[1], "run") and m == .POST) {
        const rows = try f().store.listSchedules(a);
        for (rows) |r| if (eq(r.id, s[0])) {
            runScheduleRow(a, r, actor, util.nowMs());
            return server.respondJson(req, .ok, "{\"ok\":true}");
        };
        return server.respondError(req, .not_found, "not-found", "unknown schedule");
    }
    return server.respondError(req, .not_found, "not-found", "unknown schedules endpoint");
}

pub fn eventsApi(req: *Request) !void {
    const a = req.a;
    const since = if (util.queryParam(req.query, "since")) |x| std.fmt.parseInt(i64, x, 10) catch 0 else 0;
    const lim = if (util.queryParam(req.query, "limit")) |x| std.fmt.parseInt(i64, x, 10) catch 50 else 50;
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("events");
    try f().store.eventsSinceJson(&jw, since, @max(1, @min(lim, 200)));
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

test "nextRunFor handles once and interval schedules" {
    try std.testing.expectEqual(@as(?i64, 1000 + 30 * 60_000), nextRunFor("interval", "30", 1000));
    try std.testing.expectEqual(@as(?i64, 5000), nextRunFor("once", "5000", 1000));
    try std.testing.expectEqual(@as(?i64, null), nextRunFor("once", "500", 1000));
}

test "resolvePoolFromJson skips rate-limited instances and picks healthy plan" {
    const json =
        \\{"items":[
        \\  {"id":"agy-1","driver":"antigravity","enabled":true,"installed":true,"loggedIn":true,"quota":{"limited":true,"resetAt":999999}},
        \\  {"id":"agy-2","driver":"antigravity","enabled":true,"installed":true,"loggedIn":true,"quota":null}
        \\]}
    ;
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const pick = resolvePoolFromJson(arena.allocator(), json, "antigravity:any", 1000).?;
    try std.testing.expectEqualStrings("agy-2", pick.instance_id);
    try std.testing.expectEqualStrings("antigravity", pick.driver);
}
