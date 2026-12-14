//! HTTP front door: listeners (TCP loopback + Unix socket behind tailscale serve),
//! request parsing, authentication, static UI, WebSocket upgrades, and routing.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const ws = @import("ws.zig");
const fleet_mod = @import("fleet.zig");
const Fleet = fleet_mod.Fleet;
const api = @import("api.zig");
const agents = @import("agents.zig");
const follow = @import("follow.zig");
const settings = @import("settings.zig");
const Jw = util.Jw;

pub const Config = struct {
    ui_dir: []const u8,
    install_dir: []const u8,
    agent_dir: []const u8,
    state_dir: []const u8,
    /// Public tailnet base URL, e.g. https://fleet.tailnet.ts.net:8460
    public_url: []const u8,
    /// Tailscale DNS name (e.g. fleet.tailnet.ts.net), empty if unknown.
    ts_name: []const u8 = "",
    /// Local loopback HTTP port (default 8460).
    local_port: u16 = 8460,
    /// Isolated loopback port serving ONLY /mcp for public tunnels (0 = disabled).
    public_mcp_port: u16 = 0,
    /// URL agents on this same machine should use.
    local_ws_url: []const u8,
    admin_token: []const u8,
    hostname_short: []const u8,
};

pub var cfg: Config = undefined;
pub var fleet: *Fleet = undefined;

/// WebSocket Conns are heap-allocated and reclaimed only after a grace period: other
/// threads copy a Conn pointer under Fleet.mu and write after unlocking, and dead
/// Links keep theirs. Every writer checks `closed` under the Conn's write lock, so a
/// retired Conn is inert; 2 minutes is far longer than any copy-then-write window.
const Retired = struct { conn: *ws.Conn, at: i64 };
var retired_mu: Io.Mutex = .init;
var retired_conns: std.ArrayList(Retired) = .empty;

fn retire(c: *ws.Conn) void {
    c.markClosed();
    retired_mu.lockUncancelable(util.io);
    defer retired_mu.unlock(util.io);
    retired_conns.append(util.gpa, .{ .conn = c, .at = util.nowMs() }) catch {};
}

pub fn janitor() void {
    while (true) {
        util.sleepMs(30_000);
        retired_mu.lockUncancelable(util.io);
        var i: usize = 0;
        const cutoff = util.nowMs() - 120_000;
        while (i < retired_conns.items.len) {
            if (retired_conns.items[i].at < cutoff) {
                util.gpa.destroy(retired_conns.items[i].conn);
                _ = retired_conns.swapRemove(i);
            } else i += 1;
        }
        retired_mu.unlock(util.io);
    }
}

/// Kept for callers; reclamation is time-based (see janitor).
pub fn retireConn(_: *ws.Conn) void {}

/// tcp: plain loopback (bearer tokens only). unix: owner-only socket.
/// tsproxy: loopback port that tailscale serve proxies to; identity headers are
/// trusted only when the connecting socket is owned by root (tailscaled).
pub const Origin = enum { tcp, unix, callback, tsproxy, public_mcp };

