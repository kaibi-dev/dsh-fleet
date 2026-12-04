//! Remote dev-server HTTP preview tunnel: /preview/{machineId}/{port}[/path][?query]
//!
//! Authenticated with the same Tailscale / admin-bearer perimeter as /api/v1.
//! Forwards HTTP requests over the machine's existing agent WebSocket to
//! preview/http, which connects strictly to localhost:1024..65535 on that machine.
//! Responses set X-Frame-Options: SAMEORIGIN so the Workbench Preview tab can
//! embed them while blocking cross-origin framing.
const std = @import("std");
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const server = @import("server.zig");
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;

pub const ParsedTarget = struct {
    machine_id: []const u8,
    port: u16,
    subpath: []const u8,
};

pub fn parseTarget(path: []const u8) ?ParsedTarget {
    if (!std.mem.startsWith(u8, path, "/preview/")) return null;
    const rest = path["/preview/".len..];
    const s1 = std.mem.findScalar(u8, rest, '/') orelse return null;
    const mid = rest[0..s1];
    if (mid.len == 0 or mid.len > 120 or mid[0] == '.' or std.mem.find(u8, mid, "..") != null) return null;
    for (mid) |ch| switch (ch) {
        'a'...'z', 'A'...'Z', '0'...'9', '-', '_', '.' => {},
        else => return null,
    };
    const after_mid = rest[s1 + 1 ..];
    const s2 = std.mem.findScalar(u8, after_mid, '/');
    const port_str = if (s2) |i| after_mid[0..i] else after_mid;
    const port = std.fmt.parseInt(u16, port_str, 10) catch return null;
    if (port < 1024) return null;
    const subpath = if (s2) |i| after_mid[i..] else "/";
    return .{ .machine_id = mid, .port = port, .subpath = if (subpath.len > 0) subpath else "/" };
}

fn statusFromInt(code: i64) std.http.Status {
    if (code < 100 or code > 599) return .bad_gateway;
    return @enumFromInt(@as(u10, @intCast(code)));
}

fn machineExists(a: Allocator, id: []const u8) bool {
    const rows = server.fleet.store.listMachines(a) catch return false;
    for (rows) |r| if (std.mem.eql(u8, r.id, id)) return true;
    return false;
}

