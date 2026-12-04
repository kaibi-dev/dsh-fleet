//! Agent distribution: the loader/runtime files the hub serves and hot-pushes.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const fleet_mod = @import("fleet.zig");
const Fleet = fleet_mod.Fleet;
const Jw = util.Jw;
const Value = util.Value;

const update_files = [_][]const u8{ "runtime.mjs", "cursor.mjs" };

/// Version in <agent_dir>/package.json (the package the hub ships).
pub fn shippedVersion(f: *Fleet, a: Allocator) ![]const u8 {
    const path = try std.fs.path.join(a, &.{ f.agent_dir, "package.json" });
    const bytes = try Io.Dir.cwd().readFileAlloc(util.io, path, a, .limited(64 << 10));
    const v = std.json.parseFromSliceLeaky(Value, a, bytes, .{}) catch return "unknown";
    return util.str(v, "version") orelse "unknown";
}

/// True when an agent advertised the hot-update protocol in its hello.
pub fn canUpdate(a: Allocator, caps_json: ?[]const u8) bool {
    const raw = caps_json orelse return false;
    var p = util.parse(a, raw) catch return false;
    defer p.deinit();
    if (util.boolean(p.value, "update")) |b| return b;
    return (util.int(p.value, "update") orelse 0) > 0;
}

/// agentVersion reported in the agent's hello info block.
pub fn reportedVersion(a: Allocator, info_json: ?[]const u8) ?[]const u8 {
    const raw = info_json orelse return null;
    var p = util.parse(a, raw) catch return null;
    defer p.deinit();
    // Copy out: the parsed tree (and every slice into it) is freed on return.
    const v = util.str(p.value, "agentVersion") orelse return null;
    return a.dupe(u8, v) catch null;
}

/// One complete WebSocket text message: {t:'update',version,files:[{name,sha256,content}]}.
pub fn buildMessage(f: *Fleet, a: Allocator) ![]u8 {
    const version = try shippedVersion(f, a);
    var jw: Jw = undefined;
    jw.init(a);
    errdefer jw.deinit();
    try jw.obj();
    try jw.kStr("t", "update");
    try jw.kStr("version", version);
    try jw.key("files");
    try jw.arr();
    for (update_files) |name| {
        const code = try Io.Dir.cwd().readFileAlloc(util.io, try std.fs.path.join(a, &.{ f.agent_dir, name }), a, .limited(2 << 20));
        const h = util.sha256Hex(code);
        try jw.obj();
        try jw.kStr("name", name);
        try jw.kStr("sha256", &h);
        try jw.kStr("content", code);
        try jw.end();
    }
    try jw.endArr();
    try jw.end();
    return jw.toOwned();
}