/// Uid owning the client end of a loopback TCP connection, from /proc/net/tcp{,6}.
fn peerUid(peer: Io.net.IpAddress, local_port: u16) ?u32 {
    const a = util.gpa;
    const files = [_][]const u8{ "/proc/net/tcp", "/proc/net/tcp6" };
    var want_local: [64]u8 = undefined;
    const peer_port = peer.getPort();
    const lp = switch (peer) {
        .ip4 => |x| std.fmt.bufPrint(&want_local, "{X:0>2}{X:0>2}{X:0>2}{X:0>2}:{X:0>4}", .{ x.bytes[3], x.bytes[2], x.bytes[1], x.bytes[0], peer_port }) catch return null,
        .ip6 => return null,
    };
    for (files) |path| {
        // /proc files report size 0, so read them as a stream.
        const file = Io.Dir.cwd().openFile(util.io, path, .{}) catch continue;
        defer file.close(util.io);
        var rbuf: [8192]u8 = undefined;
        var fr = file.readerStreaming(util.io, &rbuf);
        const data = fr.interface.allocRemaining(a, .limited(64 << 20)) catch continue;
        defer a.free(data);
        var lines = std.mem.splitScalar(u8, data, '\n');
        _ = lines.next();
        while (lines.next()) |line| {
            var it = std.mem.tokenizeScalar(u8, line, ' ');
            _ = it.next() orelse continue; // sl
            const local = it.next() orelse continue;
            const rem = it.next() orelse continue;
            if (!std.ascii.eqlIgnoreCase(local, lp)) continue;
            const colon = std.mem.findScalarLast(u8, rem, ':') orelse continue;
            const rport = std.fmt.parseInt(u16, rem[colon + 1 ..], 16) catch continue;
            if (rport != local_port) continue;
            _ = it.next(); // st
            _ = it.next(); // tx:rx
            _ = it.next(); // tr:tm
            _ = it.next(); // retrnsmt
            const uid = it.next() orelse continue;
            return std.fmt.parseInt(u32, uid, 10) catch null;
        }
    }
    return null;
}

pub var tsproxy_port: u16 = 0;

pub const Principal = struct {
    kind: enum { user, admin, mcp_read, mcp_operate, none },
    login: []const u8,
    public_allowed: bool = false,
    allowed_tools: ?[]const u8 = null,
};

pub const Request = struct {
    a: Allocator,
    method: std.http.Method,
    path: []const u8,
    query: []const u8,
    /// Copied out of the head buffer before the body is read (reading invalidates it).
    hdrs: []std.http.Header,
    raw: *std.http.Server.Request,
    origin: Origin,
    body: []const u8 = "",
    principal: Principal = .{ .kind = .none, .login = "" },

    pub fn header(r: *Request, name: []const u8) ?[]const u8 {
        for (r.hdrs) |h| if (std.ascii.eqlIgnoreCase(h.name, name)) return h.value;
        return null;
    }
};

fn copyHeaders(a: Allocator, raw: *std.http.Server.Request) ![]std.http.Header {
    var list: std.ArrayList(std.http.Header) = .empty;
    var it = raw.iterateHeaders();
    while (it.next()) |h| {
        if (list.items.len >= 128) break;
        try list.append(a, .{ .name = try a.dupe(u8, h.name), .value = try a.dupe(u8, h.value) });
    }
    return list.toOwnedSlice(a);
}

/// Serve one accepted connection (thread entry).
pub fn handleConn(stream: Io.net.Stream, origin_in: Origin) void {
    const io = util.io;
    defer stream.close(io);
    var origin = origin_in;
    if (origin == .tsproxy) {
        // Downgrade to plain tcp unless the peer socket belongs to root (tailscaled).
        const uid = peerUid(stream.socket.address, tsproxy_port);
        if (uid == null or uid.? != 0) origin = .tcp;
    }
    const rb = util.gpa.alloc(u8, 1 << 16) catch return;
    defer util.gpa.free(rb);
    const wb = util.gpa.alloc(u8, 1 << 16) catch return;
    defer util.gpa.free(wb);
    var r = stream.reader(io, rb);
    var w = stream.writer(io, wb);
    var server = std.http.Server.init(&r.interface, &w.interface);
    while (server.reader.state == .ready) {
        var req = server.receiveHead() catch return;
        var arena: std.heap.ArenaAllocator = .init(util.gpa);
        defer arena.deinit();
        const keep = serveOne(arena.allocator(), &req, origin, stream, &r.interface, &w.interface) catch |e| {
            std.log.debug("request error: {t}", .{e});
            return;
        };
        if (!keep) return;
    }
}

// Large enough for a prompt with several screenshots (base64 inflates bytes by 4/3);
// the UI caps the batch it sends below this.
const max_body = 64 << 20;

