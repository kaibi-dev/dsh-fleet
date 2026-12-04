//! Outbound HTTPS (Cursor API, Grok webhooks, ntfy) through one shared std.http.Client.
const std = @import("std");
const Allocator = std.mem.Allocator;
const util = @import("util.zig");

pub var client: std.http.Client = undefined;

pub fn init() void {
    client = .{ .allocator = util.gpa, .io = util.io };
}

/// How long a client may validate certificates against one clock reading and CA scan.
const tls_clock_max_age_s = 3600;

/// std.http.Client loads the system CA bundle and freezes `now` (the clock TLS validates
/// certificates against) on its first HTTPS request, then never refreshes either. In a
/// hub that runs for weeks, any certificate a server renews after that moment looks "not
/// yet valid" and every handshake fails with TlsInitializationFailed (openrouter.ai and
/// api.github.com both bit this). Call before each request: once an hour it rescans the
/// bundle and moves the clock to the current time. It never sets `now` back to null,
/// because std reads `client.now.?` without the lock while another thread connects.
pub fn refreshTls(c: *std.http.Client) void {
    const io = util.io;
    const now = std.Io.Clock.real.now(io);
    {
        c.ca_bundle_lock.lockSharedUncancelable(io);
        defer c.ca_bundle_lock.unlockShared(io);
        const t = c.now orelse return; // the first request loads both itself
        if (now.nanoseconds - t.nanoseconds < tls_clock_max_age_s * std.time.ns_per_s) return;
    }
    var bundle: std.crypto.Certificate.Bundle = .empty;
    defer bundle.deinit(c.allocator);
    const scanned = if (bundle.rescan(c.allocator, io, now)) true else |_| false;
    c.ca_bundle_lock.lockUncancelable(io);
    defer c.ca_bundle_lock.unlock(io);
    c.now = now;
    if (scanned) std.mem.swap(std.crypto.Certificate.Bundle, &c.ca_bundle, &bundle);
}

pub const Resp = struct {
    status: u16,
    body: []u8,
};

pub fn request(a: Allocator, method: std.http.Method, url: []const u8, auth: ?[]const u8, content_type: ?[]const u8, extra: []const std.http.Header, body: ?[]const u8) !Resp {
    var aw: std.Io.Writer.Allocating = .init(a);
    errdefer aw.deinit();
    refreshTls(&client);
    const res = try client.fetch(.{
        .location = .{ .url = url },
        .method = method,
        .payload = body,
        .response_writer = &aw.writer,
        .keep_alive = true,
        .headers = .{
            .authorization = if (auth) |x| .{ .override = x } else .default,
            .content_type = if (content_type) |x| .{ .override = x } else .default,
            .user_agent = .{ .override = "dsh-fleet-hub/0.1" },
        },
        .extra_headers = extra,
    });
    return .{ .status = @intCast(@backingInt(res.status)), .body = try aw.toOwnedSlice() };
}

test "refreshTls moves a frozen TLS clock forward" {
    util.io = std.testing.io;
    util.gpa = std.testing.allocator;
    var c: std.http.Client = .{ .allocator = std.testing.allocator, .io = std.testing.io };
    defer c.deinit();
    refreshTls(&c); // never used: nothing to refresh, first request loads it
    try std.testing.expect(c.now == null);
    const real = std.Io.Clock.real.now(std.testing.io);
    const fresh: std.Io.Timestamp = .{ .nanoseconds = real.nanoseconds - 60 * std.time.ns_per_s };
    c.now = fresh;
    refreshTls(&c); // younger than an hour: untouched
    try std.testing.expectEqual(fresh.nanoseconds, c.now.?.nanoseconds);
    c.now = .{ .nanoseconds = real.nanoseconds - 14 * 86400 * std.time.ns_per_s };
    refreshTls(&c); // two weeks old: moved to now (and the bundle rescanned)
    try std.testing.expect(c.now.?.nanoseconds >= real.nanoseconds);
}

/// "Basic base64(key:)" for the Cursor API.
pub fn basicAuth(a: Allocator, key: []const u8) ![]u8 {
    const raw = try std.fmt.allocPrint(a, "{s}:", .{key});
    defer a.free(raw);
    const enc = std.base64.standard.Encoder;
    const out = try a.alloc(u8, 6 + enc.calcSize(raw.len));
    @memcpy(out[0..6], "Basic ");
    _ = enc.encode(out[6..], raw);
    return out;
}
