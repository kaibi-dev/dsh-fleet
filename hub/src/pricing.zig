//! Model prices for the UI's chat costs: OpenRouter's public model list, reduced to USD per
//! million tokens and cached in the store (kv "pricing") so a restart or an offline hub still
//! serves the last good table. One background thread fetches on startup when the cache is
//! older than 12 h, then every 12 h (15 min after a failure); POST /pricing/refresh pokes it.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const net = @import("net.zig");
const settings = @import("settings.zig");
const Store = @import("store.zig").Store;
const Value = util.Value;
const Jw = util.Jw;

pub const source_url = "https://openrouter.ai/api/v1/models";
const kv_key = "pricing";
const refresh_every_ms: i64 = 12 * 60 * 60 * 1000;
const retry_after_ms: i64 = 15 * 60 * 1000;
const refresh_wait_ms: i64 = 40_000;
const timeout_s = 30;
const body_limit = 16 << 20;

var store_ref: ?*Store = null;

/// Guards models_json, fetched_at and last_error (all gpa-owned).
var mu: Io.Mutex = .init;
var models_json: ?[]u8 = null;
var fetched_at: i64 = 0;
var last_error: ?[]u8 = null;

var wake: std.atomic.Value(bool) = .init(false);
/// Fetches begun / completed (POST refresh waits for one that began after its poke).
var started: std.atomic.Value(u64) = .init(0);
var finished: std.atomic.Value(u64) = .init(0);

/// Load the cached table. Call once before starting fetcher().
pub fn init(store: *Store) void {
    store_ref = store;
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const raw = (store.kvGet(a, kv_key) catch null) orelse return;
    const v = std.json.parseFromSliceLeaky(Value, a, raw, .{ .max_value_len = std.math.maxInt(u32) }) catch return;
    const models = util.field(v, "models") orelse return;
    if (models != .object) return;
    const txt = util.stringify(util.gpa, models) catch return;
    const at: i64 = if (util.field(v, "fetchedAt")) |x| switch (x) {
        .integer => |i| i,
        else => 0,
    } else 0;
    install(txt, at);
}

fn install(txt: []u8, at: i64) void {
    mu.lockUncancelable(util.io);
    defer mu.unlock(util.io);
    if (models_json) |old| util.gpa.free(old);
    models_json = txt;
    fetched_at = at;
    if (last_error) |e| util.gpa.free(e);
    last_error = null;
}

fn setError(msg: []const u8) void {
    mu.lockUncancelable(util.io);
    defer mu.unlock(util.io);
    if (last_error) |e| util.gpa.free(e);
    last_error = util.gpa.dupe(u8, msg) catch null;
}

/// Ask the fetcher thread for an immediate fetch.
pub fn poke() void {
    wake.store(true, .release);
}

pub fn fetcher() void {
    util.sleepMs(2000);
    mu.lockUncancelable(util.io);
    const at = fetched_at;
    const have = models_json != null;
    mu.unlock(util.io);
    const now = util.nowMs();
    var next_at: i64 = if (have and at > 0 and now - at < refresh_every_ms) at + refresh_every_ms else now;
    while (true) {
        waitUntil(next_at);
        wake.store(false, .release);
        const ok = fetchOnce();
        next_at = util.nowMs() + (if (ok) refresh_every_ms else retry_after_ms);
    }
}

fn waitUntil(t: i64) void {
    while (true) {
        const now = util.nowMs();
        if (now >= t) return;
        if (wake.swap(false, .acq_rel)) return;
        util.sleepMs(@min(250, t - now));
    }
}

