//! Spotify Connect remote for the fleet UI: see what is playing on any of the account's
//! devices, control playback, move it between devices, and search.
//!
//! OAuth is the authorization-code flow with PKCE against the owner's own Spotify developer
//! app (Settings > Spotify takes its client ID; there is no client secret). The redirect URI
//! is this hub's public HTTPS URL + /api/v1/spotify/callback, which Spotify accepts because
//! it is HTTPS. Tokens live in fleet.db kv "spotify" and never reach a browser.
//!
//! Development-mode apps have a small, shared request quota, so the player is polled only
//! while some browser is actually showing it (POST /watch heartbeats from the now-playing
//! bar or the Spotify page): at most every 10 s while playing (sooner when the item is about
//! to end, to catch the track change), 15 s while paused, briefly faster after a command, and
//! never when nobody is looking. A 429 backs the poller off for Retry-After.
const std = @import("std");
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const server = @import("server.zig");
const net = @import("net.zig");
const Fleet = @import("fleet.zig").Fleet;
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;

const accounts_base = "https://accounts.spotify.com";
const api_base = "https://api.spotify.com/v1";
const kv_key = "spotify";
pub const scopes = "user-read-playback-state user-modify-playback-state user-read-currently-playing";
const timeout_s = 15;
const watch_ttl_ms: i64 = 45_000;
const pending_ttl_ms: i64 = 10 * 60_000;

fn f() *Fleet {
    return server.fleet;
}
fn eq(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}
fn body(req: *Request) ?Value {
    if (req.body.len == 0) return null;
    return std.json.parseFromSliceLeaky(Value, req.a, req.body, .{}) catch null;
}

// ---------------------------------------------------------------- state

const Saved = struct {
    client_id: ?[]u8 = null,
    refresh_token: ?[]u8 = null,
    access_token: ?[]u8 = null,
    expires_at: i64 = 0,
    scope: ?[]u8 = null,
    /// Compact JSON {id, name, image, url}.
    account: ?[]u8 = null,
};

/// Everything here is gpa-owned and guarded by mu. Never take Fleet.mu while holding mu.
const State = struct {
    mu: std.Io.Mutex = .init,
    saved: Saved = .{},
    pending_state: ?[]u8 = null,
    pending_verifier: ?[]u8 = null,
    pending_at: i64 = 0,
    /// Compact player JSON; null = nothing playing (or never polled: player_at == 0).
    player: ?[]u8 = null,
    player_at: i64 = 0,
    devices: ?[]u8 = null,
    devices_at: i64 = 0,
    err: ?[]u8 = null,
    err_code: ?[]u8 = null,
    backoff_until: i64 = 0,
    last_doc: ?[]u8 = null,
};
var st: State = .{};
/// Serializes token refreshes (the poller and request threads both need tokens).
var token_mu: std.Io.Mutex = .init;
var watch_until: std.atomic.Value(i64) = .init(0);
var page_until: std.atomic.Value(i64) = .init(0);
var burst_until: std.atomic.Value(i64) = .init(0);
var wake: std.atomic.Value(bool) = .init(false);
var client: std.http.Client = undefined;

fn lock() void {
    st.mu.lockUncancelable(util.io);
}
fn unlock() void {
    st.mu.unlock(util.io);
}

/// Replace a gpa-owned optional string; true when the value changed.
fn setStr(slot: *?[]u8, v: ?[]const u8) bool {
    if (slot.*) |old| {
        if (v) |nv| if (eq(old, nv)) return false;
        util.gpa.free(old);
        slot.* = null;
    } else if (v == null) return false;
    if (v) |nv| slot.* = util.gpa.dupe(u8, nv) catch null;
    return true;
}

/// Load the saved account. Call once after server.fleet is set, before poller().
pub fn init() void {
    client = .{ .allocator = util.gpa, .io = util.io };
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const raw = (f().store.kvGet(a, kv_key) catch null) orelse return;
    const v = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch return;
    lock();
    defer unlock();
    _ = setStr(&st.saved.client_id, util.str(v, "clientId"));
    _ = setStr(&st.saved.refresh_token, util.str(v, "refreshToken"));
    _ = setStr(&st.saved.access_token, util.str(v, "accessToken"));
    _ = setStr(&st.saved.scope, util.str(v, "scope"));
    st.saved.expires_at = util.int(v, "expiresAt") orelse 0;
    if (util.field(v, "account")) |acc| if (acc == .object) {
        const txt = util.stringify(a, acc) catch null;
        _ = setStr(&st.saved.account, txt);
    };
}

/// Persist st.saved. Caller holds st.mu.
fn saveLocked() void {
    var jw: Jw = undefined;
    jw.init(util.gpa);
    defer jw.deinit();
    jw.obj() catch return;
    jw.kOptStr("clientId", st.saved.client_id) catch return;
    jw.kOptStr("refreshToken", st.saved.refresh_token) catch return;
    jw.kOptStr("accessToken", st.saved.access_token) catch return;
    jw.kInt("expiresAt", st.saved.expires_at) catch return;
    jw.kOptStr("scope", st.saved.scope) catch return;
    jw.kRaw("account", st.saved.account) catch return;
    jw.end() catch return;
    f().store.kvSet(kv_key, jw.written()) catch |e| std.log.warn("spotify: saving account failed: {t}", .{e});
}

/// Drop tokens and live state (keeps the client ID). Caller holds st.mu.
fn clearTokensLocked() void {
    _ = setStr(&st.saved.refresh_token, null);
    _ = setStr(&st.saved.access_token, null);
    _ = setStr(&st.saved.scope, null);
    _ = setStr(&st.saved.account, null);
    st.saved.expires_at = 0;
    _ = setStr(&st.player, null);
    _ = setStr(&st.devices, null);
    st.player_at = 0;
    st.devices_at = 0;
}

fn isConnected() bool {
    lock();
    defer unlock();
    return st.saved.refresh_token != null and st.saved.client_id != null;
}

fn setError(code: ?[]const u8, msg: ?[]const u8) void {
    lock();
    _ = setStr(&st.err, msg);
    _ = setStr(&st.err_code, code);
    unlock();
}

pub fn redirectUri(a: Allocator) ![]u8 {
    const base = std.mem.trimEnd(u8, server.cfg.public_url, "/");
    return std.fmt.allocPrint(a, "{s}/api/v1/spotify/callback", .{base});
}