/// Returns false when the connection was taken over (WebSocket) or must close.
fn serveOne(a: Allocator, raw: *std.http.Server.Request, origin: Origin, stream: Io.net.Stream, in: *Io.Reader, out: *Io.Writer) !bool {
    const target = raw.head.target;
    const qpos = std.mem.findScalar(u8, target, '?');
    const path = try a.dupe(u8, if (qpos) |i| target[0..i] else target);
    const query = try a.dupe(u8, if (qpos) |i| target[i + 1 ..] else "");
    var req: Request = .{ .a = a, .method = raw.head.method, .path = path, .query = query, .hdrs = try copyHeaders(a, raw), .raw = raw, .origin = origin };

    // Callback-only listener serves just /hooks/grok/*.
    if (origin == .callback and !std.mem.startsWith(u8, path, "/hooks/grok/")) {
        try respond(&req, .not_found, "text/plain", "not found");
        return true;
    }

    // Public-MCP listener serves ONLY /mcp (and /, /dsh-fleet-mcp, or configured publicMcpPath),
    // never UI, /api, /agent, /hooks, or WebSockets.
    if (origin == .public_mcp) {
        const s_cfg = settings.load(fleet.store, a);
        const p_trimmed = std.mem.trimEnd(u8, path, "/");
        const cfg_trimmed = std.mem.trimEnd(u8, s_cfg.public_mcp_path, "/");
        const ok_path = p_trimmed.len == 0 or
            std.mem.eql(u8, p_trimmed, "/mcp") or
            std.mem.eql(u8, p_trimmed, "/dsh-fleet-mcp") or
            (cfg_trimmed.len > 0 and std.mem.eql(u8, p_trimmed, cfg_trimmed));
        if (!ok_path or raw.upgradeRequested() != .none) {
            try respond(&req, .not_found, "text/plain", "not found");
            return true;
        }
        req.path = "/mcp";
    }

    // WebSocket upgrades.
    switch (raw.upgradeRequested()) {
        .websocket => |key_opt| {
            const key = key_opt orelse {
                try respond(&req, .bad_request, "text/plain", "missing websocket key");
                return true;
            };
            if (std.mem.eql(u8, path, "/agent")) {
                const key_copy = try util.gpa.dupe(u8, key);
                defer util.gpa.free(key_copy);
                var wsr = raw.respondWebSocket(.{ .key = key_copy }) catch return false;
                wsr.flush() catch return false;
                // Heap-allocated: a dead Link stays in the fleet map (so its sessions stay
                // visible) and still points at its Conn after this thread returns. Only
                // markClosed()/isClosed() are used on it afterwards, which touch no buffers.
                const conn = util.gpa.create(ws.Conn) catch return false;
                conn.* = .{ .in = in, .out = out, .io = util.io };
                agents.serve(fleet, conn, stream);
                retire(conn);
                return false;
            }
            if (std.mem.eql(u8, path, "/api/v1/live")) {
                authenticate(&req);
                if (req.principal.kind != .user and req.principal.kind != .admin) {
                    try respond(&req, .unauthorized, "text/plain", "unauthorized");
                    return true;
                }
                if (!sameOrigin(&req)) {
                    try respond(&req, .forbidden, "text/plain", "bad origin");
                    return true;
                }
                const key_copy = try util.gpa.dupe(u8, key);
                defer util.gpa.free(key_copy);
                const login = try util.gpa.dupe(u8, req.principal.login);
                defer util.gpa.free(login);
                var wsr = raw.respondWebSocket(.{ .key = key_copy }) catch return false;
                wsr.flush() catch return false;
                const conn = util.gpa.create(ws.Conn) catch return false;
                conn.* = .{ .in = in, .out = out, .io = util.io };
                serveLive(conn, login);
                retire(conn);
                return false;
            }
            try respond(&req, .not_found, "text/plain", "not found");
            return true;
        },
        else => {},
    }

    // Body (bounded).
    // Read a body only when one is declared: a POST with neither content-length nor
    // transfer-encoding has no body (std would otherwise wait for a chunked one).
    const declares_body = raw.head.content_length != null or raw.head.transfer_encoding != .none;
    if (raw.head.method.requestHasBody() and !declares_body) {
        raw.head.content_length = 0;
    }
    if (raw.head.method.requestHasBody() and declares_body) {
        if (raw.head.content_length) |n| if (n > max_body) {
            try respond(&req, .payload_too_large, "text/plain", "body too large");
            return false;
        };
        const br = raw.readerExpectContinue(&.{}) catch return false;
        req.body = br.allocRemaining(a, .limited(max_body)) catch return false;
    }

    api.route(&req) catch |e| {
        std.log.warn("{s} {s}: {t}", .{ @tagName(req.method), req.path, e });
        respondError(&req, .internal_server_error, "internal", @errorName(e)) catch return false;
    };
    return raw.head.keep_alive;
}