/// One fetch on the fetcher thread. Returns true when a table was installed.
fn fetchOnce() bool {
    _ = started.fetchAdd(1, .acq_rel);
    defer _ = finished.fetchAdd(1, .acq_rel);
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const t0 = util.nowMs();
    var status: u16 = 0;
    const body = download(a, &status) catch |e| {
        const msg = if (e == error.HttpStatus)
            std.fmt.allocPrint(a, "openrouter answered HTTP {d}", .{status}) catch "openrouter answered an error status"
        else
            std.fmt.allocPrint(a, "fetch failed: {t}", .{e}) catch "fetch failed";
        std.log.warn("pricing: {s} (retry in 15 min)", .{msg});
        setError(msg);
        return false;
    };
    const red = reduce(a, body) catch |e| {
        const msg = std.fmt.allocPrint(a, "bad model list: {t}", .{e}) catch "bad model list";
        std.log.warn("pricing: {s} (retry in 15 min)", .{msg});
        setError(msg);
        return false;
    };
    if (red.count == 0) {
        std.log.warn("pricing: model list had no priced models (retry in 15 min)", .{});
        setError("model list had no priced models");
        return false;
    }
    const now = util.nowMs();
    if (store_ref) |s| {
        const doc = std.fmt.allocPrint(a, "{{\"fetchedAt\":{d},\"models\":{s}}}", .{ now, red.json }) catch null;
        if (doc) |d| s.kvSet(kv_key, d) catch |e| std.log.warn("pricing: could not persist the table: {t}", .{e});
    }
    const txt = util.gpa.dupe(u8, red.json) catch {
        setError("out of memory");
        return false;
    };
    install(txt, now);
    std.log.info("pricing: {d} models from openrouter in {d} ms ({d} KB)", .{ red.count, now - t0, body.len / 1024 });
    return true;
}

// ---------------------------------------------------------------- HTTP

/// The fetcher owns its own client (like repos.zig's GitHub poller): a fresh connection
/// per request with hard socket timeouts, so a silent peer can never wedge it or the
/// shared client's pool.
var client: ?std.http.Client = null;

fn httpClient() *std.http.Client {
    if (client == null) client = .{ .allocator = util.gpa, .io = util.io };
    return &client.?;
}

fn armTimeouts(req: *std.http.Client.Request) void {
    const conn = req.connection orelse return;
    const fd = conn.stream_reader.stream.socket.handle;
    const tv: std.posix.timeval = .{ .sec = timeout_s, .usec = 0 };
    const bytes = std.mem.asBytes(&tv);
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.RCVTIMEO, bytes) catch {};
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.SNDTIMEO, bytes) catch {};
}

fn download(a: Allocator, status_out: *u16) ![]u8 {
    const uri = try std.Uri.parse(source_url);
    const extra = [_]std.http.Header{.{ .name = "accept", .value = "application/json" }};
    net.refreshTls(httpClient());
    var req = try httpClient().request(.GET, uri, .{
        .headers = .{
            .user_agent = .{ .override = "dsh-fleet-hub" },
            .accept_encoding = .{ .override = "identity" },
        },
        .extra_headers = &extra,
        .keep_alive = false,
    });
    defer req.deinit();
    armTimeouts(&req);
    try req.sendBodiless();
    var redirect_buf: [8192]u8 = undefined;
    var resp = try req.receiveHead(&redirect_buf);
    const status: u16 = @intCast(@backingInt(resp.head.status));
    status_out.* = status;
    if (status != 200) return error.HttpStatus;
    var tb: [8192]u8 = undefined;
    const rd = resp.reader(&tb);
    return rd.allocRemaining(a, .limited(body_limit)) catch return error.ReadFailed;
}

// ---------------------------------------------------------------- reducer

/// Round to 10 significant digits (drops float noise such as 0.30000000000000004).
fn round10(x: f64) f64 {
    if (x == 0 or !std.math.isFinite(x)) return x;
    var buf: [64]u8 = undefined;
    const s = std.fmt.bufPrint(&buf, "{e:.9}", .{x}) catch return x;
    return std.fmt.parseFloat(f64, s) catch x;
}

