//! Hub settings document (kv "settings"), read on demand into a caller arena.
const std = @import("std");
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const Store = @import("store.zig").Store;
const Value = util.Value;
const Jw = util.Jw;

pub var default_owner: []const u8 = "";

pub const Settings = struct {
    allowed_logins: []const []const u8,
    ntfy_url: ?[]const u8,
    grok_callback_base: ?[]const u8,
    notify_interaction: bool,
    notify_finished: bool,
    notify_offline: bool,
    cursor_api_key: ?[]const u8,
    /// Public MCP bridge (isolated listener for cloud agents such as Grok Bot).
    public_mcp_enabled: bool = false,
    /// "funnel" (Tailscale Funnel) | "cloudflare" (BYO Cloudflare Tunnel) | "custom"
    public_mcp_mode: []const u8 = "funnel",
    /// Full public HTTPS URL for /mcp (e.g. https://fleet.tailnet.ts.net:10000/dsh-fleet-mcp or https://mcp.example.com/mcp).
    public_mcp_url: ?[]const u8 = null,
    /// Extra path accepted by the public MCP listener (in addition to / and /mcp).
    public_mcp_path: []const u8 = "/dsh-fleet-mcp",
    /// DSH model id -> OpenRouter id (pricing lookups). Sanitized on PATCH and again on read.
    model_aliases: ?std.json.ObjectMap = null,
    /// model id -> {in,out,cr?,cw?} USD per 1M tokens (user-entered prices).
    model_prices: ?std.json.ObjectMap = null,
};

pub const max_model_entries = 500;
const max_model_id = 256;

fn nonEmpty(s: ?[]const u8) ?[]const u8 {
    const x = s orelse return null;
    return if (x.len == 0) null else x;
}

pub fn load(store: *Store, a: Allocator) Settings {
    var out: Settings = .{
        .allowed_logins = &.{},
        .ntfy_url = null,
        .grok_callback_base = null,
        .notify_interaction = true,
        .notify_finished = false,
        .notify_offline = true,
        .cursor_api_key = null,
    };
    const raw = (store.kvGet(a, "settings") catch null) orelse "{}";
    const p = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch Value{ .object = .empty };
    if (util.arr(p, "allowedLogins")) |xs| {
        var list: std.ArrayList([]const u8) = .empty;
        for (xs) |x| switch (x) {
            .string => |s| list.append(a, s) catch {},
            else => {},
        };
        out.allowed_logins = list.toOwnedSlice(a) catch &.{};
    }
    if (out.allowed_logins.len == 0 and default_owner.len > 0) {
        const one = a.alloc([]const u8, 1) catch return out;
        one[0] = default_owner;
        out.allowed_logins = one;
    }
    out.ntfy_url = nonEmpty(util.str(p, "ntfyUrl"));
    out.grok_callback_base = nonEmpty(util.str(p, "grokCallbackBase"));
    out.cursor_api_key = nonEmpty(util.str(p, "cursorApiKey"));
    const n = util.field(p, "notifyOn");
    out.notify_interaction = util.boolean(n, "interaction") orelse true;
    out.notify_finished = util.boolean(n, "finished") orelse false;
    out.notify_offline = util.boolean(n, "offline") orelse true;
    out.public_mcp_enabled = util.boolean(p, "publicMcpEnabled") orelse false;
    if (nonEmpty(util.str(p, "publicMcpMode"))) |m| {
        if (std.mem.eql(u8, m, "cloudflare") or std.mem.eql(u8, m, "custom") or std.mem.eql(u8, m, "funnel"))
            out.public_mcp_mode = m;
    }
    out.public_mcp_url = nonEmpty(util.str(p, "publicMcpUrl"));
    if (nonEmpty(util.str(p, "publicMcpPath"))) |mp| {
        if (mp[0] == '/') out.public_mcp_path = mp;
    }
    out.model_aliases = util.obj(util.field(p, "modelAliases"));
    out.model_prices = util.obj(util.field(p, "modelPrices"));
    return out;
}