// ---------------------------------------------------------------- auth

pub fn authenticate(req: *Request) void {
    // Bearer tokens work on every listener, EXCEPT admin_token is NEVER accepted on public_mcp
    // and public_mcp requires an MCP token explicitly marked public_allowed.
    if (req.header("authorization")) |auth| {
        if (std.mem.startsWith(u8, auth, "Bearer ")) {
            const tok = std.mem.trim(u8, auth[7..], " ");
            if (req.origin != .public_mcp and cfg.admin_token.len > 0 and util.secretEql(tok, cfg.admin_token)) {
                req.principal = .{ .kind = .admin, .login = "admin-token" };
                return;
            }
            if (fleet.store.mcpTokenByValue(req.a, tok, util.nowMs()) catch null) |t| {
                if (req.origin == .public_mcp and !t.public_allowed) return;
                const login = std.fmt.allocPrint(req.a, "mcp:{s}", .{t.label}) catch "mcp";
                req.principal = .{
                    .kind = if (std.mem.eql(u8, t.scope, "operate")) .mcp_operate else .mcp_read,
                    .login = login,
                    .public_allowed = t.public_allowed,
                    .allowed_tools = t.allowed_tools,
                };
                return;
            }
        }
    }
    // Tailscale identity headers are trusted only where tailscale serve is the proven peer.
    if (req.origin == .unix or req.origin == .tsproxy) {
        if (req.header("tailscale-user-login")) |login| {
            const s = settings.load(fleet.store, req.a);
            if (settings.isAllowed(s, login)) {
                req.principal = .{ .kind = .user, .login = login };
            }
        }
    }
}

/// CSRF fence for browser requests: Origin (if present) must equal Host; refuse cross-site.
pub fn sameOrigin(req: *Request) bool {
    if (req.header("sec-fetch-site")) |s| if (std.mem.eql(u8, s, "cross-site")) return false;
    const origin = req.header("origin") orelse return true;
    const host = req.header("host") orelse return false;
    const after = if (std.mem.find(u8, origin, "://")) |i| origin[i + 3 ..] else origin;
    return std.ascii.eqlIgnoreCase(after, host);
}

// ---------------------------------------------------------------- responses

const security_headers = [_]std.http.Header{
    .{ .name = "x-content-type-options", .value = "nosniff" },
    .{ .name = "referrer-policy", .value = "no-referrer" },
    .{ .name = "x-frame-options", .value = "DENY" },
};

pub fn respond(req: *Request, status: std.http.Status, ctype: []const u8, body: []const u8) !void {
    var hs: [8]std.http.Header = undefined;
    hs[0] = .{ .name = "content-type", .value = ctype };
    hs[1] = .{ .name = "cache-control", .value = "no-store" };
    @memcpy(hs[2..5], &security_headers);
    try req.raw.respond(body, .{ .status = status, .extra_headers = hs[0..5] });
}

/// 303 to a same-origin path (OAuth callbacks hand the browser back to the UI).
pub fn redirect(req: *Request, location: []const u8) !void {
    var hs: [8]std.http.Header = undefined;
    hs[0] = .{ .name = "location", .value = location };
    hs[1] = .{ .name = "cache-control", .value = "no-store" };
    @memcpy(hs[2..5], &security_headers);
    try req.raw.respond("", .{ .status = .see_other, .extra_headers = hs[0..5] });
}

pub fn respondJson(req: *Request, status: std.http.Status, body: []const u8) !void {
    try respond(req, status, "application/json; charset=utf-8", body);
}