/// A JSON number (or decimal string) as a finite, non-negative f64. "-1" (dynamic) -> null.
pub fn number(v: ?Value) ?f64 {
    const x = v orelse return null;
    const f: f64 = switch (x) {
        .integer => |i| @floatFromInt(i),
        .float => |y| y,
        .number_string, .string => |s| std.fmt.parseFloat(f64, std.mem.trim(u8, s, " ")) catch return null,
        else => return null,
    };
    if (!std.math.isFinite(f) or f < 0) return null;
    return f;
}

/// USD per token (OpenRouter) -> USD per million tokens.
fn perMillion(v: ?Value) ?f64 {
    const x = number(v) orelse return null;
    return round10(x * 1e6);
}

fn kNum(jw: *Jw, k: []const u8, x: f64) !void {
    try jw.key(k);
    try jw.value(.{ .float = x });
}

fn kOptNum(jw: *Jw, k: []const u8, x: ?f64) !void {
    if (x) |y| try kNum(jw, k, y);
}

const Tier = struct { min: i64, in: f64, out: f64, cr: ?f64, cw: ?f64, cw1h: ?f64 };

fn tierLess(_: void, l: Tier, r: Tier) bool {
    return l.min < r.min;
}

pub const Reduced = struct { json: []u8, count: usize };

/// OpenRouter /api/v1/models -> {"<id>": {in,out,cr?,cw?,cw1h?,ctx?,tiers?}} (USD per 1M tokens).
/// Models without a numeric prompt+completion price (e.g. "-1" dynamic routers) are skipped;
/// time-of-day overrides (utc_days/utc_start/utc_end) are ignored; min_prompt_tokens
/// overrides become tiers sorted by minPrompt.
pub fn reduce(a: Allocator, body: []const u8) !Reduced {
    const v = try std.json.parseFromSliceLeaky(Value, a, body, .{ .max_value_len = std.math.maxInt(u32) });
    const data = util.arr(v, "data") orelse return error.NoData;
    var seen: std.StringHashMapUnmanaged(void) = .empty;
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    var n: usize = 0;
    for (data) |m| {
        const id = util.str(m, "id") orelse continue;
        if (id.len == 0 or id.len > 256) continue;
        const pr = util.field(m, "pricing") orelse continue;
        const pin = perMillion(util.field(pr, "prompt")) orelse continue;
        const pout = perMillion(util.field(pr, "completion")) orelse continue;
        const gop = try seen.getOrPut(a, id);
        if (gop.found_existing) continue;
        try jw.key(id);
        try jw.obj();
        try kNum(&jw, "in", pin);
        try kNum(&jw, "out", pout);
        try kOptNum(&jw, "cr", perMillion(util.field(pr, "input_cache_read")));
        try kOptNum(&jw, "cw", perMillion(util.field(pr, "input_cache_write")));
        try kOptNum(&jw, "cw1h", perMillion(util.field(pr, "input_cache_write_1h")));
        if (util.field(m, "context_length")) |c| switch (c) {
            .integer => |i| if (i > 0) try jw.kInt("ctx", i),
            else => {},
        };
        var tiers: std.ArrayList(Tier) = .empty;
        if (util.arr(pr, "overrides")) |ovs| for (ovs) |o| {
            if (o != .object) continue;
            if (o.object.get("utc_days") != null or o.object.get("utc_start") != null or o.object.get("utc_end") != null) continue;
            const min: i64 = switch (o.object.get("min_prompt_tokens") orelse continue) {
                .integer => |i| i,
                else => continue,
            };
            if (min <= 0) continue;
            try tiers.append(a, .{
                .min = min,
                .in = perMillion(o.object.get("prompt")) orelse pin,
                .out = perMillion(o.object.get("completion")) orelse pout,
                .cr = perMillion(o.object.get("input_cache_read")),
                .cw = perMillion(o.object.get("input_cache_write")),
                .cw1h = perMillion(o.object.get("input_cache_write_1h")),
            });
        };
        if (tiers.items.len > 0) {
            std.mem.sort(Tier, tiers.items, {}, tierLess);
            try jw.key("tiers");
            try jw.arr();
            for (tiers.items) |t| {
                try jw.obj();
                try jw.kInt("minPrompt", t.min);
                try kNum(&jw, "in", t.in);
                try kNum(&jw, "out", t.out);
                try kOptNum(&jw, "cr", t.cr);
                try kOptNum(&jw, "cw", t.cw);
                try kOptNum(&jw, "cw1h", t.cw1h);
                try jw.end();
            }
            try jw.endArr();
        }
        try jw.end();
        n += 1;
    }
    try jw.end();
    return .{ .json = jw.written(), .count = n };
}