// ---------------------------------------------------------------- browser document

/// The browser-facing document (no tokens). Caller holds st.mu.
fn writeDocLocked(a: Allocator, jw: *Jw) !void {
    try jw.obj();
    try jw.kBool("configured", st.saved.client_id != null);
    try jw.kOptStr("clientId", st.saved.client_id);
    try jw.kStr("redirectUri", try redirectUri(a));
    try jw.kBool("connected", st.saved.refresh_token != null);
    try jw.kRaw("account", st.saved.account);
    try jw.kOptStr("scope", st.saved.scope);
    try jw.kRaw("player", st.player);
    try jw.kInt("playerAt", st.player_at);
    try jw.kRaw("devices", st.devices);
    try jw.kInt("devicesAt", st.devices_at);
    try jw.kOptStr("error", st.err);
    try jw.kOptStr("errorCode", st.err_code);
    try jw.kInt("backoffUntil", st.backoff_until);
    try jw.end();
}

/// Snapshot field for the live socket and GET /state.
pub fn writeDoc(a: Allocator, jw: *Jw) !void {
    lock();
    defer unlock();
    try writeDocLocked(a, jw);
}

/// Push the document to every live client when it changed.
pub fn publish() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var jw: Jw = undefined;
    jw.init(a);
    lock();
    writeDocLocked(a, &jw) catch {
        unlock();
        return;
    };
    const doc = jw.written();
    const changed = setStr(&st.last_doc, doc);
    unlock();
    if (!changed) return;
    const msg = std.fmt.allocPrint(a, "{{\"t\":\"spotify\",\"doc\":{s}}}", .{doc}) catch return;
    f().broadcast(msg);
}

// ---------------------------------------------------------------- HTTP

const Resp = struct { status: u16, body: []u8, retry_after_s: ?i64 = null };

fn armTimeouts(req: *std.http.Client.Request) void {
    const conn = req.connection orelse return;
    const fd = conn.stream_reader.stream.socket.handle;
    const tv: std.posix.timeval = .{ .sec = timeout_s, .usec = 0 };
    const bytes = std.mem.asBytes(&tv);
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.RCVTIMEO, bytes) catch {};
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.SNDTIMEO, bytes) catch {};
}

/// One request on a fresh connection with hard socket timeouts (a silent peer can never
/// wedge the poller). PUT/POST always send a body, empty when payload is null, because
/// Spotify answers 411 to a body-less POST.
fn send(a: Allocator, method: std.http.Method, url: []const u8, auth: ?[]const u8, ctype: ?[]const u8, payload: ?[]const u8) !Resp {
    const uri = try std.Uri.parse(url);
    net.refreshTls(&client);
    const extra = [_]std.http.Header{.{ .name = "accept", .value = "application/json" }};
    var req = try client.request(method, uri, .{
        .headers = .{
            .authorization = if (auth) |x| .{ .override = x } else .omit,
            .user_agent = .{ .override = "dsh-fleet-hub" },
            .accept_encoding = .{ .override = "identity" },
            .content_type = if (ctype) |x| .{ .override = x } else .omit,
        },
        .extra_headers = &extra,
        .keep_alive = false,
        .redirect_behavior = .unhandled,
    });
    defer req.deinit();
    armTimeouts(&req);
    if (method.requestHasBody()) {
        const buf = try a.dupe(u8, payload orelse "");
        try req.sendBodyComplete(buf);
    } else try req.sendBodiless();
    var resp = try req.receiveHead(&.{});
    const status: u16 = @intCast(@backingInt(resp.head.status));
    var retry: ?i64 = null;
    var it = resp.head.iterateHeaders();
    while (it.next()) |h| {
        if (std.ascii.eqlIgnoreCase(h.name, "retry-after")) retry = std.fmt.parseInt(i64, std.mem.trim(u8, h.value, " \t"), 10) catch null;
    }
    var tb: [8192]u8 = undefined;
    const rd = resp.reader(&tb);
    const b = rd.allocRemaining(a, .limited(4 << 20)) catch return error.ReadFailed;
    return .{ .status = status, .body = b, .retry_after_s = retry };
}

/// application/x-www-form-urlencoded and query values: RFC 3986 unreserved stay, the rest %XX.
fn pctEnc(out: *std.ArrayList(u8), a: Allocator, s: []const u8) !void {
    for (s) |ch| {
        if (std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_' or ch == '.' or ch == '~') {
            try out.append(a, ch);
        } else {
            var b: [3]u8 = undefined;
            _ = try std.fmt.bufPrint(&b, "%{X:0>2}", .{ch});
            try out.appendSlice(a, &b);
        }
    }
}

pub fn form(a: Allocator, pairs: []const [2][]const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    for (pairs, 0..) |p, i| {
        if (i > 0) try out.append(a, '&');
        try pctEnc(&out, a, p[0]);
        try out.append(a, '=');
        try pctEnc(&out, a, p[1]);
    }
    return out.toOwnedSlice(a);
}

fn enc(a: Allocator, s: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    try pctEnc(&out, a, s);
    return out.toOwnedSlice(a);
}

fn b64url(a: Allocator, bytes: []const u8) ![]u8 {
    const e = std.base64.url_safe_no_pad.Encoder;
    const out = try a.alloc(u8, e.calcSize(bytes.len));
    _ = e.encode(out, bytes);
    return out;
}

/// PKCE S256 code challenge for a verifier.
pub fn challengeOf(a: Allocator, verifier: []const u8) ![]u8 {
    var h: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(verifier, &h, .{});
    return b64url(a, &h);
}

fn randomUrlToken(a: Allocator, comptime n: usize) ![]u8 {
    var b: [n]u8 = undefined;
    util.io.randomSecure(&b) catch util.io.random(&b);
    return b64url(a, &b);
}

// ---------------------------------------------------------------- tokens

const TokenError = error{ NotConnected, Revoked, RefreshFailed };

/// Store a token response. Caller holds st.mu.
fn applyTokenLocked(v: Value) void {
    _ = setStr(&st.saved.access_token, util.str(v, "access_token"));
    if (util.str(v, "refresh_token")) |rt| _ = setStr(&st.saved.refresh_token, rt);
    if (util.str(v, "scope")) |sc| _ = setStr(&st.saved.scope, sc);
    const secs = util.int(v, "expires_in") orelse 3600;
    st.saved.expires_at = util.nowMs() + secs * 1000;
}