pub fn respondError(req: *Request, status: std.http.Status, code: []const u8, message: []const u8) !void {
    const b = try std.fmt.allocPrint(req.a, "{{\"error\":{{\"code\":{f},\"message\":{f}}}}}", .{ std.json.fmt(code, .{}), std.json.fmt(message, .{}) });
    try respondJson(req, status, b);
}

// ---------------------------------------------------------------- static files

fn mimeOf(path: []const u8) []const u8 {
    const ext = std.fs.path.extension(path);
    const map = .{
        .{ ".html", "text/html; charset=utf-8" },     .{ ".js", "text/javascript; charset=utf-8" },
        .{ ".mjs", "text/javascript; charset=utf-8" }, .{ ".css", "text/css; charset=utf-8" },
        .{ ".svg", "image/svg+xml" },                  .{ ".png", "image/png" },
        .{ ".json", "application/json" },              .{ ".webmanifest", "application/manifest+json" },
        .{ ".ico", "image/x-icon" },                   .{ ".txt", "text/plain; charset=utf-8" },
        .{ ".woff2", "font/woff2" },                  .{ ".wasm", "application/wasm" },
    };
    inline for (map) |m| if (std.mem.eql(u8, ext, m[0])) return m[1];
    return "application/octet-stream";
}

pub fn serveStatic(req: *Request) !void {
    var rel = req.path;
    if (std.mem.eql(u8, rel, "/") or rel.len == 0) rel = "/index.html";
    // reject traversal
    if (std.mem.find(u8, rel, "..") != null or std.mem.findScalar(u8, rel, 0) != null or std.mem.findScalar(u8, rel, '\\') != null) {
        return respond(req, .bad_request, "text/plain", "bad path");
    }
    const full = try std.fs.path.join(req.a, &.{ cfg.ui_dir, rel[1..] });
    const data = Io.Dir.cwd().readFileAlloc(util.io, full, req.a, .limited(16 << 20)) catch {
        // SPA fallback for unknown non-asset paths.
        if (std.fs.path.extension(rel).len == 0) {
            const idx = try std.fs.path.join(req.a, &.{ cfg.ui_dir, "index.html" });
            const d2 = Io.Dir.cwd().readFileAlloc(util.io, idx, req.a, .limited(4 << 20)) catch return respond(req, .not_found, "text/plain", "ui not installed");
            return respondStaticBytes(req, "text/html; charset=utf-8", d2, false);
        }
        return respond(req, .not_found, "text/plain", "not found");
    };
    const immutable = std.mem.startsWith(u8, rel, "/vendor/");
    return respondStaticBytes(req, mimeOf(rel), data, immutable);
}

const csp = "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://www.youtube.com https://s.ytimg.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: https:; frame-src 'self' https://www.youtube.com https://www.youtube-nocookie.com; connect-src 'self' wss: ws:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

fn respondStaticBytes(req: *Request, ctype: []const u8, data: []const u8, immutable: bool) !void {
    var hs: [8]std.http.Header = undefined;
    hs[0] = .{ .name = "content-type", .value = ctype };
    hs[1] = .{ .name = "cache-control", .value = if (immutable) "public, max-age=86400" else "no-cache" };
    hs[2] = .{ .name = "content-security-policy", .value = csp };
    @memcpy(hs[3..6], &security_headers);
    try req.raw.respond(data, .{ .extra_headers = hs[0..6] });
}

// ---------------------------------------------------------------- live UI socket