// ---------------------------------------------------------------- API

/// The GET /api/v1/pricing document. err_override replaces the stored fetch error.
pub fn writeDoc(a: Allocator, jw: *Jw, err_override: ?[]const u8) !void {
    mu.lockUncancelable(util.io);
    const models = a.dupe(u8, models_json orelse "{}") catch |e| {
        mu.unlock(util.io);
        return e;
    };
    const at = fetched_at;
    const err: ?[]const u8 = if (last_error) |x| (a.dupe(u8, x) catch null) else null;
    mu.unlock(util.io);
    try jw.obj();
    try jw.kStr("source", "openrouter");
    try jw.kInt("fetchedAt", at);
    try jw.kOptStr("error", err_override orelse err);
    try jw.kRaw("models", models);
    const s = if (store_ref) |st| settings.load(st, a) else null;
    try jw.key("aliases");
    try settings.writeAliases(s, jw);
    try jw.key("custom");
    try settings.writePrices(s, jw);
    try jw.end();
}

/// POST /api/v1/pricing/refresh: poke the fetcher and wait (up to 40 s) for a fetch that
/// began after the poke. Returns the error text to report, or null when it succeeded.
pub fn refreshAndWait(a: Allocator) ?[]const u8 {
    const s0 = started.load(.acquire);
    poke();
    const t0 = util.nowMs();
    while (finished.load(.acquire) <= s0) {
        if (util.nowMs() - t0 >= refresh_wait_ms) return std.fmt.allocPrint(a, "refresh still running after {d} s; serving the cached table", .{@divTrunc(refresh_wait_ms, 1000)}) catch "refresh timed out";
        util.sleepMs(200);
    }
    return null;
}

// ---------------------------------------------------------------- tests