/// A usable access token, refreshing it when it expires within a minute (or when forced
/// after a 401). A rejected refresh token disconnects the account.
fn accessToken(a: Allocator, force: bool) ![]const u8 {
    token_mu.lockUncancelable(util.io);
    defer token_mu.unlock(util.io);
    lock();
    const cid = if (st.saved.client_id) |x| try a.dupe(u8, x) else null;
    const rt = if (st.saved.refresh_token) |x| try a.dupe(u8, x) else null;
    const at = if (st.saved.access_token) |x| try a.dupe(u8, x) else null;
    const exp = st.saved.expires_at;
    unlock();
    if (cid == null or rt == null) return error.NotConnected;
    if (!force and at != null and exp - 60_000 > util.nowMs()) return at.?;
    const fb = try form(a, &.{ .{ "grant_type", "refresh_token" }, .{ "refresh_token", rt.? }, .{ "client_id", cid.? } });
    const r = send(a, .POST, accounts_base ++ "/api/token", null, "application/x-www-form-urlencoded", fb) catch |e| {
        setError("spotify/unreachable", std.fmt.allocPrint(a, "Spotify unreachable: {t}", .{e}) catch "Spotify unreachable");
        return error.RefreshFailed;
    };
    const pv = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch null;
    if (r.status == 400 or r.status == 401) {
        const why = util.str(pv, "error_description") orelse util.str(pv, "error") orelse "refresh rejected";
        lock();
        clearTokensLocked();
        _ = setStr(&st.err, std.fmt.allocPrint(a, "Spotify sign-in expired or was revoked ({s}). Connect again.", .{why}) catch "Spotify sign-in expired. Connect again.");
        _ = setStr(&st.err_code, "spotify/revoked");
        saveLocked();
        unlock();
        f().store.audit("hub", "spotify.revoked", null, null, why, util.nowMs());
        publish();
        return error.Revoked;
    }
    if (r.status != 200 or pv == null or util.str(pv, "access_token") == null) {
        setError("spotify/refresh-failed", std.fmt.allocPrint(a, "Spotify token refresh failed (HTTP {d})", .{r.status}) catch null);
        return error.RefreshFailed;
    }
    lock();
    applyTokenLocked(pv.?);
    saveLocked();
    const tok = try a.dupe(u8, st.saved.access_token orelse "");
    unlock();
    return tok;
}

/// Call the Web API with a valid token (one forced refresh on 401). Records 429 back-off.
fn apiCall(a: Allocator, method: std.http.Method, path: []const u8, json_body: ?[]const u8) !Resp {
    const url = try std.fmt.allocPrint(a, "{s}{s}", .{ api_base, path });
    var tok = try accessToken(a, false);
    const ctype: ?[]const u8 = if (json_body != null) "application/json" else null;
    var r = try send(a, method, url, try std.fmt.allocPrint(a, "Bearer {s}", .{tok}), ctype, json_body);
    if (r.status == 401) {
        tok = try accessToken(a, true);
        r = try send(a, method, url, try std.fmt.allocPrint(a, "Bearer {s}", .{tok}), ctype, json_body);
    }
    if (r.status == 429) {
        const secs = @max(@as(i64, 5), @min(r.retry_after_s orelse 30, 6 * 3600));
        const quota = std.mem.find(u8, r.body, "QUOTA_EXCEEDED") != null;
        lock();
        st.backoff_until = util.nowMs() + secs * 1000;
        _ = setStr(&st.err, std.fmt.allocPrint(a, "{s}: paused for {d} s", .{ if (quota) "The Spotify app's request quota is used up" else "Spotify is rate limiting", secs }) catch null);
        _ = setStr(&st.err_code, if (quota) "QUOTA_EXCEEDED" else "RATE_LIMITED");
        unlock();
        publish();
    }
    return r;
}

const UpErr = struct { code: []const u8, message: []const u8 };

/// Spotify's {"error":{status,message,reason}} as a code (the reason) and a readable message.
fn upstreamError(a: Allocator, r: Resp) UpErr {
    const pv = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch null;
    const e = util.field(pv, "error");
    const reason = util.str(e, "reason");
    const msg = util.str(e, "message") orelse if (e) |x| (if (x == .string) x.string else null) else null;
    const code = reason orelse (std.fmt.allocPrint(a, "spotify/http-{d}", .{r.status}) catch "spotify/error");
    const human: []const u8 = if (reason) |rs|
        (if (eq(rs, "NO_ACTIVE_DEVICE")) "No active Spotify device: pick one under Devices (or open Spotify on a device) first." else if (eq(rs, "PREMIUM_REQUIRED")) "Spotify Premium is required to control playback." else msg orelse rs)
    else if (r.status == 403)
        msg orelse "Spotify refused the request (403). Is your account on the app's user list (Users Management)?"
    else
        msg orelse (std.fmt.allocPrint(a, "Spotify returned HTTP {d}", .{r.status}) catch "Spotify error");
    return .{ .code = code, .message = human };
}

// ---------------------------------------------------------------- compact JSON

/// The smallest image at least want px wide, else the largest.
fn pickImage(images: ?[]Value, want: i64) ?[]const u8 {
    const imgs = images orelse return null;
    var best: ?[]const u8 = null;
    var best_w: i64 = 0;
    for (imgs) |im| {
        const u = util.str(im, "url") orelse continue;
        const w = util.int(im, "width") orelse 0;
        if (best == null) {
            best = u;
            best_w = w;
        } else if (w >= want and (best_w < want or w < best_w)) {
            best = u;
            best_w = w;
        } else if (best_w < want and w > best_w) {
            best = u;
            best_w = w;
        }
    }
    return best;
}

fn spotifyUrl(v: ?Value) ?[]const u8 {
    return util.str(util.field(v, "external_urls"), "spotify");
}