pub fn handle(req: *Request) !void {
    const a = req.a;
    server.authenticate(req);
    const k = req.principal.kind;
    if (k != .user and k != .admin) {
        return server.respond(req, .unauthorized, "text/plain; charset=utf-8", "authentication required for preview");
    }
    if (req.method != .GET and req.method != .HEAD and !server.sameOrigin(req)) {
        return server.respond(req, .forbidden, "text/plain; charset=utf-8", "cross-origin write refused");
    }

    const tgt = parseTarget(req.path) orelse return server.respond(req, .bad_request, "text/plain; charset=utf-8", "usage: /preview/{machineId}/{port}/... (port 1024-65535)");
    if (!machineExists(a, tgt.machine_id)) {
        return server.respond(req, .not_found, "text/plain; charset=utf-8", "unknown machine");
    }

    // Redirect bare /preview/{m}/{port} (no trailing slash) -> /preview/{m}/{port}/ so relative links work.
    const prefix = try std.fmt.allocPrint(a, "/preview/{s}/{d}", .{ tgt.machine_id, tgt.port });
    if (std.mem.eql(u8, req.path, prefix)) {
        const loc = if (req.query.len > 0)
            try std.fmt.allocPrint(a, "{s}/?{s}", .{ prefix, req.query })
        else
            try std.fmt.allocPrint(a, "{s}/", .{prefix});
        return server.redirect(req, loc);
    }

    const full_subpath = if (req.query.len > 0)
        try std.fmt.allocPrint(a, "{s}?{s}", .{ tgt.subpath, req.query })
    else
        tgt.subpath;

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kInt("port", tgt.port);
    try jw.kStr("method", @tagName(req.method));
    try jw.kStr("path", full_subpath);
    try jw.kStr("prefix", prefix);
    try jw.key("headers");
    try jw.arr();
    for (req.hdrs) |h| {
        if (std.ascii.eqlIgnoreCase(h.name, "host") or
            std.ascii.eqlIgnoreCase(h.name, "authorization") or
            std.ascii.eqlIgnoreCase(h.name, "x-fleet-request") or
            std.ascii.startsWithIgnoreCase(h.name, "tailscale-")) continue;
        try jw.arr();
        try jw.str(h.name);
        try jw.str(h.value);
        try jw.endArr();
    }
    try jw.endArr();
    if (req.body.len > 0) {
        const enc_len = std.base64.standard.Encoder.calcSize(req.body.len);
        const buf = try a.alloc(u8, enc_len);
        _ = std.base64.standard.Encoder.encode(buf, req.body);
        try jw.kStr("bodyBase64", buf);
    }
    try jw.end();

    const r = server.fleet.call(a, tgt.machine_id, "preview/http", jw.written(), 30_000) catch |e| return switch (e) {
        error.Offline => respondPreviewErr(req, .bad_gateway, "Machine is offline"),
        error.Timeout => respondPreviewErr(req, .gateway_timeout, "Local server did not respond in time"),
        else => e,
    };

    const parsed = std.json.parseFromSliceLeaky(Value, a, r.body, .{ .max_value_len = std.math.maxInt(u32) }) catch
        return respondPreviewErr(req, .bad_gateway, "Malformed response from agent");

    if (!r.ok) {
        const msg = util.str(parsed, "message") orelse "Preview request failed";
        return respondPreviewErr(req, .bad_gateway, msg);
    }

    const st_code = util.int(parsed, "status") orelse 200;
    const b64 = util.str(parsed, "bodyBase64") orelse "";
    var out_body: []const u8 = "";
    if (b64.len > 0) {
        const dec_len = std.base64.standard.Decoder.calcSizeForSlice(b64) catch return respondPreviewErr(req, .bad_gateway, "Corrupt preview payload");
        const buf = try a.alloc(u8, dec_len);
        std.base64.standard.Decoder.decode(buf, b64) catch return respondPreviewErr(req, .bad_gateway, "Corrupt preview payload");
        out_body = buf;
    }

    var hdrs: std.ArrayList(std.http.Header) = .empty;
    var has_ctype = false;
    if (util.arr(parsed, "headers")) |hlist| {
        for (hlist) |pair| {
            if (pair != .array or pair.array.items.len < 2) continue;
            const k_val = pair.array.items[0];
            const v_val = pair.array.items[1];
            if (k_val != .string or v_val != .string) continue;
            const name = k_val.string;
            const val = v_val.string;
            if (std.ascii.eqlIgnoreCase(name, "x-frame-options") or
                std.ascii.eqlIgnoreCase(name, "content-security-policy") or
                std.ascii.eqlIgnoreCase(name, "transfer-encoding") or
                std.ascii.eqlIgnoreCase(name, "content-length") or
                std.ascii.eqlIgnoreCase(name, "connection")) continue;
            if (std.ascii.eqlIgnoreCase(name, "content-type")) has_ctype = true;
            try hdrs.append(a, .{ .name = name, .value = val });
            if (hdrs.items.len >= 60) break;
        }
    }
    if (!has_ctype) try hdrs.append(a, .{ .name = "content-type", .value = "application/octet-stream" });
    try hdrs.append(a, .{ .name = "x-frame-options", .value = "SAMEORIGIN" });
    try hdrs.append(a, .{ .name = "content-security-policy", .value = "frame-ancestors 'self'" });
    try hdrs.append(a, .{ .name = "cache-control", .value = "no-store" });

    try req.raw.respond(if (req.method == .HEAD) "" else out_body, .{
        .status = statusFromInt(st_code),
        .extra_headers = hdrs.items,
    });
}

fn respondPreviewErr(req: *Request, status: std.http.Status, msg: []const u8) !void {
    const html = try std.fmt.allocPrint(req.a,
        "<!doctype html><meta charset=utf-8><style>body{{margin:0;padding:24px;font:14px/1.5 system-ui,sans-serif;background:#111318;color:#d8dee9}}h3{{margin:0 0 8px;color:#f4f7fb}}p{{margin:0;color:#9aa5b8}}</style><h3>Preview unavailable</h3><p>{s}</p>",
        .{msg},
    );
    const hs = [_]std.http.Header{
        .{ .name = "content-type", .value = "text/html; charset=utf-8" },
        .{ .name = "cache-control", .value = "no-store" },
        .{ .name = "x-frame-options", .value = "SAMEORIGIN" },
        .{ .name = "content-security-policy", .value = "frame-ancestors 'self'" },
    };
    try req.raw.respond(html, .{ .status = status, .extra_headers = &hs });
}

test "parseTarget accepts valid machine/port paths and rejects invalid ones" {
    const t1 = parseTarget("/preview/m_abc123/3000").?;
    try std.testing.expectEqualStrings("m_abc123", t1.machine_id);
    try std.testing.expectEqual(@as(u16, 3000), t1.port);
    try std.testing.expectEqualStrings("/", t1.subpath);

    const t2 = parseTarget("/preview/m_abc123/5173/assets/main.js").?;
    try std.testing.expectEqual(@as(u16, 5173), t2.port);
    try std.testing.expectEqualStrings("/assets/main.js", t2.subpath);

    try std.testing.expect(parseTarget("/preview/m_abc123/80/") == null);
    try std.testing.expect(parseTarget("/preview/m_abc123/notaport/") == null);
    try std.testing.expect(parseTarget("/preview/../3000/") == null);
}