test "pricing reducer" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const src =
        \\{"data":[
        \\ {"id":"openrouter/auto","name":"Auto","context_length":2000000,"pricing":{"prompt":"-1","completion":"-1"}},
        \\ {"id":"anthropic/claude-opus-5.5","context_length":1000000,"pricing":{"prompt":"0.000004","completion":"0.00002","web_search":"0.01","input_cache_read":"0.0000002","input_cache_write":"0.000005","input_cache_write_1h":"0.000008"}},
        \\ {"id":"anthropic/claude-haiku-5.5","context_length":1000000,"pricing":{"prompt":"0.0000001","completion":"0.0000005","input_cache_read":"0.00000001","input_cache_write":"0.000000125","overrides":[
        \\   {"min_prompt_tokens":400000,"prompt":"0.000001","completion":"0.000005"},
        \\   {"min_prompt_tokens":100000,"prompt":"0.0000005","completion":"0.0000025","input_cache_read":"0.00000005","input_cache_write":"0.000000625"}]}},
        \\ {"id":"deepseek/flash","context_length":131072,"pricing":{"prompt":"0.0000003","completion":"0.0000012","input_cache_read":"0.00000003","overrides":[
        \\   {"utc_start":0,"utc_end":1400,"prompt":"0.0000003","completion":"0.0000012"},
        \\   {"utc_days":["saturday"],"min_prompt_tokens":5,"prompt":"0.0000001","completion":"0.0000002"}]}},
        \\ {"id":"free/model:free","context_length":32768,"pricing":{"prompt":"0","completion":"0"}},
        \\ {"id":"broken/model","pricing":{"prompt":"n/a","completion":"0.000001"}},
        \\ {"id":"anthropic/claude-opus-5.5","pricing":{"prompt":"1","completion":"1"}}
        \\]}
    ;
    const red = try reduce(a, src);
    try std.testing.expectEqual(@as(usize, 4), red.count);
    const v = try std.json.parseFromSliceLeaky(Value, a, red.json, .{});
    try std.testing.expect(util.field(v, "openrouter/auto") == null);
    try std.testing.expect(util.field(v, "broken/model") == null);

    const opus = util.field(v, "anthropic/claude-opus-5.5").?;
    try std.testing.expectApproxEqAbs(@as(f64, 4), number(util.field(opus, "in")).?, 1e-12);
    try std.testing.expectApproxEqAbs(@as(f64, 20), number(util.field(opus, "out")).?, 1e-12);
    try std.testing.expectApproxEqAbs(@as(f64, 0.2), number(util.field(opus, "cr")).?, 1e-12);
    try std.testing.expectApproxEqAbs(@as(f64, 5), number(util.field(opus, "cw")).?, 1e-12);
    try std.testing.expectApproxEqAbs(@as(f64, 8), number(util.field(opus, "cw1h")).?, 1e-12);
    try std.testing.expectEqual(@as(i64, 1000000), util.field(opus, "ctx").?.integer);
    try std.testing.expect(util.field(opus, "tiers") == null);

    const haiku = util.field(v, "anthropic/claude-haiku-5.5").?;
    try std.testing.expect(util.field(haiku, "cw1h") == null);
    const tiers = util.arr(haiku, "tiers").?;
    try std.testing.expectEqual(@as(usize, 2), tiers.len);
    try std.testing.expectEqual(@as(i64, 100000), util.field(tiers[0], "minPrompt").?.integer);
    try std.testing.expectApproxEqAbs(@as(f64, 0.5), number(util.field(tiers[0], "in")).?, 1e-12);
    try std.testing.expectApproxEqAbs(@as(f64, 2.5), number(util.field(tiers[0], "out")).?, 1e-12);
    try std.testing.expectApproxEqAbs(@as(f64, 0.05), number(util.field(tiers[0], "cr")).?, 1e-12);
    try std.testing.expectApproxEqAbs(@as(f64, 0.625), number(util.field(tiers[0], "cw")).?, 1e-12);
    try std.testing.expectEqual(@as(i64, 400000), util.field(tiers[1], "minPrompt").?.integer);
    try std.testing.expect(util.field(tiers[1], "cr") == null);

    const flash = util.field(v, "deepseek/flash").?;
    try std.testing.expect(util.field(flash, "tiers") == null);
    try std.testing.expectApproxEqAbs(@as(f64, 0.3), number(util.field(flash, "in")).?, 1e-12);

    const free = util.field(v, "free/model:free").?;
    try std.testing.expectEqual(@as(f64, 0), number(util.field(free, "in")).?);
    try std.testing.expectEqual(@as(f64, 0), number(util.field(free, "out")).?);
    try std.testing.expect(util.field(free, "cr") == null);

    // No float noise in the text: 3e-7 * 1e6 is 0.29999999999999993 in f64.
    try std.testing.expect(std.mem.find(u8, red.json, "\"in\":0.3,") != null);
    try std.testing.expect(std.mem.find(u8, red.json, "9999") == null);
}

test "round10" {
    try std.testing.expectEqual(@as(f64, 0.3), round10(0.0000003 * 1e6));
    try std.testing.expectEqual(@as(f64, 0.125), round10(0.000000125 * 1e6));
    try std.testing.expectEqual(@as(f64, 0), round10(0));
}