/// A track or episode: {type,id,uri,name,durationMs,explicit,url,artists[],album,albumUri,image,imageLarge}.
fn writeItem(jw: *Jw, it: Value) !void {
    const typ = util.str(it, "type") orelse "track";
    const episode = eq(typ, "episode");
    const album = util.field(it, "album");
    const show = util.field(it, "show");
    try jw.obj();
    try jw.kStr("type", typ);
    try jw.kOptStr("id", util.str(it, "id"));
    try jw.kOptStr("uri", util.str(it, "uri"));
    try jw.kOptStr("name", util.str(it, "name"));
    try jw.kOptInt("durationMs", util.int(it, "duration_ms"));
    try jw.kBool("explicit", util.boolean(it, "explicit") orelse false);
    try jw.kOptStr("url", spotifyUrl(it));
    try jw.key("artists");
    try jw.arr();
    if (episode) {
        if (util.str(show, "name")) |n| try jw.str(n);
    } else for (util.arr(it, "artists") orelse &.{}) |ar| if (util.str(ar, "name")) |n| try jw.str(n);
    try jw.endArr();
    try jw.kOptStr("album", if (episode) util.str(show, "name") else util.str(album, "name"));
    try jw.kOptStr("albumUri", if (episode) util.str(show, "uri") else util.str(album, "uri"));
    const imgs = util.arr(album, "images") orelse util.arr(it, "images") orelse util.arr(show, "images");
    try jw.kOptStr("image", pickImage(imgs, 200));
    try jw.kOptStr("imageLarge", pickImage(imgs, 600));
    try jw.end();
}

fn writeDevice(jw: *Jw, d: Value) !void {
    try jw.obj();
    try jw.kOptStr("id", util.str(d, "id"));
    try jw.kOptStr("name", util.str(d, "name"));
    try jw.kOptStr("type", util.str(d, "type"));
    try jw.kBool("isActive", util.boolean(d, "is_active") orelse false);
    try jw.kBool("isRestricted", util.boolean(d, "is_restricted") orelse false);
    try jw.kBool("isPrivate", util.boolean(d, "is_private_session") orelse false);
    try jw.kOptInt("volume", util.int(d, "volume_percent"));
    try jw.kBool("supportsVolume", util.boolean(d, "supports_volume") orelse true);
    try jw.end();
}

/// GET /me/player reduced to what the UI draws.
pub fn writePlayer(jw: *Jw, v: Value, at: i64) !void {
    try jw.obj();
    try jw.kBool("isPlaying", util.boolean(v, "is_playing") orelse false);
    try jw.kOptInt("progressMs", util.int(v, "progress_ms"));
    try jw.kBool("shuffle", util.boolean(v, "shuffle_state") orelse false);
    try jw.kStr("repeat", util.str(v, "repeat_state") orelse "off");
    try jw.kOptStr("type", util.str(v, "currently_playing_type"));
    try jw.kInt("at", at);
    try jw.key("device");
    if (util.field(v, "device")) |d| (if (d == .object) try writeDevice(jw, d) else try jw.nul()) else try jw.nul();
    try jw.key("context");
    if (util.field(v, "context")) |c| {
        if (c == .object) {
            try jw.obj();
            try jw.kOptStr("type", util.str(c, "type"));
            try jw.kOptStr("uri", util.str(c, "uri"));
            try jw.kOptStr("url", spotifyUrl(c));
            try jw.end();
        } else try jw.nul();
    } else try jw.nul();
    try jw.key("item");
    if (util.field(v, "item")) |it| (if (it == .object) try writeItem(jw, it) else try jw.nul()) else try jw.nul();
    try jw.key("disallows");
    try jw.obj();
    if (util.field(util.field(v, "actions"), "disallows")) |d| if (d == .object) {
        var dit = d.object.iterator();
        while (dit.next()) |e| if (e.value_ptr.* == .bool and e.value_ptr.bool) try jw.kBool(e.key_ptr.*, true);
    };
    try jw.end();
    try jw.end();
}

// ---------------------------------------------------------------- polling

const Polled = struct { playing: bool = false, remaining_ms: ?i64 = null };

/// Refresh the player state: whether something plays and how long until the item ends.
fn pollPlayer(a: Allocator) Polled {
    const r = apiCall(a, .GET, "/me/player?additional_types=episode", null) catch |e| {
        switch (e) {
            error.NotConnected, error.Revoked, error.RefreshFailed => {},
            else => setError("spotify/unreachable", std.fmt.allocPrint(a, "Spotify unreachable: {t}", .{e}) catch null),
        }
        publish();
        return .{};
    };
    if (r.status == 429) return .{};
    const now = util.nowMs();
    if (r.status == 204 or (r.status == 200 and std.mem.trim(u8, r.body, " \r\n\t").len == 0)) {
        lock();
        _ = setStr(&st.player, null);
        st.player_at = now;
        _ = setStr(&st.err, null);
        _ = setStr(&st.err_code, null);
        unlock();
        publish();
        return .{};
    }
    if (r.status != 200) {
        const e = upstreamError(a, r);
        setError(e.code, e.message);
        publish();
        return .{};
    }
    const v = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch return .{};
    var jw: Jw = undefined;
    jw.init(a);
    writePlayer(&jw, v, now) catch return .{};
    lock();
    _ = setStr(&st.player, jw.written());
    st.player_at = now;
    _ = setStr(&st.err, null);
    _ = setStr(&st.err_code, null);
    unlock();
    publish();
    const playing = util.boolean(v, "is_playing") orelse false;
    const dur = util.int(util.field(v, "item"), "duration_ms");
    const pos = util.int(v, "progress_ms");
    return .{ .playing = playing, .remaining_ms = if (dur != null and pos != null) @max(0, dur.? - pos.?) else null };
}

/// Next poll delay: soon after a command, at the end of the playing item (to catch the
/// track change) but at most every 10 s, every 15 s while paused or idle.
pub fn nextWait(p: Polled, bursting: bool) i64 {
    if (bursting) return 900;
    if (!p.playing) return 15_000;
    const rem = p.remaining_ms orelse return 10_000;
    return std.math.clamp(rem + 800, 1500, 10_000);
}

fn pollDevices(a: Allocator) !Resp {
    const r = try apiCall(a, .GET, "/me/player/devices", null);
    if (r.status != 200) return r;
    const v = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch return r;
    var jw: Jw = undefined;
    jw.init(a);
    try jw.arr();
    for (util.arr(v, "devices") orelse &.{}) |d| if (d == .object) try writeDevice(&jw, d);
    try jw.endArr();
    lock();
    _ = setStr(&st.devices, jw.written());
    st.devices_at = util.nowMs();
    unlock();
    publish();
    return r;
}

