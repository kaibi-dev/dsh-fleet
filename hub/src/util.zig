//! Shared helpers: time, randomness, hashing, JSON reading and writing.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;

pub var io: Io = undefined;
pub var gpa: Allocator = undefined;
/// Process home directory, captured at startup (std has no getenv here).
pub var home: []const u8 = "";

pub fn nowMs() i64 {
    return Io.Clock.real.now(io).toMilliseconds();
}

pub fn sleepMs(ms: i64) void {
    io.sleep(Io.Duration.fromMilliseconds(ms), .awake) catch {};
}

/// Random lowercase hex string of 2*n chars.
pub fn randomHex(a: Allocator, comptime n: usize) ![]u8 {
    var buf: [n]u8 = undefined;
    io.random(&buf);
    const hex = std.fmt.bytesToHex(buf, .lower);
    return a.dupe(u8, &hex);
}

/// URL-safe random token with a prefix.
pub fn randomToken(a: Allocator, prefix: []const u8) ![]u8 {
    var buf: [24]u8 = undefined;
    io.randomSecure(&buf) catch io.random(&buf);
    var enc: [32]u8 = undefined;
    const s = std.base64.url_safe_no_pad.Encoder.encode(&enc, &buf);
    return std.fmt.allocPrint(a, "{s}_{s}", .{ prefix, s });
}

pub fn sha256Hex(s: []const u8) [64]u8 {
    var out: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(s, &out, .{});
    return std.fmt.bytesToHex(out, .lower);
}

/// Constant-time equality for secrets.
pub fn secretEql(a: []const u8, b: []const u8) bool {
    if (a.len != b.len) return false;
    var d: u8 = 0;
    for (a, b) |x, y| d |= x ^ y;
    return d == 0;
}

// ---------------------------------------------------------------- JSON reading

pub const Value = std.json.Value;

pub fn parse(a: Allocator, bytes: []const u8) !std.json.Parsed(Value) {
    return std.json.parseFromSlice(Value, a, bytes, .{ .max_value_len = std.math.maxInt(u32) });
}

pub fn obj(v: ?Value) ?std.json.ObjectMap {
    const x = v orelse return null;
    return switch (x) {
        .object => |o| o,
        else => null,
    };
}

pub fn field(v: ?Value, key: []const u8) ?Value {
    const o = obj(v) orelse return null;
    return o.get(key);
}

pub fn str(v: ?Value, key: []const u8) ?[]const u8 {
    const x = field(v, key) orelse return null;
    return switch (x) {
        .string => |s| s,
        else => null,
    };
}

pub fn int(v: ?Value, key: []const u8) ?i64 {
    const x = field(v, key) orelse return null;
    return switch (x) {
        .integer => |i| i,
        .float => |f| @intFromFloat(f),
        else => null,
    };
}

pub fn boolean(v: ?Value, key: []const u8) ?bool {
    const x = field(v, key) orelse return null;
    return switch (x) {
        .bool => |b| b,
        else => null,
    };
}

pub fn arr(v: ?Value, key: []const u8) ?[]Value {
    const x = field(v, key) orelse return null;
    return switch (x) {
        .array => |a| a.items,
        else => null,
    };
}

/// Serialize a parsed value back to JSON text.
pub fn stringify(a: Allocator, v: Value) ![]u8 {
    return std.json.Stringify.valueAlloc(a, v, .{});
}

// ---------------------------------------------------------------- JSON writing