pub fn isAllowed(s: Settings, login: []const u8) bool {
    for (s.allowed_logins) |x| if (std.ascii.eqlIgnoreCase(x, login)) return true;
    return false;
}

/// Public view (secrets reduced to hints).
pub fn writePublic(s: Settings, jw: *Jw) !void {
    try jw.obj();
    try jw.key("allowedLogins");
    try jw.arr();
    for (s.allowed_logins) |x| try jw.str(x);
    try jw.endArr();
    try jw.kOptStr("ntfyUrl", s.ntfy_url);
    try jw.kOptStr("grokCallbackBase", s.grok_callback_base);
    try jw.key("notifyOn");
    try jw.obj();
    try jw.kBool("interaction", s.notify_interaction);
    try jw.kBool("finished", s.notify_finished);
    try jw.kBool("offline", s.notify_offline);
    try jw.end();
    try jw.key("cursorApiKeyHint");
    if (s.cursor_api_key) |k| {
        var b: [16]u8 = undefined;
        try jw.str(std.fmt.bufPrint(&b, "...{s}", .{k[k.len - @min(k.len, 4) ..]}) catch "...");
    } else try jw.nul();
    try jw.kBool("cursorApiKeySet", s.cursor_api_key != null);
    try jw.kBool("publicMcpEnabled", s.public_mcp_enabled);
    try jw.kStr("publicMcpMode", s.public_mcp_mode);
    try jw.kOptStr("publicMcpUrl", s.public_mcp_url);
    try jw.kStr("publicMcpPath", s.public_mcp_path);
    try jw.key("modelAliases");
    try writeAliases(s, jw);
    try jw.key("modelPrices");
    try writePrices(s, jw);
    try jw.end();
}

fn validModelId(k: []const u8) bool {
    return k.len > 0 and k.len <= max_model_id;
}

/// A finite, non-negative JSON number.
fn priceNum(v: ?Value) ?f64 {
    const x = v orelse return null;
    const f: f64 = switch (x) {
        .integer => |i| @floatFromInt(i),
        .float => |y| y,
        .number_string => |s| std.fmt.parseFloat(f64, s) catch return null,
        else => return null,
    };
    if (!std.math.isFinite(f) or f < 0) return null;
    return f;
}

/// {"<model id>": "<openrouter id>"}; non-string values are dropped.
pub fn writeAliases(s: ?Settings, jw: *Jw) !void {
    try jw.obj();
    if (s) |x| if (x.model_aliases) |m| {
        var n: usize = 0;
        var it = m.iterator();
        while (it.next()) |e| {
            if (n >= max_model_entries) break;
            if (!validModelId(e.key_ptr.*)) continue;
            switch (e.value_ptr.*) {
                .string => |v| if (validModelId(v)) {
                    try jw.kStr(e.key_ptr.*, v);
                    n += 1;
                },
                else => {},
            }
        }
    };
    try jw.end();
}

/// {"<model id>": {in,out,cr?,cw?}}; entries without numeric in+out are dropped.
pub fn writePrices(s: ?Settings, jw: *Jw) !void {
    try jw.obj();
    if (s) |x| if (x.model_prices) |m| {
        var n: usize = 0;
        var it = m.iterator();
        while (it.next()) |e| {
            if (n >= max_model_entries) break;
            if (!validModelId(e.key_ptr.*)) continue;
            const v = e.value_ptr.*;
            const in = priceNum(util.field(v, "in")) orelse continue;
            const out = priceNum(util.field(v, "out")) orelse continue;
            try jw.key(e.key_ptr.*);
            try jw.obj();
            try jw.key("in");
            try jw.value(.{ .float = in });
            try jw.key("out");
            try jw.value(.{ .float = out });
            inline for (.{ "cr", "cw" }) |k| if (priceNum(util.field(v, k))) |y| {
                try jw.key(k);
                try jw.value(.{ .float = y });
            };
            try jw.end();
            n += 1;
        }
    };
    try jw.end();
}