/// Sleep up to ms in 250 ms steps; true when woken early.
fn waitFor(ms: i64) bool {
    var waited: i64 = 0;
    while (waited < ms) : (waited += 250) {
        util.sleepMs(250);
        if (wake.swap(false, .acq_rel)) return true;
    }
    return false;
}

pub fn poller() void {
    util.sleepMs(3000);
    var woke = false;
    while (true) {
        var arena: std.heap.ArenaAllocator = .init(util.gpa);
        defer arena.deinit();
        const a = arena.allocator();
        var wait: i64 = 3000;
        const now = util.nowMs();
        lock();
        const backoff = st.backoff_until;
        const devices_at = st.devices_at;
        unlock();
        if (isConnected() and now < watch_until.load(.acquire) and now >= backoff) {
            // a command just ran: give Spotify a moment to apply it before reading back
            if (woke and now < burst_until.load(.acquire)) util.sleepMs(350);
            const p = pollPlayer(a);
            if (util.nowMs() < page_until.load(.acquire) and util.nowMs() - devices_at > 30_000) _ = pollDevices(a) catch {};
            wait = nextWait(p, util.nowMs() < burst_until.load(.acquire));
        }
        woke = waitFor(wait);
    }
}

fn burst() void {
    burst_until.store(util.nowMs() + 3000, .release);
    watch_until.store(@max(watch_until.load(.acquire), util.nowMs() + 10_000), .release);
    wake.store(true, .release);
}

// ---------------------------------------------------------------- REST

pub fn api(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const m = req.method;
    if (s.len == 0 and m == .GET) return respondDoc(req);
    if (s.len == 0) return server.respondError(req, .method_not_allowed, "bad-method", "GET only");
    const sub = s[0];
    if (eq(sub, "callback") and m == .GET) return callback(req, actor);
    if (eq(sub, "config") and (m == .PUT or m == .POST)) return setConfig(req, actor);
    if (eq(sub, "connect") and m == .POST) return connectStart(req);
    if (eq(sub, "account") and m == .DELETE) return disconnect(req, actor);
    if (eq(sub, "watch") and m == .POST) return watchBeat(req);
    if (eq(sub, "player") and m == .POST) return command(req);
    if (eq(sub, "devices") and m == .GET) return devicesNow(req);
    if (eq(sub, "queue") and m == .GET) return queueNow(req);
    if (eq(sub, "search") and m == .GET) return searchNow(req);
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

fn respondDoc(req: *Request) !void {
    var jw: Jw = undefined;
    jw.init(req.a);
    try writeDoc(req.a, &jw);
    return server.respondJson(req, .ok, jw.written());
}

fn notConnected(req: *Request) !void {
    return server.respondError(req, .precondition_failed, "spotify/not-connected", "Connect Spotify first (Settings > Spotify).");
}

fn validClientId(s: []const u8) bool {
    if (s.len < 16 or s.len > 64) return false;
    for (s) |ch| if (!std.ascii.isAlphanumeric(ch)) return false;
    return true;
}

fn validId(s: []const u8) bool {
    if (s.len == 0 or s.len > 128) return false;
    for (s) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_')) return false;
    return true;
}

/// spotify:track:..., spotify:album:..., spotify:playlist:..., spotify:episode:..., spotify:artist:..., spotify:show:...
pub fn validUri(s: []const u8) bool {
    if (!std.mem.startsWith(u8, s, "spotify:") or s.len > 200) return false;
    for (s) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == ':' or ch == '_' or ch == '-')) return false;
    return true;
}

/// PUT /config {clientId}: the owner's Spotify app. Changing it signs the old account out.
fn setConfig(req: *Request, actor: []const u8) !void {
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const raw = std.mem.trim(u8, util.str(v, "clientId") orelse "", " \t\r\n");
    if (raw.len > 0 and !validClientId(raw)) return server.respondError(req, .bad_request, "spotify/bad-client-id", "That does not look like a Spotify client ID (32 letters and digits from the app's dashboard).");
    lock();
    const changed = !(if (st.saved.client_id) |cur| eq(cur, raw) else raw.len == 0);
    if (changed) {
        clearTokensLocked();
        _ = setStr(&st.saved.client_id, if (raw.len > 0) raw else null);
        _ = setStr(&st.err, null);
        _ = setStr(&st.err_code, null);
        saveLocked();
    }
    unlock();
    if (changed) {
        f().store.audit(actor, "spotify.config", null, null, if (raw.len > 0) raw else "(cleared)", util.nowMs());
        publish();
    }
    return respondDoc(req);
}

