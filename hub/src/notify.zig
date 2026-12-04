//! Push notifications through ntfy (optional; configured in hub settings).
const std = @import("std");
const util = @import("util.zig");
const net = @import("net.zig");
const settings = @import("settings.zig");
const Fleet = @import("fleet.zig").Fleet;

pub var public_url: []const u8 = "";

const Job = struct { title: []u8, message: []u8, tags: []const u8, click: []u8 };

fn send(f: *Fleet, comptime kind: enum { interaction, finished, offline }, title: []const u8, message: []const u8, tags: []const u8, click_path: []const u8) void {
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const s = settings.load(f.store, arena.allocator());
    const url = s.ntfy_url orelse return;
    const on = switch (kind) {
        .interaction => s.notify_interaction,
        .finished => s.notify_finished,
        .offline => s.notify_offline,
    };
    if (!on) return;
    const job = f.gpa.create(Job) catch return;
    job.* = .{
        .title = f.gpa.dupe(u8, title[0..@min(title.len, 200)]) catch return,
        .message = f.gpa.dupe(u8, message[0..@min(message.len, 1500)]) catch return,
        .tags = tags,
        .click = std.fmt.allocPrint(f.gpa, "{s}{s}", .{ public_url, click_path }) catch return,
    };
    const u = f.gpa.dupe(u8, url) catch return;
    const t = std.Thread.spawn(.{}, run, .{ f, u, job }) catch return;
    t.detach();
}

fn run(f: *Fleet, url: []u8, job: *Job) void {
    defer {
        f.gpa.free(url);
        f.gpa.free(job.title);
        f.gpa.free(job.message);
        f.gpa.free(job.click);
        f.gpa.destroy(job);
    }
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    _ = net.request(arena.allocator(), .POST, url, null, "text/plain", &.{
        .{ .name = "Title", .value = job.title },
        .{ .name = "Tags", .value = job.tags },
        .{ .name = "Click", .value = job.click },
    }, job.message) catch {};
}

fn label(f: *Fleet, a: std.mem.Allocator, machine_id: []const u8) []const u8 {
    const rows = f.store.listMachines(a) catch return machine_id;
    for (rows) |r| if (std.mem.eql(u8, r.id, machine_id)) return r.label;
    return machine_id;
}

pub fn interaction(f: *Fleet, machine_id: []const u8, session_id: []const u8, kind: []const u8, request_json: []const u8) void {
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const l = label(f, a, machine_id);
    const p = util.parse(a, request_json) catch null;
    const v: ?util.Value = if (p) |x| x.value else null;
    var msg: []const u8 = "needs your input";
    if (std.mem.eql(u8, kind, "approval")) {
        msg = std.fmt.allocPrint(a, "Approve {s}? {s}", .{ util.str(v, "toolName") orelse "tool", util.str(v, "reason") orelse "" }) catch msg;
    } else if (util.arr(v, "questions")) |qs| {
        if (qs.len > 0) msg = util.str(qs[0], "question") orelse msg;
    }
    const title = std.fmt.allocPrint(a, "{s}: {s}", .{ l, if (std.mem.eql(u8, kind, "approval")) "approval needed" else "question" }) catch "DSH Fleet";
    const click = std.fmt.allocPrint(a, "/#/m/{s}/s/{s}", .{ machine_id, session_id }) catch "/";
    send(f, .interaction, title, msg, "bell", click);
}

pub fn sessionFinished(f: *Fleet, machine_id: []const u8, session_id: []const u8) void {
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const l = label(f, a, machine_id);
    const title = std.fmt.allocPrint(a, "{s}: session finished", .{l}) catch "DSH Fleet";
    const click = std.fmt.allocPrint(a, "/#/m/{s}/s/{s}", .{ machine_id, session_id }) catch "/";
    send(f, .finished, title, session_id, "white_check_mark", click);
}

pub fn machineOffline(f: *Fleet, machine_id: []const u8) void {
    var arena: std.heap.ArenaAllocator = .init(f.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const l = label(f, a, machine_id);
    const title = std.fmt.allocPrint(a, "{s} went offline", .{l}) catch "DSH Fleet";
    send(f, .offline, title, "The fleet agent disconnected.", "warning", "/");
}