fn serveLive(conn: *ws.Conn, login: []const u8) void {
    const f = fleet;
    const a = f.gpa;
    const client = a.create(fleet_mod.LiveClient) catch return;
    client.* = .{ .id = 0, .conn = conn, .login = a.dupe(u8, login) catch return };
    f.lock();
    client.id = f.next_client;
    f.next_client += 1;
    f.clients.put(a, client.id, client) catch {};
    f.unlock();

    // hello + snapshot
    {
        var arena: std.heap.ArenaAllocator = .init(a);
        defer arena.deinit();
        const aa = arena.allocator();
        const hello = std.fmt.allocPrint(aa, "{{\"t\":\"hello\",\"me\":{{\"login\":{f}}},\"hub\":{s}}}", .{ std.json.fmt(login, .{}), f.hub_info }) catch "";
        conn.write(hello, .text) catch {};
        var jw: Jw = undefined;
        jw.init(aa);
        f.writeState(aa, &jw, login, "snapshot") catch {};
        conn.write(jw.written(), .text) catch {};
    }

    while (true) {
        const msg = conn.read(a) catch break;
        defer a.free(msg.data);
        var p = util.parse(a, msg.data) catch continue;
        defer p.deinit();
        const t = util.str(p.value, "t") orelse continue;
        if (std.mem.eql(u8, t, "follow")) {
            follow.follow(f, client, p.value);
        } else if (std.mem.eql(u8, t, "unfollow")) {
            if (util.str(p.value, "sub")) |s| follow.unfollow(f, client, s);
        } else if (std.mem.eql(u8, t, "term-attach")) {
            follow.termAttach(f, client, p.value);
        } else if (std.mem.eql(u8, t, "term-input")) {
            follow.termInput(f, p.value);
        } else if (std.mem.eql(u8, t, "term-resize")) {
            follow.termResize(f, p.value);
        } else if (std.mem.eql(u8, t, "cursor-run-replay")) {
            if (util.str(p.value, "runId")) |r| follow.replayRun(f, client, r);
        } else if (std.mem.eql(u8, t, "harness-run-replay")) {
            if (util.str(p.value, "runId")) |r| @import("orchestrate.zig").replayRun(client, r);
        } else if (std.mem.eql(u8, t, "ping")) {
            conn.write("{\"t\":\"pong\"}", .text) catch {};
        }
    }
    f.lock();
    client.alive = false;
    _ = f.clients.swapRemove(client.id);
    f.unlock();
    conn.markClosed();
    follow.unfollowAll(f, client);
    // Callbacks copy client.conn under the lock and write after unlocking; the Conn is
    // reclaimed by the janitor. The small client struct itself is intentionally leaked
    // for the same reason (pushControl/replay hold it briefly).
    f.lock();
    a.free(client.login);
    client.login = &.{};
    client.subs.deinit(a);
    client.subs = .empty;
    f.unlock();
}

// ---------------------------------------------------------------- listeners

fn acceptLoop(server: *Io.net.Server, origin: Origin) void {
    while (true) {
        const stream = server.accept(util.io) catch |e| {
            std.log.err("accept: {t}", .{e});
            util.sleepMs(200);
            continue;
        };
        if (origin != .unix) {
            const one: c_int = 1;
            std.posix.setsockopt(stream.socket.handle, std.posix.IPPROTO.TCP, std.posix.TCP.NODELAY, std.mem.asBytes(&one)) catch {};
        }
        const t = std.Thread.spawn(.{ .stack_size = 2 << 20 }, handleConn, .{ stream, origin }) catch {
            stream.close(util.io);
            continue;
        };
        t.detach();
    }
}

pub fn listenTcp(host: []const u8, port: u16, origin: Origin) !std.Thread {
    const addr = try Io.net.IpAddress.parse(host, port);
    const server = try util.gpa.create(Io.net.Server);
    server.* = try addr.listen(util.io, .{ .reuse_address = true });
    return std.Thread.spawn(.{}, acceptLoop, .{ server, origin });
}

pub fn listenUnix(path: []const u8) !std.Thread {
    Io.Dir.cwd().deleteFile(util.io, path) catch {};
    const ua = try Io.net.UnixAddress.init(path);
    const server = try util.gpa.create(Io.net.Server);
    server.* = try ua.listen(util.io, .{});
    // Owner-only: only this user (and tailscaled as operator) may connect.
    Io.Dir.cwd().setFilePermissions(util.io, path, .fromMode(0o600), .{}) catch {};
    return std.Thread.spawn(.{}, acceptLoop, .{ server, Origin.unix });
}