/// POST /connect -> {url}: start authorization (PKCE). The browser navigates to url.
fn connectStart(req: *Request) !void {
    const a = req.a;
    lock();
    const cid = if (st.saved.client_id) |x| try a.dupe(u8, x) else null;
    unlock();
    const client_id = cid orelse return server.respondError(req, .precondition_failed, "spotify/no-client-id", "Save your Spotify app's client ID first.");
    const verifier = try randomUrlToken(a, 48);
    const state = try randomUrlToken(a, 18);
    const challenge = try challengeOf(a, verifier);
    lock();
    _ = setStr(&st.pending_state, state);
    _ = setStr(&st.pending_verifier, verifier);
    st.pending_at = util.nowMs();
    unlock();
    const q = try form(a, &.{
        .{ "client_id", client_id },
        .{ "response_type", "code" },
        .{ "redirect_uri", try redirectUri(a) },
        .{ "code_challenge_method", "S256" },
        .{ "code_challenge", challenge },
        .{ "state", state },
        .{ "scope", scopes },
    });
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("url", try std.fmt.allocPrint(a, "{s}/authorize?{s}", .{ accounts_base, q }));
    try jw.kStr("redirectUri", try redirectUri(a));
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn connectFailed(req: *Request, code: []const u8, msg: []const u8) !void {
    setError(code, msg);
    publish();
    return server.redirect(req, "/#/spotify");
}

/// GET /callback?code&state (or ?error): finish authorization, then back to #/spotify.
fn callback(req: *Request, actor: []const u8) !void {
    const a = req.a;
    if (util.queryParam(req.query, "error")) |e| {
        const why = try util.urlDecode(a, e);
        return connectFailed(req, "spotify/denied", if (eq(why, "access_denied")) "Spotify sign-in was cancelled." else try std.fmt.allocPrint(a, "Spotify sign-in failed: {s}", .{why}));
    }
    const code = try util.urlDecode(a, util.queryParam(req.query, "code") orelse return connectFailed(req, "spotify/bad-callback", "Spotify sent no authorization code."));
    const state = try util.urlDecode(a, util.queryParam(req.query, "state") orelse "");
    lock();
    const ok_state = st.pending_state != null and util.secretEql(st.pending_state.?, state) and util.nowMs() - st.pending_at < pending_ttl_ms;
    const verifier = if (st.pending_verifier) |x| try a.dupe(u8, x) else null;
    const cid = if (st.saved.client_id) |x| try a.dupe(u8, x) else null;
    if (ok_state) {
        _ = setStr(&st.pending_state, null);
        _ = setStr(&st.pending_verifier, null);
    }
    unlock();
    if (!ok_state or verifier == null or cid == null) return connectFailed(req, "spotify/bad-state", "That Spotify sign-in link is stale or was not started here. Press Connect again.");
    const fb = try form(a, &.{
        .{ "grant_type", "authorization_code" },
        .{ "code", code },
        .{ "redirect_uri", try redirectUri(a) },
        .{ "client_id", cid.? },
        .{ "code_verifier", verifier.? },
    });
    const r = send(a, .POST, accounts_base ++ "/api/token", null, "application/x-www-form-urlencoded", fb) catch |e|
        return connectFailed(req, "spotify/unreachable", try std.fmt.allocPrint(a, "Could not reach Spotify: {t}", .{e}));
    const pv = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch null;
    if (r.status != 200 or util.str(pv, "refresh_token") == null) {
        const kind = util.str(pv, "error") orelse "";
        const why = util.str(pv, "error_description") orelse (if (kind.len > 0) kind else "no token");
        const msg = if (eq(kind, "invalid_client") or std.mem.find(u8, why, "client") != null)
            try std.fmt.allocPrint(a, "Spotify does not recognise that client ID ({s}). Copy it again from the app's dashboard.", .{why})
        else if (std.mem.find(u8, why, "redirect") != null or std.mem.find(u8, why, "Redirect") != null)
            try std.fmt.allocPrint(a, "Spotify rejected the redirect URI ({s}). Add it to the Spotify app exactly as shown in Settings.", .{why})
        else
            try std.fmt.allocPrint(a, "Spotify refused the sign-in (HTTP {d}: {s}).", .{ r.status, why });
        return connectFailed(req, "spotify/token-failed", msg);
    }
    lock();
    applyTokenLocked(pv.?);
    _ = setStr(&st.err, null);
    _ = setStr(&st.err_code, null);
    st.backoff_until = 0;
    saveLocked();
    unlock();
    loadAccount(a);
    f().store.audit(actor, "spotify.connect", null, null, null, util.nowMs());
    publish();
    burst();
    return server.redirect(req, "/#/spotify/connected");
}

/// GET /me -> saved.account {id, name, image, url}.
fn loadAccount(a: Allocator) void {
    const r = apiCall(a, .GET, "/me", null) catch return;
    if (r.status != 200) return;
    const v = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch return;
    var jw: Jw = undefined;
    jw.init(a);
    jw.obj() catch return;
    jw.kOptStr("id", util.str(v, "id")) catch return;
    jw.kOptStr("name", util.str(v, "display_name") orelse util.str(v, "id")) catch return;
    jw.kOptStr("image", pickImage(util.arr(v, "images"), 64)) catch return;
    jw.kOptStr("url", spotifyUrl(v)) catch return;
    jw.end() catch return;
    lock();
    _ = setStr(&st.saved.account, jw.written());
    saveLocked();
    unlock();
}

fn disconnect(req: *Request, actor: []const u8) !void {
    lock();
    clearTokensLocked();
    _ = setStr(&st.err, null);
    _ = setStr(&st.err_code, null);
    saveLocked();
    unlock();
    f().store.audit(actor, "spotify.disconnect", null, null, null, util.nowMs());
    publish();
    return respondDoc(req);
}

/// POST /watch {page?}: a browser is showing the player (page: the full Spotify page,
/// which also wants the device list). Polling stops 45 s after the last beat.
fn watchBeat(req: *Request) !void {
    const v = body(req);
    const now = util.nowMs();
    const prev = watch_until.swap(now + watch_ttl_ms, .acq_rel);
    var kick = prev <= now;
    if (util.boolean(v, "page") orelse false) {
        const prev_page = page_until.swap(now + watch_ttl_ms, .acq_rel);
        if (prev_page <= now) kick = true;
    }
    if (kick) wake.store(true, .release);
    return server.respondJson(req, .ok, "{\"ok\":true}");
}

fn respondUpstream(req: *Request, r: Resp) !void {
    const e = upstreamError(req.a, r);
    const status: std.http.Status = switch (r.status) {
        429 => .too_many_requests,
        403 => .forbidden,
        404 => .conflict,
        else => .bad_gateway,
    };
    return server.respondError(req, status, e.code, e.message);
}

fn respondCallError(req: *Request, e: anyerror) !void {
    return switch (e) {
        error.NotConnected => notConnected(req),
        error.Revoked => server.respondError(req, .unauthorized, "spotify/revoked", "Spotify sign-in expired or was revoked. Connect again."),
        else => server.respondError(req, .bad_gateway, "spotify/unreachable", try std.fmt.allocPrint(req.a, "Spotify unreachable: {t}", .{e})),
    };
}

/// "?device_id=<id>" / "&device_id=<id>" or "".
fn devParam(a: Allocator, dev: ?[]const u8, first: bool) ![]const u8 {
    const d = dev orelse return "";
    return std.fmt.allocPrint(a, "{s}device_id={s}", .{ if (first) "?" else "&", d });
}

/// POST /player {action, ...}: play | pause | next | previous | seek | volume | shuffle |
/// repeat | transfer | queue. Returns {ok:true}; the poller reads the result back.
fn command(req: *Request) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const action = util.str(v, "action") orelse return server.respondError(req, .bad_request, "bad-request", "action required");
    const dev = util.str(v, "deviceId");
    if (dev) |d| if (!validId(d)) return server.respondError(req, .bad_request, "bad-request", "bad deviceId");
    var method: std.http.Method = .PUT;
    var path: []const u8 = undefined;
    var payload: ?[]const u8 = null;
    if (eq(action, "play")) {
        path = try std.fmt.allocPrint(a, "/me/player/play{s}", .{try devParam(a, dev, true)});
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        var any = false;
        if (util.str(v, "contextUri")) |c| {
            if (!validUri(c)) return server.respondError(req, .bad_request, "bad-request", "bad contextUri");
            try jw.kStr("context_uri", c);
            any = true;
        }
        if (util.arr(v, "uris")) |list| {
            try jw.key("uris");
            try jw.arr();
            for (list[0..@min(list.len, 50)]) |u| if (u == .string and validUri(u.string)) try jw.str(u.string);
            try jw.endArr();
            any = true;
        }
        if (util.str(v, "offsetUri")) |o| if (validUri(o)) {
            try jw.key("offset");
            try jw.obj();
            try jw.kStr("uri", o);
            try jw.end();
            any = true;
        };
        if (util.int(v, "positionMs")) |p| {
            try jw.kInt("position_ms", @max(0, p));
            any = true;
        }
        try jw.end();
        if (any) payload = jw.written();
    } else if (eq(action, "pause")) {
        path = try std.fmt.allocPrint(a, "/me/player/pause{s}", .{try devParam(a, dev, true)});
    } else if (eq(action, "next") or eq(action, "previous")) {
        method = .POST;
        path = try std.fmt.allocPrint(a, "/me/player/{s}{s}", .{ action, try devParam(a, dev, true) });
    } else if (eq(action, "seek")) {
        const p = util.int(v, "positionMs") orelse return server.respondError(req, .bad_request, "bad-request", "positionMs required");
        path = try std.fmt.allocPrint(a, "/me/player/seek?position_ms={d}{s}", .{ @max(0, p), try devParam(a, dev, false) });
    } else if (eq(action, "volume")) {
        const p = util.int(v, "percent") orelse return server.respondError(req, .bad_request, "bad-request", "percent required");
        path = try std.fmt.allocPrint(a, "/me/player/volume?volume_percent={d}{s}", .{ @max(0, @min(100, p)), try devParam(a, dev, false) });
    } else if (eq(action, "shuffle")) {
        const on = util.boolean(v, "state") orelse return server.respondError(req, .bad_request, "bad-request", "state (bool) required");
        path = try std.fmt.allocPrint(a, "/me/player/shuffle?state={s}{s}", .{ if (on) "true" else "false", try devParam(a, dev, false) });
    } else if (eq(action, "repeat")) {
        const mode = util.str(v, "state") orelse "off";
        if (!(eq(mode, "off") or eq(mode, "track") or eq(mode, "context"))) return server.respondError(req, .bad_request, "bad-request", "state must be off, track or context");
        path = try std.fmt.allocPrint(a, "/me/player/repeat?state={s}{s}", .{ mode, try devParam(a, dev, false) });
    } else if (eq(action, "transfer")) {
        const d = dev orelse return server.respondError(req, .bad_request, "bad-request", "deviceId required");
        path = "/me/player";
        payload = try std.fmt.allocPrint(a, "{{\"device_ids\":[\"{s}\"],\"play\":{s}}}", .{ d, if (util.boolean(v, "play") orelse true) "true" else "false" });
    } else if (eq(action, "queue")) {
        const u = util.str(v, "uri") orelse return server.respondError(req, .bad_request, "bad-request", "uri required");
        if (!validUri(u)) return server.respondError(req, .bad_request, "bad-request", "bad uri");
        method = .POST;
        path = try std.fmt.allocPrint(a, "/me/player/queue?uri={s}{s}", .{ try enc(a, u), try devParam(a, dev, false) });
    } else return server.respondError(req, .bad_request, "bad-request", "unknown action");

    const r = apiCall(a, method, path, payload) catch |e| return respondCallError(req, e);
    if (r.status >= 200 and r.status < 300) {
        burst();
        if (eq(action, "transfer")) page_until.store(@max(page_until.load(.acquire), util.nowMs() + 5000), .release);
        if (eq(action, "transfer")) {
            lock();
            st.devices_at = 0; // re-read devices with the next poll
            unlock();
        }
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    return respondUpstream(req, r);
}

fn devicesNow(req: *Request) !void {
    const r = pollDevices(req.a) catch |e| return respondCallError(req, e);
    if (r.status != 200) return respondUpstream(req, r);
    return respondDoc(req);
}

/// GET /queue -> {current, queue:[items]} (up to 20; not mirrored).
fn queueNow(req: *Request) !void {
    const a = req.a;
    const r = apiCall(a, .GET, "/me/player/queue", null) catch |e| return respondCallError(req, e);
    if (r.status != 200) return respondUpstream(req, r);
    const v = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch return server.respondError(req, .bad_gateway, "spotify/bad-response", "unexpected queue response");
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("current");
    if (util.field(v, "currently_playing")) |c| (if (c == .object) try writeItem(&jw, c) else try jw.nul()) else try jw.nul();
    try jw.key("queue");
    try jw.arr();
    const q = util.arr(v, "queue") orelse &.{};
    for (q[0..@min(q.len, 20)]) |it| if (it == .object) try writeItem(&jw, it);
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

/// GET /search?q= -> {tracks, albums, playlists} (5 each: Development-mode search caps at 10).
fn searchNow(req: *Request) !void {
    const a = req.a;
    const raw = util.queryParam(req.query, "q") orelse return server.respondError(req, .bad_request, "bad-request", "q required");
    const q = std.mem.trim(u8, try util.urlDecode(a, raw), " \t\r\n");
    if (q.len == 0 or q.len > 200) return server.respondError(req, .bad_request, "bad-request", "query must be 1-200 characters");
    const path = try std.fmt.allocPrint(a, "/search?q={s}&type=track,album,playlist&limit=5", .{try enc(a, q)});
    const r = apiCall(a, .GET, path, null) catch |e| return respondCallError(req, e);
    if (r.status != 200) return respondUpstream(req, r);
    const v = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch return server.respondError(req, .bad_gateway, "spotify/bad-response", "unexpected search response");
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("tracks");
    try jw.arr();
    for (util.arr(util.field(v, "tracks"), "items") orelse &.{}) |it| if (it == .object) try writeItem(&jw, it);
    try jw.endArr();
    inline for (.{ .{ "albums", "album" }, .{ "playlists", "playlist" } }) |kind| {
        try jw.key(kind[0]);
        try jw.arr();
        for (util.arr(util.field(v, kind[0]), "items") orelse &.{}) |it| {
            if (it != .object) continue;
            try jw.obj();
            try jw.kStr("type", kind[1]);
            try jw.kOptStr("uri", util.str(it, "uri"));
            try jw.kOptStr("name", util.str(it, "name"));
            try jw.kOptStr("url", spotifyUrl(it));
            try jw.key("artists");
            try jw.arr();
            if (util.arr(it, "artists")) |ars| {
                for (ars) |ar| if (util.str(ar, "name")) |n| try jw.str(n);
            } else if (util.str(util.field(it, "owner"), "display_name")) |n| try jw.str(n);
            try jw.endArr();
            try jw.kOptStr("image", pickImage(util.arr(it, "images"), 200));
            try jw.end();
        }
        try jw.endArr();
    }
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

// ---------------------------------------------------------------- tests

test "spotify PKCE challenge (S256, base64url without padding)" {
    const a = std.testing.allocator;
    const c = try challengeOf(a, "dBjftJeZ4CVP-mJ92K5RADxV3MiQ3U1G-ZB2Pg_ayIF");
    defer a.free(c);
    try std.testing.expectEqualStrings("07jhOlerfoaupTHKFJqyHIL0CnZ9P_2AceC7-WN-WDA", c);
}

test "spotify form encoding" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const s = try form(a, &.{ .{ "redirect_uri", "https://h.ts.net:8460/api/v1/spotify/callback" }, .{ "scope", "a b" } });
    try std.testing.expectEqualStrings("redirect_uri=https%3A%2F%2Fh.ts.net%3A8460%2Fapi%2Fv1%2Fspotify%2Fcallback&scope=a%20b", s);
    try std.testing.expect(validUri("spotify:track:4uLU6hMCjMI75M1A2tKUQC"));
    try std.testing.expect(!validUri("spotify:track:x&device_id=y"));
    try std.testing.expect(!validUri("https://open.spotify.com/track/x"));
}

test "spotify player compaction" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const raw =
        \\{"device":{"id":"d1","is_active":true,"is_private_session":false,"is_restricted":false,"name":"Kitchen","type":"Speaker","volume_percent":40,"supports_volume":true},
        \\ "shuffle_state":true,"repeat_state":"context","timestamp":1,"context":{"type":"playlist","uri":"spotify:playlist:p","external_urls":{"spotify":"https://open.spotify.com/playlist/p"}},
        \\ "progress_ms":61000,"is_playing":true,"currently_playing_type":"track",
        \\ "actions":{"disallows":{"resuming":true,"skipping_prev":false}},
        \\ "item":{"type":"track","id":"t","uri":"spotify:track:t","name":"Song","duration_ms":200000,"explicit":false,
        \\   "external_urls":{"spotify":"https://open.spotify.com/track/t"},"artists":[{"name":"A"},{"name":"B"}],
        \\   "album":{"name":"Al","uri":"spotify:album:al","images":[{"url":"L","width":640,"height":640},{"url":"M","width":300,"height":300},{"url":"S","width":64,"height":64}]}}}
    ;
    const v = try std.json.parseFromSliceLeaky(Value, a, raw, .{});
    var jw: Jw = undefined;
    jw.init(a);
    try writePlayer(&jw, v, 5);
    const out = try std.json.parseFromSliceLeaky(Value, a, jw.written(), .{});
    try std.testing.expect(util.boolean(out, "isPlaying").?);
    try std.testing.expectEqual(@as(i64, 61000), util.int(out, "progressMs").?);
    try std.testing.expectEqualStrings("context", util.str(out, "repeat").?);
    try std.testing.expectEqualStrings("Kitchen", util.str(util.field(out, "device"), "name").?);
    try std.testing.expectEqual(@as(i64, 40), util.int(util.field(out, "device"), "volume").?);
    const item = util.field(out, "item");
    try std.testing.expectEqualStrings("Song", util.str(item, "name").?);
    try std.testing.expectEqual(@as(usize, 2), util.arr(item, "artists").?.len);
    try std.testing.expectEqualStrings("M", util.str(item, "image").?);
    try std.testing.expectEqualStrings("L", util.str(item, "imageLarge").?);
    try std.testing.expect(util.boolean(util.field(out, "disallows"), "resuming").?);
    try std.testing.expect(util.boolean(util.field(out, "disallows"), "skipping_prev") == null);
}

test "spotify poll pacing" {
    try std.testing.expectEqual(@as(i64, 900), nextWait(.{ .playing = true, .remaining_ms = 60_000 }, true));
    try std.testing.expectEqual(@as(i64, 15_000), nextWait(.{}, false));
    try std.testing.expectEqual(@as(i64, 10_000), nextWait(.{ .playing = true, .remaining_ms = 120_000 }, false));
    try std.testing.expectEqual(@as(i64, 4_800), nextWait(.{ .playing = true, .remaining_ms = 4_000 }, false));
    try std.testing.expectEqual(@as(i64, 1500), nextWait(.{ .playing = true, .remaining_ms = 0 }, false));
}

test "spotify episode compaction" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const raw =
        \\{"type":"episode","id":"e","uri":"spotify:episode:e","name":"Ep 1","duration_ms":3600000,
        \\ "images":[{"url":"E","width":300}],"show":{"name":"The Show","uri":"spotify:show:s"}}
    ;
    const v = try std.json.parseFromSliceLeaky(Value, a, raw, .{});
    var jw: Jw = undefined;
    jw.init(a);
    try writeItem(&jw, v);
    const out = try std.json.parseFromSliceLeaky(Value, a, jw.written(), .{});
    try std.testing.expectEqualStrings("The Show", util.arr(out, "artists").?[0].string);
    try std.testing.expectEqualStrings("The Show", util.str(out, "album").?);
    try std.testing.expectEqualStrings("E", util.str(out, "image").?);
}