/// PATCH modelAliases: object of string -> string (non-strings dropped), at most 500.
fn cleanAliases(a: Allocator, v: Value) !Value {
    const src = switch (v) {
        .object => |o| o,
        else => return error.BadRequest,
    };
    if (src.count() > max_model_entries) return error.BadRequest;
    var out: std.json.ObjectMap = .empty;
    var it = src.iterator();
    while (it.next()) |e| {
        const k = e.key_ptr.*;
        if (!validModelId(k)) return error.BadRequest;
        switch (e.value_ptr.*) {
            .string => |s| {
                const t = std.mem.trim(u8, s, " \t\r\n");
                if (validModelId(t)) try out.put(a, k, .{ .string = t });
            },
            else => {},
        }
    }
    return .{ .object = out };
}

/// PATCH modelPrices: object of id -> {in,out,cr?,cw?} (non-negative numbers), at most 500.
fn cleanPrices(a: Allocator, v: Value) !Value {
    const src = switch (v) {
        .object => |o| o,
        else => return error.BadRequest,
    };
    if (src.count() > max_model_entries) return error.BadRequest;
    var out: std.json.ObjectMap = .empty;
    var it = src.iterator();
    while (it.next()) |e| {
        const k = e.key_ptr.*;
        if (!validModelId(k)) return error.BadRequest;
        const ent = e.value_ptr.*;
        if (ent != .object) return error.BadRequest;
        var o: std.json.ObjectMap = .empty;
        inline for (.{ "in", "out", "cr", "cw" }, 0..) |fk, i| {
            if (ent.object.get(fk)) |fv| {
                if (fv == .null and i >= 2) {} else {
                    const x = priceNum(fv) orelse return error.BadRequest;
                    try o.put(a, fk, .{ .float = x });
                }
            } else if (i < 2) return error.BadRequest;
        }
        try out.put(a, k, .{ .object = o });
    }
    return .{ .object = out };
}

/// Merge a PATCH body into the stored document.
pub fn patch(store: *Store, a: Allocator, body: Value) !void {
    const raw = (try store.kvGet(a, "settings")) orelse "{}";
    var cur = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch Value{ .object = .empty };
    if (cur != .object) cur = .{ .object = .empty };
    const src = util.obj(body) orelse return error.BadRequest;
    var it = src.iterator();
    while (it.next()) |e| {
        const k = e.key_ptr.*;
        const known = [_][]const u8{ "allowedLogins", "ntfyUrl", "grokCallbackBase", "notifyOn", "cursorApiKey", "publicMcpEnabled", "publicMcpMode", "publicMcpUrl", "publicMcpPath", "modelAliases", "modelPrices" };
        var ok = false;
        for (known) |kk| if (std.mem.eql(u8, k, kk)) {
            ok = true;
        };
        if (!ok) continue;
        if (std.mem.eql(u8, k, "allowedLogins")) {
            const xs = switch (e.value_ptr.*) {
                .array => |x| x.items,
                else => return error.BadRequest,
            };
            if (xs.len == 0) return error.BadRequest; // never lock everyone out
        }
        if (std.mem.eql(u8, k, "modelAliases") or std.mem.eql(u8, k, "modelPrices")) {
            if (e.value_ptr.* == .null) {
                _ = cur.object.orderedRemove(k);
                continue;
            }
            const clean = if (std.mem.eql(u8, k, "modelAliases")) try cleanAliases(a, e.value_ptr.*) else try cleanPrices(a, e.value_ptr.*);
            try cur.object.put(a, k, clean);
            continue;
        }
        try cur.object.put(a, k, e.value_ptr.*);
    }
    const out = try util.stringify(a, cur);
    try store.kvSet("settings", out);
}