/// In-place JSON builder. Usage: var jw: Jw = undefined; jw.init(a); defer jw.deinit();
pub const Jw = struct {
    aw: Io.Writer.Allocating,
    js: std.json.Stringify,

    pub fn init(self: *Jw, a: Allocator) void {
        self.aw = .init(a);
        self.js = .{ .writer = &self.aw.writer, .options = .{} };
    }
    pub fn deinit(self: *Jw) void {
        self.aw.deinit();
    }
    pub fn written(self: *Jw) []u8 {
        return self.aw.written();
    }
    pub fn toOwned(self: *Jw) ![]u8 {
        return self.aw.toOwnedSlice();
    }
    pub fn obj(self: *Jw) !void {
        try self.js.beginObject();
    }
    pub fn end(self: *Jw) !void {
        try self.js.endObject();
    }
    pub fn arr(self: *Jw) !void {
        try self.js.beginArray();
    }
    pub fn endArr(self: *Jw) !void {
        try self.js.endArray();
    }
    pub fn key(self: *Jw, k: []const u8) !void {
        try self.js.objectField(k);
    }
    pub fn str(self: *Jw, s: []const u8) !void {
        try self.js.write(s);
    }
    pub fn optStr(self: *Jw, s: ?[]const u8) !void {
        if (s) |x| try self.js.write(x) else try self.js.write(null);
    }
    pub fn int(self: *Jw, i: i64) !void {
        try self.js.write(i);
    }
    pub fn optInt(self: *Jw, i: ?i64) !void {
        if (i) |x| try self.js.write(x) else try self.js.write(null);
    }
    pub fn boolean(self: *Jw, b: bool) !void {
        try self.js.write(b);
    }
    pub fn nul(self: *Jw) !void {
        try self.js.write(null);
    }
    pub fn value(self: *Jw, v: Value) !void {
        try self.js.write(v);
    }
    /// Write pre-serialized JSON; null/empty writes JSON null.
    pub fn raw(self: *Jw, r: ?[]const u8) !void {
        const s = r orelse "null";
        try self.js.beginWriteRaw();
        try self.js.writer.writeAll(if (s.len == 0) "null" else s);
        self.js.endWriteRaw();
    }
    // field shorthands
    pub fn kStr(self: *Jw, k: []const u8, s: []const u8) !void {
        try self.key(k);
        try self.str(s);
    }
    pub fn kOptStr(self: *Jw, k: []const u8, s: ?[]const u8) !void {
        try self.key(k);
        try self.optStr(s);
    }
    pub fn kInt(self: *Jw, k: []const u8, i: i64) !void {
        try self.key(k);
        try self.int(i);
    }
    pub fn kOptInt(self: *Jw, k: []const u8, i: ?i64) !void {
        try self.key(k);
        try self.optInt(i);
    }
    pub fn kBool(self: *Jw, k: []const u8, b: bool) !void {
        try self.key(k);
        try self.boolean(b);
    }
    pub fn kRaw(self: *Jw, k: []const u8, r: ?[]const u8) !void {
        try self.key(k);
        try self.raw(r);
    }
};

/// Append a JSON-quoted string to an Allocating writer.
pub fn writeJsonString(w: *Io.Writer, s: []const u8) !void {
    try std.json.Stringify.encodeJsonString(s, .{}, w);
}

/// Build a JSON string literal (quoted, escaped).
pub fn quote(a: Allocator, s: []const u8) ![]u8 {
    var aw: Io.Writer.Allocating = .init(a);
    errdefer aw.deinit();
    try writeJsonString(&aw.writer, s);
    return aw.toOwnedSlice();
}

pub fn eqlIgnoreCase(a: []const u8, b: []const u8) bool {
    return std.ascii.eqlIgnoreCase(a, b);
}

/// Percent-decode a URL component (also '+' -> ' ').
pub fn urlDecode(a: Allocator, s: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(a);
    var i: usize = 0;
    while (i < s.len) : (i += 1) {
        const ch = s[i];
        if (ch == '%' and i + 2 < s.len) {
            const v = std.fmt.parseInt(u8, s[i + 1 .. i + 3], 16) catch {
                try out.append(a, ch);
                continue;
            };
            try out.append(a, v);
            i += 2;
        } else if (ch == '+') {
            try out.append(a, ' ');
        } else try out.append(a, ch);
    }
    return out.toOwnedSlice(a);
}

/// Look up one query parameter (raw, still encoded).
pub fn queryParam(query: []const u8, name: []const u8) ?[]const u8 {
    var it = std.mem.splitScalar(u8, query, '&');
    while (it.next()) |kv| {
        const eq = std.mem.findScalar(u8, kv, '=') orelse {
            if (std.mem.eql(u8, kv, name)) return "";
            continue;
        };
        if (std.mem.eql(u8, kv[0..eq], name)) return kv[eq + 1 ..];
    }
    return null;
}

test "util basics" {
    try std.testing.expectEqualStrings("a", queryParam("q=a&b=2", "q").?);
    const d = try urlDecode(std.testing.allocator, "a%20b+c");
    defer std.testing.allocator.free(d);
    try std.testing.expectEqualStrings("a b c", d);
    var jw: Jw = undefined;
    jw.init(std.testing.allocator);
    defer jw.deinit();
    try jw.obj();
    try jw.kStr("t", "x\"y");
    try jw.kRaw("r", "{\"a\":1}");
    try jw.kRaw("n", null);
    try jw.end();
    try std.testing.expectEqualStrings("{\"t\":\"x\\\"y\",\"r\":{\"a\":1},\"n\":null}", jw.written());
}
