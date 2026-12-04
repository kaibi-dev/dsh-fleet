//! YouTube integration for the fleet UI:
//! - Video & Shorts feeds (Recommended Home, Subscriptions, Watch Later, Liked, History, Search, Shorts sequence)
//! - Rich video/Short metadata (channel, avatar, subscribers, like count & status, description, Up Next)
//! - Comments (read + pagination + post comment) for both Videos and Shorts
//! - Interactive actions: Like / Dislike / Remove like, Subscribe / Unsubscribe, Save to Watch Later
//! - Account sign-in: YouTube session cookies (supports Windows cURL cmd, bash cURL, PowerShell,
//!   Copy-as-fetch, DevTools Request Headers, Cookie-Editor JSON, Netscape cookies.txt, raw Cookie header)
//!   with auto-detected X-Goog-AuthUser + optional Google OAuth 2.0.
//!
//! Secrets live only in fleet.db kv "youtube" and never reach a browser.
const std = @import("std");
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const server = @import("server.zig");
const net = @import("net.zig");
const Fleet = @import("fleet.zig").Fleet;
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;

const kv_key = "youtube";
const yt_origin = "https://www.youtube.com";
const innertube_base = "https://www.youtube.com/youtubei/v1/";
const google_auth_url = "https://accounts.google.com/o/oauth2/v2/auth";
const google_token_url = "https://oauth2.googleapis.com/token";
const yt_api_base = "https://www.googleapis.com/youtube/v3";
pub const oauth_scopes = "https://www.googleapis.com/auth/youtube";
const client_version = "2.20260401.00.00";
const user_agent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
const timeout_s = 18;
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
    cookies: ?[]u8 = null,
    auth_user: ?[]u8 = null,
    page_id: ?[]u8 = null,
    visitor_id: ?[]u8 = null,
    cookie_account: ?[]u8 = null, // JSON {name, handle, image, premium}
    has_premium: bool = false,
    client_id: ?[]u8 = null,
    client_secret: ?[]u8 = null,
    refresh_token: ?[]u8 = null,
    access_token: ?[]u8 = null,
    expires_at: i64 = 0,
    scope: ?[]u8 = null,
    oauth_account: ?[]u8 = null, // JSON {id, name, handle, image, url}
};

const State = struct {
    mu: std.Io.Mutex = .init,
    saved: Saved = .{},
    pending_state: ?[]u8 = null,
    pending_verifier: ?[]u8 = null,
    pending_at: i64 = 0,
    err: ?[]u8 = null,
    err_code: ?[]u8 = null,
    last_doc: ?[]u8 = null,
};

var st: State = .{};
var token_mu: std.Io.Mutex = .init;
var client: std.http.Client = undefined;
var client_ready = false;

fn lock() void {
    st.mu.lockUncancelable(util.io);
}
fn unlock() void {
    st.mu.unlock(util.io);
}

fn setStr(slot: *?[]u8, v: ?[]const u8) bool {
    if (slot.*) |old| {
        if (v) |nv| if (eq(old, nv)) return false;
        util.gpa.free(old);
        slot.* = null;
    } else if (v == null) return false;
    if (v) |nv| slot.* = util.gpa.dupe(u8, nv) catch null;
    return true;
}

pub fn init() void {
    client = .{ .allocator = util.gpa, .io = util.io, .read_buffer_size = 65536 };
    client_ready = true;
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const raw = (f().store.kvGet(a, kv_key) catch null) orelse return;
    const v = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch return;
    lock();
    defer unlock();
    _ = setStr(&st.saved.cookies, util.str(v, "cookies"));
    _ = setStr(&st.saved.auth_user, util.str(v, "authUser"));
    _ = setStr(&st.saved.page_id, util.str(v, "pageId"));
    _ = setStr(&st.saved.visitor_id, util.str(v, "visitorId"));
    st.saved.has_premium = util.boolean(v, "hasPremium") orelse false;
    if (util.field(v, "cookieAccount")) |acc| if (acc == .object) {
        const txt = util.stringify(a, acc) catch null;
        _ = setStr(&st.saved.cookie_account, txt);
    };
    _ = setStr(&st.saved.client_id, util.str(v, "clientId"));
    _ = setStr(&st.saved.client_secret, util.str(v, "clientSecret"));
    _ = setStr(&st.saved.refresh_token, util.str(v, "refreshToken"));
    _ = setStr(&st.saved.access_token, util.str(v, "accessToken"));
    _ = setStr(&st.saved.scope, util.str(v, "scope"));
    st.saved.expires_at = util.int(v, "expiresAt") orelse 0;
    if (util.field(v, "oauthAccount")) |acc| if (acc == .object) {
        const txt = util.stringify(a, acc) catch null;
        _ = setStr(&st.saved.oauth_account, txt);
    };
}

fn saveLocked() void {
    var jw: Jw = undefined;
    jw.init(util.gpa);
    defer jw.deinit();
    jw.obj() catch return;
    jw.kOptStr("cookies", st.saved.cookies) catch return;
    jw.kOptStr("authUser", st.saved.auth_user) catch return;
    jw.kOptStr("pageId", st.saved.page_id) catch return;
    jw.kOptStr("visitorId", st.saved.visitor_id) catch return;
    jw.kBool("hasPremium", st.saved.has_premium) catch return;
    jw.kRaw("cookieAccount", st.saved.cookie_account) catch return;
    jw.kOptStr("clientId", st.saved.client_id) catch return;
    jw.kOptStr("clientSecret", st.saved.client_secret) catch return;
    jw.kOptStr("refreshToken", st.saved.refresh_token) catch return;
    jw.kOptStr("accessToken", st.saved.access_token) catch return;
    jw.kInt("expiresAt", st.saved.expires_at) catch return;
    jw.kOptStr("scope", st.saved.scope) catch return;
    jw.kRaw("oauthAccount", st.saved.oauth_account) catch return;
    jw.end() catch return;
    f().store.kvSet(kv_key, jw.written()) catch |e| std.log.warn("youtube: saving account failed: {t}", .{e});
}

fn clearOauthTokensLocked() void {
    _ = setStr(&st.saved.refresh_token, null);
    _ = setStr(&st.saved.access_token, null);
    _ = setStr(&st.saved.scope, null);
    _ = setStr(&st.saved.oauth_account, null);
    st.saved.expires_at = 0;
}

fn clearCookiesLocked() void {
    _ = setStr(&st.saved.cookies, null);
    _ = setStr(&st.saved.auth_user, null);
    _ = setStr(&st.saved.page_id, null);
    _ = setStr(&st.saved.visitor_id, null);
    _ = setStr(&st.saved.cookie_account, null);
    st.saved.has_premium = false;
}

fn setError(code: ?[]const u8, msg: ?[]const u8) void {
    lock();
    _ = setStr(&st.err, msg);
    _ = setStr(&st.err_code, code);
    unlock();
}

pub fn redirectUri(a: Allocator) ![]u8 {
    const base = std.mem.trimEnd(u8, server.cfg.public_url, "/");
    return std.fmt.allocPrint(a, "{s}/api/v1/youtube/callback", .{base});
}

// ---------------------------------------------------------------- browser document

fn writeDocLocked(a: Allocator, jw: *Jw) !void {
    const cookie_connected = st.saved.cookies != null;
    const oauth_connected = st.saved.refresh_token != null and st.saved.client_id != null;
    const primary_account = st.saved.cookie_account orelse st.saved.oauth_account;
    try jw.obj();
    try jw.kBool("configured", st.saved.client_id != null);
    try jw.kOptStr("clientId", st.saved.client_id);
    try jw.kBool("hasClientSecret", st.saved.client_secret != null);
    try jw.kStr("redirectUri", try redirectUri(a));
    try jw.kBool("connected", cookie_connected or oauth_connected);
    try jw.kBool("cookieConnected", cookie_connected);
    try jw.kBool("oauthConnected", oauth_connected);
    try jw.kStr("authUser", st.saved.auth_user orelse "0");
    try jw.kBool("hasPremium", st.saved.has_premium);
    try jw.kRaw("account", primary_account);
    try jw.kRaw("cookieAccount", st.saved.cookie_account);
    try jw.kRaw("oauthAccount", st.saved.oauth_account);
    try jw.kOptStr("error", st.err);
    try jw.kOptStr("errorCode", st.err_code);
    try jw.end();
}

pub fn writeDoc(a: Allocator, jw: *Jw) !void {
    lock();
    defer unlock();
    try writeDocLocked(a, jw);
}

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
    const msg = std.fmt.allocPrint(a, "{{\"t\":\"youtube\",\"doc\":{s}}}", .{doc}) catch return;
    f().broadcast(msg);
}

// ---------------------------------------------------------------- multi-format cookie & SAPISIDHASH helpers

pub const ParsedCookies = struct {
    header: []u8,
    auth_user: ?[]u8 = null,
    page_id: ?[]u8 = null,
    visitor_id: ?[]u8 = null,
};

/// Unescape Windows cmd.exe "Copy as cURL (cmd)" caret escaping (^", ^&, ^;, ^%, ^^, ^\r\n).
fn unescapeWinCmd(a: Allocator, s: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(a);
    var i: usize = 0;
    while (i < s.len) : (i += 1) {
        if (s[i] == '^' and i + 1 < s.len) {
            const nxt = s[i + 1];
            if (nxt == '\r' and i + 2 < s.len and s[i + 2] == '\n') {
                i += 2;
                try out.append(a, ' ');
                continue;
            }
            if (nxt == '\n') {
                i += 1;
                try out.append(a, ' ');
                continue;
            }
            i += 1;
            try out.append(a, nxt);
            continue;
        }
        try out.append(a, s[i]);
    }
    return out.toOwnedSlice(a);
}

fn parseCookieEditorJson(a: Allocator, trimmed: []const u8) !?[]u8 {
    if (trimmed.len < 2 or trimmed[0] != '[') return null;
    var parsed = std.json.parseFromSlice(Value, a, trimmed, .{ .max_value_len = std.math.maxInt(u32) }) catch return null;
    defer parsed.deinit();
    if (parsed.value != .array) return null;
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(a);
    var count: usize = 0;
    for (parsed.value.array.items) |it| {
        const name = util.str(it, "name") orelse continue;
        const val = util.str(it, "value") orelse continue;
        if (util.str(it, "domain")) |dom| {
            if (std.mem.find(u8, dom, "youtube.com") == null and std.mem.find(u8, dom, "google.com") == null) continue;
        }
        if (name.len == 0) continue;
        if (count > 0) try out.appendSlice(a, "; ");
        try out.appendSlice(a, name);
        try out.append(a, '=');
        try out.appendSlice(a, val);
        count += 1;
    }
    if (count == 0) {
        out.deinit(a);
        return null;
    }
    return try out.toOwnedSlice(a);
}

fn parsePowerShellCookies(a: Allocator, s: []const u8) !?[]u8 {
    if (std.mem.find(u8, s, "System.Net.Cookie") == null and std.mem.find(u8, s, "Invoke-WebRequest") == null) return null;
    var out: std.ArrayList(u8) = .empty;
    errdefer out.deinit(a);
    var count: usize = 0;
    var pos: usize = 0;
    while (std.mem.findPos(u8, s, pos, "System.Net.Cookie(")) |idx| {
        var cur = idx + "System.Net.Cookie(".len;
        const name = readQuotedAt(a, s, cur) orelse {
            pos = cur;
            continue;
        };
        defer a.free(name);
        // advance past comma to value
        const comma = std.mem.findScalarPos(u8, s, cur + name.len, ',') orelse {
            pos = cur;
            continue;
        };
        cur = comma + 1;
        const val = readQuotedAt(a, s, cur) orelse {
            pos = cur;
            continue;
        };
        defer a.free(val);
        if (name.len > 0) {
            if (count > 0) try out.appendSlice(a, "; ");
            try out.appendSlice(a, name);
            try out.append(a, '=');
            try out.appendSlice(a, val);
            count += 1;
        }
        pos = cur + val.len;
    }
    if (count > 0) return try out.toOwnedSlice(a);
    out.deinit(a);
    // Check PowerShell header map: "cookie"="..."
    const markers = [_][]const u8{ "\"cookie\"=", "\"Cookie\"=", "'cookie'=", "'Cookie'=" };
    for (markers) |mk| {
        if (std.mem.find(u8, s, mk)) |idx| {
            if (readQuotedAt(a, s, idx + mk.len)) |v| return v;
        }
    }
    return null;
}

/// Parse ANY browser copy format into a normalized "name=value; ..." cookie header:
/// - Cookie-Editor JSON array ([{name, value, domain}, ...])
/// - Windows Chrome "Copy as cURL (cmd)" (^" escaped)
/// - macOS/Linux "Copy as cURL (bash)" (-b / --cookie / -H 'cookie: ...')
/// - Windows "Copy as PowerShell" (Invoke-WebRequest / System.Net.Cookie)
/// - "Copy as fetch" ("cookie": "...")
/// - Netscape cookies.txt (7 tab-separated columns)
/// - DevTools Request Headers multiline paste (any line starting with cookie:)
/// - Raw Cookie header or "SAPISID=...; SID=..."
pub fn parseCookieInput(a: Allocator, raw_in: []const u8) !ParsedCookies {
    const trimmed = std.mem.trim(u8, raw_in, " \t\r\n");
    if (trimmed.len == 0) return .{ .header = try a.dupe(u8, "") };

    // 1. Cookie-Editor JSON array
    if (try parseCookieEditorJson(a, trimmed)) |hdr| {
        return .{ .header = hdr };
    }

    // 2. PowerShell Invoke-WebRequest / System.Net.Cookie
    if (try parsePowerShellCookies(a, trimmed)) |hdr| {
        return .{ .header = hdr };
    }

    // 3. cURL (bash OR Windows cmd with ^ escapes)
    if (std.mem.startsWith(u8, trimmed, "curl ") or std.mem.startsWith(u8, trimmed, "curl\t") or std.mem.startsWith(u8, trimmed, "curl\n") or std.mem.startsWith(u8, trimmed, "curl\r")) {
        const is_win_cmd = std.mem.find(u8, trimmed, "^\"") != null;
        const cmd = if (is_win_cmd) try unescapeWinCmd(a, trimmed) else trimmed;
        defer if (is_win_cmd) a.free(cmd);
        const auth_user = extractCurlHeader(a, cmd, "x-goog-authuser");
        const page_id = extractCurlHeader(a, cmd, "x-goog-pageid");
        const visitor_id = extractCurlHeader(a, cmd, "x-goog-visitor-id");
        if (extractCurlFlag(a, cmd, "-b") orelse extractCurlFlag(a, cmd, "--cookie") orelse extractCurlHeader(a, cmd, "cookie")) |c| {
            return .{ .header = c, .auth_user = auth_user, .page_id = page_id, .visitor_id = visitor_id };
        }
        return .{ .header = try a.dupe(u8, ""), .auth_user = auth_user, .page_id = page_id, .visitor_id = visitor_id };
    }

    // 4. Copy as fetch ("cookie": "...")
    if (std.mem.find(u8, trimmed, "fetch(") != null or std.mem.find(u8, trimmed, "\"cookie\":") != null or std.mem.find(u8, trimmed, "\"Cookie\":") != null) {
        const markers = [_][]const u8{ "\"cookie\":", "\"Cookie\":", "'cookie':", "'Cookie':" };
        for (markers) |mk| {
            if (std.mem.find(u8, trimmed, mk)) |idx| {
                if (readQuotedAt(a, trimmed, idx + mk.len)) |c| {
                    var au: ?[]u8 = null;
                    if (std.mem.find(u8, trimmed, "\"x-goog-authuser\":")) |ai| {
                        au = readQuotedAt(a, trimmed, ai + "\"x-goog-authuser\":".len);
                    }
                    return .{ .header = c, .auth_user = au };
                }
            }
        }
    }

    // 5. Netscape cookies.txt (tab-separated)
    if (std.mem.findScalar(u8, trimmed, '\t') != null and std.mem.findScalar(u8, trimmed, '\n') != null) {
        var out: std.ArrayList(u8) = .empty;
        errdefer out.deinit(a);
        var lines = std.mem.splitScalar(u8, trimmed, '\n');
        var count: usize = 0;
        while (lines.next()) |line_raw| {
            const line = std.mem.trim(u8, line_raw, " \r");
            if (line.len == 0 or line[0] == '#') continue;
            var cols = std.mem.splitScalar(u8, line, '\t');
            const domain = cols.next() orelse continue;
            _ = cols.next() orelse continue;
            _ = cols.next() orelse continue;
            _ = cols.next() orelse continue;
            _ = cols.next() orelse continue;
            const name = cols.next() orelse continue;
            const val = cols.next() orelse continue;
            if (std.mem.find(u8, domain, "youtube.com") == null and std.mem.find(u8, domain, "google.com") == null) continue;
            if (name.len == 0) continue;
            if (count > 0) try out.appendSlice(a, "; ");
            try out.appendSlice(a, name);
            try out.append(a, '=');
            try out.appendSlice(a, val);
            count += 1;
        }
        if (count > 0) return .{ .header = try out.toOwnedSlice(a) };
        out.deinit(a);
    }

    // 6. Multiline DevTools Request Headers paste (find cookie: line anywhere)
    if (std.mem.findScalar(u8, trimmed, '\n') != null) {
        var found_cookie: ?[]const u8 = null;
        var found_au: ?[]u8 = null;
        var lines = std.mem.splitScalar(u8, trimmed, '\n');
        while (lines.next()) |raw_line| {
            const line = std.mem.trim(u8, raw_line, " \t\r");
            if (line.len >= 7 and std.ascii.eqlIgnoreCase(line[0..7], "cookie:")) {
                found_cookie = std.mem.trim(u8, line[7..], " \t");
            } else if (line.len >= 16 and std.ascii.eqlIgnoreCase(line[0..16], "x-goog-authuser:")) {
                if (found_au) |old| a.free(old);
                found_au = try a.dupe(u8, std.mem.trim(u8, line[16..], " \t"));
            }
        }
        if (found_cookie) |ck| {
            return .{ .header = try a.dupe(u8, ck), .auth_user = found_au };
        }
        if (found_au) |old| a.free(old);
    }

    // 7. Raw Cookie header (optionally prefixed with "Cookie:")
    var s = trimmed;
    if (s.len >= 7 and std.ascii.eqlIgnoreCase(s[0..7], "cookie:")) {
        s = std.mem.trim(u8, s[7..], " \t\r\n");
    }
    var clean: std.ArrayList(u8) = .empty;
    for (s) |ch| {
        if (ch == '\r' or ch == '\n') continue;
        try clean.append(a, ch);
    }
    return .{ .header = try clean.toOwnedSlice(a) };
}

fn readQuotedAt(a: Allocator, s: []const u8, start: usize) ?[]u8 {
    var i = start;
    while (i < s.len and (s[i] == ' ' or s[i] == '\t' or s[i] == '\\' or s[i] == '\r' or s[i] == '\n')) : (i += 1) {}
    if (i >= s.len) return null;
    if (s[i] == '$' and i + 1 < s.len and s[i + 1] == '\'') i += 1;
    const q = s[i];
    if (q == '\'' or q == '"') {
        i += 1;
        var out: std.ArrayList(u8) = .empty;
        while (i < s.len) : (i += 1) {
            if (q == '"' and s[i] == '\\' and i + 1 < s.len) {
                i += 1;
                out.append(a, s[i]) catch {
                    out.deinit(a);
                    return null;
                };
                continue;
            }
            if (s[i] == q) break;
            out.append(a, s[i]) catch {
                out.deinit(a);
                return null;
            };
        }
        return out.toOwnedSlice(a) catch null;
    }
    const beg = i;
    while (i < s.len and s[i] != ' ' and s[i] != '\t' and s[i] != '\r' and s[i] != '\n') : (i += 1) {}
    return a.dupe(u8, s[beg..i]) catch null;
}

fn extractCurlFlag(a: Allocator, cmd: []const u8, flag: []const u8) ?[]u8 {
    var pos: usize = 0;
    while (std.mem.findPos(u8, cmd, pos, flag)) |idx| {
        const prev_ok = idx == 0 or cmd[idx - 1] == ' ' or cmd[idx - 1] == '\t' or cmd[idx - 1] == '\n' or cmd[idx - 1] == '\r';
        const after = idx + flag.len;
        const next_ok = after < cmd.len and (cmd[after] == ' ' or cmd[after] == '\t');
        if (prev_ok and next_ok) {
            if (readQuotedAt(a, cmd, after)) |v| return v;
        }
        pos = after;
    }
    return null;
}

fn extractCurlHeader(a: Allocator, cmd: []const u8, header_name: []const u8) ?[]u8 {
    const flags = [_][]const u8{ "-H", "--header" };
    for (flags) |fl| {
        var pos: usize = 0;
        while (std.mem.findPos(u8, cmd, pos, fl)) |idx| {
            const prev_ok = idx == 0 or cmd[idx - 1] == ' ' or cmd[idx - 1] == '\t' or cmd[idx - 1] == '\n' or cmd[idx - 1] == '\r';
            const after = idx + fl.len;
            const next_ok = after < cmd.len and (cmd[after] == ' ' or cmd[after] == '\t');
            if (prev_ok and next_ok) {
                if (readQuotedAt(a, cmd, after)) |hv| {
                    defer a.free(hv);
                    if (std.mem.findScalar(u8, hv, ':')) |colon| {
                        const k = std.mem.trim(u8, hv[0..colon], " \t");
                        if (std.ascii.eqlIgnoreCase(k, header_name)) {
                            return a.dupe(u8, std.mem.trim(u8, hv[colon + 1 ..], " \t")) catch null;
                        }
                    }
                }
            }
            pos = after;
        }
    }
    return null;
}

pub fn findCookieValue(cookies: []const u8, name: []const u8) ?[]const u8 {
    var it = std.mem.splitScalar(u8, cookies, ';');
    while (it.next()) |pair| {
        const p = std.mem.trim(u8, pair, " \t\r\n");
        const eq_pos = std.mem.findScalar(u8, p, '=') orelse continue;
        const k = std.mem.trim(u8, p[0..eq_pos], " \t");
        if (std.mem.eql(u8, k, name)) {
            return std.mem.trim(u8, p[eq_pos + 1 ..], " \t");
        }
    }
    return null;
}

fn sapisidToken(a: Allocator, scheme: []const u8, ts: i64, sapisid: []const u8) ![]u8 {
    const msg = try std.fmt.allocPrint(a, "{d} {s} {s}", .{ ts, sapisid, yt_origin });
    defer a.free(msg);
    var digest: [20]u8 = undefined;
    std.crypto.hash.Sha1.hash(msg, &digest, .{});
    const hex = std.fmt.bytesToHex(digest, .lower);
    return std.fmt.allocPrint(a, "{s} {d}_{s}", .{ scheme, ts, hex });
}

pub fn buildSapisidAuth(a: Allocator, cookies: []const u8, now_sec: i64) !?[]u8 {
    const s0 = findCookieValue(cookies, "SAPISID") orelse findCookieValue(cookies, "__Secure-3PAPISID") orelse findCookieValue(cookies, "__Secure-1PAPISID");
    const s1 = findCookieValue(cookies, "__Secure-1PAPISID");
    const s3 = findCookieValue(cookies, "__Secure-3PAPISID");
    if (s0 == null and s1 == null and s3 == null) return null;
    var out: std.ArrayList(u8) = .empty;
    if (s0) |v| {
        const tok = try sapisidToken(a, "SAPISIDHASH", now_sec, v);
        defer a.free(tok);
        try out.appendSlice(a, tok);
    }
    if (s1) |v| {
        if (out.items.len > 0) try out.append(a, ' ');
        const tok = try sapisidToken(a, "SAPISID1PHASH", now_sec, v);
        defer a.free(tok);
        try out.appendSlice(a, tok);
    }
    if (s3) |v| {
        if (out.items.len > 0) try out.append(a, ' ');
        const tok = try sapisidToken(a, "SAPISID3PHASH", now_sec, v);
        defer a.free(tok);
        try out.appendSlice(a, tok);
    }
    return try out.toOwnedSlice(a);
}

pub fn validVideoId(s: []const u8) bool {
    if (s.len != 11) return false;
    for (s) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_')) return false;
    return true;
}

pub fn validChannelId(s: []const u8) bool {
    if (s.len < 4 or s.len > 64) return false;
    for (s) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_')) return false;
    return true;
}

// ---------------------------------------------------------------- HTTP

const Resp = struct { status: u16, body: []u8, set_cookies: []const []u8 = &.{} };

fn armTimeouts(req: *std.http.Client.Request) void {
    const conn = req.connection orelse return;
    const fd = conn.stream_reader.stream.socket.handle;
    const tv: std.posix.timeval = .{ .sec = timeout_s, .usec = 0 };
    const bytes = std.mem.asBytes(&tv);
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.RCVTIMEO, bytes) catch {};
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.SNDTIMEO, bytes) catch {};
}

fn httpSend(a: Allocator, method: std.http.Method, url: []const u8, auth: ?[]const u8, ctype: ?[]const u8, payload: ?[]const u8, extra: []const std.http.Header) !Resp {
    if (!client_ready) {
        client = .{ .allocator = util.gpa, .io = util.io, .read_buffer_size = 65536 };
        client_ready = true;
    }
    const uri = try std.Uri.parse(url);
    net.refreshTls(&client);
    var req = try client.request(method, uri, .{
        .headers = .{
            .authorization = if (auth) |x| .{ .override = x } else .omit,
            .user_agent = .{ .override = user_agent },
            .accept_encoding = .{ .override = "identity" },
            .content_type = if (ctype) |x| .{ .override = x } else .omit,
        },
        .extra_headers = extra,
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
    var sc_list: std.ArrayList([]u8) = .empty;
    var hit = resp.head.iterateHeaders();
    while (hit.next()) |h| {
        if (std.ascii.eqlIgnoreCase(h.name, "set-cookie")) {
            const semi = std.mem.findScalar(u8, h.value, ';') orelse h.value.len;
            const pair = std.mem.trim(u8, h.value[0..semi], " \t");
            if (std.mem.findScalar(u8, pair, '=') != null and pair.len > 3) {
                sc_list.append(a, a.dupe(u8, pair) catch continue) catch {};
            }
        }
    }
    var tb: [8192]u8 = undefined;
    const rd = resp.reader(&tb);
    const b = rd.allocRemaining(a, .limited(16 << 20)) catch return error.ReadFailed;
    return .{ .status = status, .body = b, .set_cookies = sc_list.toOwnedSlice(a) catch &.{} };
}

/// Merge Set-Cookie name=value pairs into an existing cookie header string.
pub fn mergeCookies(a: Allocator, existing: []const u8, updates: []const []const u8) ![]u8 {
    if (updates.len == 0) return a.dupe(u8, existing);
    var map: std.StringArrayHashMapUnmanaged([]const u8) = .empty;
    defer map.deinit(a);
    var it = std.mem.splitScalar(u8, existing, ';');
    while (it.next()) |pair| {
        const p = std.mem.trim(u8, pair, " \t\r\n");
        const eqp = std.mem.findScalar(u8, p, '=') orelse continue;
        const k = std.mem.trim(u8, p[0..eqp], " \t");
        const v = std.mem.trim(u8, p[eqp + 1 ..], " \t");
        if (k.len > 0) try map.put(a, k, v);
    }
    var changed = false;
    for (updates) |up| {
        const eqp = std.mem.findScalar(u8, up, '=') orelse continue;
        const k = std.mem.trim(u8, up[0..eqp], " \t");
        const v = std.mem.trim(u8, up[eqp + 1 ..], " \t");
        if (k.len == 0 or v.len == 0) continue;
        if (map.get(k)) |old| {
            if (!eq(old, v)) {
                try map.put(a, k, v);
                changed = true;
            }
        } else {
            try map.put(a, k, v);
            changed = true;
        }
    }
    if (!changed) return a.dupe(u8, existing);
    var out: std.ArrayList(u8) = .empty;
    var mit = map.iterator();
    var idx: usize = 0;
    while (mit.next()) |e| {
        if (idx > 0) try out.appendSlice(a, "; ");
        try out.appendSlice(a, e.key_ptr.*);
        try out.append(a, '=');
        try out.appendSlice(a, e.value_ptr.*);
        idx += 1;
    }
    return out.toOwnedSlice(a);
}

fn persistRotatedCookies(a: Allocator, updates: []const []u8) void {
    if (updates.len == 0) return;
    lock();
    const cur = st.saved.cookies orelse {
        unlock();
        return;
    };
    const merged = mergeCookies(a, cur, updates) catch {
        unlock();
        return;
    };
    const did_change = setStr(&st.saved.cookies, merged);
    if (did_change) saveLocked();
    unlock();
}

fn innertubePost(a: Allocator, endpoint: []const u8, payload_fields_json: []const u8, cookie_override: ?[]const u8, auth_user_override: ?[]const u8) !Value {
    return innertubePostEx(a, endpoint, payload_fields_json, cookie_override, auth_user_override, null, null);
}

fn innertubePostEx(a: Allocator, endpoint: []const u8, payload_fields_json: []const u8, cookie_override: ?[]const u8, auth_user_override: ?[]const u8, page_id_override: ?[]const u8, visitor_id_override: ?[]const u8) !Value {
    const url = try std.fmt.allocPrint(a, "{s}{s}?prettyPrint=false", .{ innertube_base, endpoint });
    var cookies: ?[]u8 = null;
    var auth_user: []const u8 = "0";
    var page_id: ?[]u8 = null;
    var visitor_id: ?[]u8 = null;
    const is_saved = cookie_override == null;
    if (cookie_override) |co| {
        cookies = try a.dupe(u8, co);
        if (auth_user_override) |au| auth_user = au;
        if (page_id_override) |pid| if (pid.len > 0) { page_id = try a.dupe(u8, pid); };
        if (visitor_id_override) |vid| if (vid.len > 0) { visitor_id = try a.dupe(u8, vid); };
    } else {
        lock();
        if (st.saved.cookies) |c| cookies = try a.dupe(u8, c);
        if (st.saved.auth_user) |au| auth_user = try a.dupe(u8, au);
        if (st.saved.page_id) |pid| page_id = try a.dupe(u8, pid);
        if (st.saved.visitor_id) |vid| visitor_id = try a.dupe(u8, vid);
        unlock();
    }

    var extra_buf: [12]std.http.Header = undefined;
    var n_extra: usize = 0;
    extra_buf[n_extra] = .{ .name = "accept", .value = "application/json" };
    n_extra += 1;
    extra_buf[n_extra] = .{ .name = "origin", .value = yt_origin };
    n_extra += 1;
    extra_buf[n_extra] = .{ .name = "x-origin", .value = yt_origin };
    n_extra += 1;
    extra_buf[n_extra] = .{ .name = "x-youtube-client-name", .value = "1" };
    n_extra += 1;
    extra_buf[n_extra] = .{ .name = "x-youtube-client-version", .value = client_version };
    n_extra += 1;
    if (visitor_id) |vid| {
        extra_buf[n_extra] = .{ .name = "x-goog-visitor-id", .value = vid };
        n_extra += 1;
    }

    var auth_hdr: ?[]const u8 = null;
    if (cookies) |ck| {
        if (ck.len > 0) {
            extra_buf[n_extra] = .{ .name = "cookie", .value = ck };
            n_extra += 1;
            extra_buf[n_extra] = .{ .name = "x-goog-authuser", .value = auth_user };
            n_extra += 1;
            extra_buf[n_extra] = .{ .name = "x-youtube-bootstrap-logged-in", .value = "true" };
            n_extra += 1;
            if (page_id) |pid| {
                extra_buf[n_extra] = .{ .name = "x-goog-pageid", .value = pid };
                n_extra += 1;
            }
            const now_s = @divTrunc(util.nowMs(), 1000);
            auth_hdr = try buildSapisidAuth(a, ck, now_s);
        }
    }

    const body_json = if (payload_fields_json.len > 0)
        try std.fmt.allocPrint(a, "{{\"context\":{{\"client\":{{\"clientName\":\"WEB\",\"clientVersion\":\"{s}\",\"hl\":\"en\",\"gl\":\"US\"}}}},{s}}}", .{ client_version, payload_fields_json })
    else
        try std.fmt.allocPrint(a, "{{\"context\":{{\"client\":{{\"clientName\":\"WEB\",\"clientVersion\":\"{s}\",\"hl\":\"en\",\"gl\":\"US\"}}}}}}", .{client_version});

    const r = try httpSend(a, .POST, url, auth_hdr, "application/json", body_json, extra_buf[0..n_extra]);
    if (is_saved and r.set_cookies.len > 0) persistRotatedCookies(a, r.set_cookies);
    if (r.status != 200) return error.UpstreamError;
    return std.json.parseFromSliceLeaky(Value, a, r.body, .{ .max_value_len = std.math.maxInt(u32) }) catch return error.BadJson;
}

// ---------------------------------------------------------------- OAuth helpers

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

fn b64url(a: Allocator, bytes: []const u8) ![]u8 {
    const e = std.base64.url_safe_no_pad.Encoder;
    const out = try a.alloc(u8, e.calcSize(bytes.len));
    _ = e.encode(out, bytes);
    return out;
}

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

fn applyTokenLocked(v: Value) void {
    _ = setStr(&st.saved.access_token, util.str(v, "access_token"));
    if (util.str(v, "refresh_token")) |rt| _ = setStr(&st.saved.refresh_token, rt);
    if (util.str(v, "scope")) |sc| _ = setStr(&st.saved.scope, sc);
    const secs = util.int(v, "expires_in") orelse 3600;
    st.saved.expires_at = util.nowMs() + secs * 1000;
}

fn oauthAccessToken(a: Allocator, force: bool) ![]const u8 {
    token_mu.lockUncancelable(util.io);
    defer token_mu.unlock(util.io);
    lock();
    const cid = if (st.saved.client_id) |x| try a.dupe(u8, x) else null;
    const csec = if (st.saved.client_secret) |x| try a.dupe(u8, x) else null;
    const rt = if (st.saved.refresh_token) |x| try a.dupe(u8, x) else null;
    const at = if (st.saved.access_token) |x| try a.dupe(u8, x) else null;
    const exp = st.saved.expires_at;
    unlock();
    if (cid == null or rt == null) return error.NotConnected;
    if (!force and at != null and exp - 60_000 > util.nowMs()) return at.?;
    var pairs_buf: [5][2][]const u8 = undefined;
    var n: usize = 0;
    pairs_buf[n] = .{ "grant_type", "refresh_token" };
    n += 1;
    pairs_buf[n] = .{ "refresh_token", rt.? };
    n += 1;
    pairs_buf[n] = .{ "client_id", cid.? };
    n += 1;
    if (csec) |sec| {
        pairs_buf[n] = .{ "client_secret", sec };
        n += 1;
    }
    const fb = try form(a, pairs_buf[0..n]);
    const r = try httpSend(a, .POST, google_token_url, null, "application/x-www-form-urlencoded", fb, &.{});
    const pv = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch null;
    if (r.status == 200 and util.str(pv, "access_token") != null) {
        lock();
        applyTokenLocked(pv.?);
        _ = setStr(&st.err, null);
        _ = setStr(&st.err_code, null);
        saveLocked();
        const fresh = try a.dupe(u8, st.saved.access_token.?);
        unlock();
        return fresh;
    }
    if (eq(util.str(pv, "error") orelse "", "invalid_grant")) {
        lock();
        clearOauthTokensLocked();
        _ = setStr(&st.err_code, "youtube/revoked");
        _ = setStr(&st.err, "Google sign-in expired or was revoked. Sign in again.");
        saveLocked();
        unlock();
        publish();
        return error.Revoked;
    }
    return error.RefreshFailed;
}

fn dataApiReq(a: Allocator, method: std.http.Method, path: []const u8, payload: ?[]const u8) !Resp {
    const url = try std.fmt.allocPrint(a, "{s}{s}", .{ yt_api_base, path });
    var tok = try oauthAccessToken(a, false);
    var auth = try std.fmt.allocPrint(a, "Bearer {s}", .{tok});
    const ctype: ?[]const u8 = if (payload != null) "application/json" else null;
    var r = try httpSend(a, method, url, auth, ctype, payload, &.{.{ .name = "accept", .value = "application/json" }});
    if (r.status == 401) {
        tok = try oauthAccessToken(a, true);
        auth = try std.fmt.allocPrint(a, "Bearer {s}", .{tok});
        r = try httpSend(a, method, url, auth, ctype, payload, &.{.{ .name = "accept", .value = "application/json" }});
    }
    return r;
}

fn dataApiGet(a: Allocator, path: []const u8) !Value {
    const r = try dataApiReq(a, .GET, path, null);
    if (r.status != 200) return error.UpstreamError;
    return std.json.parseFromSliceLeaky(Value, a, r.body, .{ .max_value_len = std.math.maxInt(u32) }) catch return error.BadJson;
}

// ---------------------------------------------------------------- InnerTube extraction

pub const VideoItem = struct {
    id: []const u8,
    title: []const u8 = "",
    channel: []const u8 = "",
    views: []const u8 = "",
    published: []const u8 = "",
    duration: []const u8 = "",
    thumbnail: []const u8 = "",
    is_short: bool = false,
};

pub const CommentItem = struct {
    id: []const u8,
    author: []const u8 = "",
    avatar: []const u8 = "",
    text: []const u8 = "",
    published: []const u8 = "",
    likes: []const u8 = "",
    replies: []const u8 = "",
    is_creator: bool = false,
    is_verified: bool = false,
    hearted: bool = false,
};

fn textOf(a: Allocator, v: ?Value) []const u8 {
    const x = v orelse return "";
    if (x == .string) return x.string;
    if (x != .object) return "";
    if (util.str(x, "simpleText")) |s| return s;
    if (util.str(x, "content")) |s| return s;
    if (util.arr(x, "runs")) |runs| {
        if (runs.len == 0) return "";
        if (runs.len == 1) return util.str(runs[0], "text") orelse "";
        var out: std.ArrayList(u8) = .empty;
        for (runs) |r| {
            if (util.str(r, "text")) |t| out.appendSlice(a, t) catch {};
        }
        return out.toOwnedSlice(a) catch "";
    }
    return "";
}

fn bestThumb(v: ?Value, id: []const u8, a: Allocator) []const u8 {
    const arr_opt = util.arr(v, "thumbnails") orelse util.arr(v, "sources");
    if (arr_opt) |list| {
        if (list.len > 0) {
            if (util.str(list[list.len - 1], "url")) |u| {
                if (std.mem.startsWith(u8, u, "//")) return std.fmt.allocPrint(a, "https:{s}", .{u}) catch u;
                return u;
            }
        }
    }
    return std.fmt.allocPrint(a, "https://i.ytimg.com/vi/{s}/hqdefault.jpg", .{id}) catch "";
}

fn isShortDurationOrEndpoint(v: Value, dur: []const u8) bool {
    if (util.field(util.field(v, "navigationEndpoint"), "reelWatchEndpoint") != null) return true;
    if (std.ascii.eqlIgnoreCase(dur, "SHORTS")) return true;
    return false;
}

const Collector = struct {
    a: Allocator,
    items: std.ArrayList(VideoItem) = .empty,
    seen: std.StringHashMapUnmanaged(void) = .empty,
    continuation: ?[]const u8 = null,
    limit: usize = 48,

    fn add(self: *Collector, it: VideoItem) void {
        if (!validVideoId(it.id)) return;
        if (self.items.items.len >= self.limit) return;
        if (self.seen.contains(it.id)) return;
        self.seen.put(self.a, it.id, {}) catch return;
        self.items.append(self.a, it) catch {};
    }

    fn walk(self: *Collector, v: Value, depth: usize) void {
        if (depth > 22) return;
        switch (v) {
            .array => |arr| {
                for (arr.items) |el| self.walk(el, depth + 1);
            },
            .object => |obj| {
                if (self.continuation == null) {
                    if (obj.get("continuationCommand")) |cc| {
                        if (util.str(cc, "token")) |tok| if (tok.len > 0) {
                            self.continuation = tok;
                        };
                    } else if (obj.get("nextContinuationData")) |ncd| {
                        if (util.str(ncd, "continuation")) |tok| if (tok.len > 0) {
                            self.continuation = tok;
                        };
                    }
                }

                const vid_keys = [_][]const u8{ "videoRenderer", "compactVideoRenderer", "gridVideoRenderer", "playlistVideoRenderer", "videoWithContextRenderer" };
                for (vid_keys) |k| {
                    if (obj.get(k)) |vr| {
                        self.extractVideoRenderer(vr);
                        return;
                    }
                }

                if (obj.get("shortsLockupViewModel")) |sl| {
                    self.extractShortsLockup(sl);
                    return;
                }

                if (obj.get("reelItemRenderer")) |ri| {
                    if (util.str(ri, "videoId")) |id| {
                        self.add(.{
                            .id = id,
                            .title = textOf(self.a, util.field(ri, "headline")),
                            .views = textOf(self.a, util.field(ri, "viewCountText")),
                            .thumbnail = bestThumb(util.field(ri, "thumbnail"), id, self.a),
                            .is_short = true,
                        });
                    }
                    return;
                }

                if (obj.get("lockupViewModel")) |lvm| {
                    self.extractLockupViewModel(lvm);
                    return;
                }

                if (obj.get("reelWatchEndpoint")) |rwe| {
                    if (util.str(rwe, "videoId")) |id| {
                        const ov = util.field(util.field(rwe, "overlay"), "reelPlayerOverlayRenderer");
                        const hdr = util.field(util.field(ov, "reelPlayerHeaderSupportedRenderers"), "reelPlayerHeaderRenderer");
                        const title = textOf(self.a, util.field(hdr, "reelTitleText"));
                        const ch = textOf(self.a, util.field(hdr, "channelTitleText"));
                        const a11y = util.str(util.field(util.field(hdr, "accessibility"), "accessibilityData"), "label") orelse "";
                        self.add(.{
                            .id = id,
                            .title = if (title.len > 0) title else a11y,
                            .channel = ch,
                            .thumbnail = bestThumb(util.field(rwe, "thumbnail"), id, self.a),
                            .is_short = true,
                        });
                    }
                    return;
                }

                var it = obj.iterator();
                while (it.next()) |entry| {
                    const k = entry.key_ptr.*;
                    if (eq(k, "responseContext") or eq(k, "frameworkUpdates") or eq(k, "topbar") or eq(k, "trackingParams")) continue;
                    self.walk(entry.value_ptr.*, depth + 1);
                }
            },
            else => {},
        }
    }

    fn extractVideoRenderer(self: *Collector, vr: Value) void {
        const id = util.str(vr, "videoId") orelse return;
        const dur = textOf(self.a, util.field(vr, "lengthText"));
        const ch = blk: {
            const o = textOf(self.a, util.field(vr, "ownerText"));
            if (o.len > 0) break :blk o;
            const lb = textOf(self.a, util.field(vr, "longBylineText"));
            if (lb.len > 0) break :blk lb;
            break :blk textOf(self.a, util.field(vr, "shortBylineText"));
        };
        const views = blk: {
            const sv = textOf(self.a, util.field(vr, "shortViewCountText"));
            if (sv.len > 0) break :blk sv;
            break :blk textOf(self.a, util.field(vr, "viewCountText"));
        };
        self.add(.{
            .id = id,
            .title = textOf(self.a, util.field(vr, "title")),
            .channel = ch,
            .views = views,
            .published = textOf(self.a, util.field(vr, "publishedTimeText")),
            .duration = dur,
            .thumbnail = bestThumb(util.field(vr, "thumbnail"), id, self.a),
            .is_short = isShortDurationOrEndpoint(vr, dur),
        });
    }

    fn extractShortsLockup(self: *Collector, sl: Value) void {
        const rwe = util.field(util.field(util.field(sl, "onTap"), "innertubeCommand"), "reelWatchEndpoint");
        const id = util.str(rwe, "videoId") orelse return;
        const om = util.field(sl, "overlayMetadata");
        const title = textOf(self.a, util.field(om, "primaryText"));
        const views = textOf(self.a, util.field(om, "secondaryText"));
        const tvm = util.field(util.field(sl, "thumbnailViewModel"), "image");
        const thumb = if (tvm != null) bestThumb(tvm, id, self.a) else bestThumb(util.field(rwe, "thumbnail"), id, self.a);
        self.add(.{
            .id = id,
            .title = if (title.len > 0) title else (util.str(sl, "accessibilityText") orelse ""),
            .views = views,
            .thumbnail = thumb,
            .is_short = true,
        });
    }

    fn extractLockupViewModel(self: *Collector, lvm: Value) void {
        const id = util.str(lvm, "contentId") orelse return;
        if (!validVideoId(id)) return;
        if (util.str(lvm, "contentType")) |ct| {
            if (!std.mem.eql(u8, ct, "LOCKUP_CONTENT_TYPE_VIDEO") and !std.mem.eql(u8, ct, "LOCKUP_CONTENT_TYPE_SHORT")) return;
        }
        const meta = util.field(util.field(lvm, "metadata"), "lockupMetadataViewModel");
        const title = textOf(self.a, util.field(meta, "title"));
        var ch: []const u8 = "";
        var views: []const u8 = "";
        var published: []const u8 = "";
        if (util.arr(util.field(util.field(meta, "metadata"), "contentMetadataViewModel"), "metadataRows")) |rows| {
            if (rows.len > 0) {
                if (util.arr(rows[0], "metadataParts")) |parts| {
                    if (parts.len > 0) ch = textOf(self.a, util.field(parts[0], "text"));
                }
            }
            if (rows.len > 1) {
                if (util.arr(rows[1], "metadataParts")) |parts| {
                    if (parts.len > 0) views = textOf(self.a, util.field(parts[0], "text"));
                    if (parts.len > 1) published = textOf(self.a, util.field(parts[1], "text"));
                }
            }
        }
        var dur: []const u8 = "";
        const tvm = util.field(util.field(lvm, "contentImage"), "thumbnailViewModel");
        if (util.arr(tvm, "overlays")) |ovs| {
            for (ovs) |ov| {
                const badges = util.arr(util.field(ov, "thumbnailBottomOverlayViewModel"), "badges") orelse continue;
                for (badges) |b| {
                    if (util.str(util.field(b, "thumbnailBadgeViewModel"), "text")) |t| {
                        dur = t;
                        break;
                    }
                }
            }
        }
        const is_short = eq(util.str(lvm, "contentType") orelse "", "LOCKUP_CONTENT_TYPE_SHORT") or std.ascii.eqlIgnoreCase(dur, "SHORTS");
        self.add(.{
            .id = id,
            .title = title,
            .channel = ch,
            .views = views,
            .published = published,
            .duration = dur,
            .thumbnail = bestThumb(util.field(tvm, "image"), id, self.a),
            .is_short = is_short,
        });
    }
};

pub const ChipItem = struct {
    label: []const u8,
    token: []const u8 = "",
};

const ChipCollector = struct {
    a: Allocator,
    items: std.ArrayList(ChipItem) = .empty,
    seen: std.StringHashMapUnmanaged(void) = .empty,

    fn walk(self: *ChipCollector, v: Value, depth: usize) void {
        if (depth > 16 or self.items.items.len >= 24) return;
        switch (v) {
            .array => |arr| for (arr.items) |el| self.walk(el, depth + 1),
            .object => |obj| {
                if (obj.get("chipCloudChipRenderer")) |c| {
                    const label = std.mem.trim(u8, textOf(self.a, util.field(c, "text")), " \t\r\n");
                    const tok = util.str(util.field(util.field(c, "navigationEndpoint"), "continuationCommand"), "token") orelse "";
                    if (label.len > 0 and !self.seen.contains(label)) {
                        self.seen.put(self.a, label, {}) catch {};
                        self.items.append(self.a, .{ .label = label, .token = tok }) catch {};
                    }
                    return;
                }
                var it = obj.iterator();
                while (it.next()) |e| {
                    if (eq(e.key_ptr.*, "responseContext") or eq(e.key_ptr.*, "frameworkUpdates") or eq(e.key_ptr.*, "topbar")) continue;
                    self.walk(e.value_ptr.*, depth + 1);
                }
            },
            else => {},
        }
    }
};

fn isResponseLoggedOut(v: Value) bool {
    const rc = util.field(util.field(v, "responseContext"), "mainAppWebResponseContext");
    return util.boolean(rc, "loggedOut") orelse false;
}

fn writeVideoItem(jw: *Jw, it: VideoItem) !void {
    try jw.obj();
    try jw.kStr("id", it.id);
    try jw.kStr("title", it.title);
    try jw.kStr("channel", it.channel);
    try jw.kStr("views", it.views);
    try jw.kStr("published", it.published);
    try jw.kStr("duration", it.duration);
    try jw.kStr("thumbnail", it.thumbnail);
    try jw.kBool("isShort", it.is_short);
    try jw.end();
}

fn writeCommentItem(jw: *Jw, it: CommentItem) !void {
    try jw.obj();
    try jw.kStr("id", it.id);
    try jw.kStr("author", it.author);
    try jw.kStr("avatar", it.avatar);
    try jw.kStr("text", it.text);
    try jw.kStr("published", it.published);
    try jw.kStr("likes", it.likes);
    try jw.kStr("replies", it.replies);
    try jw.kBool("isCreator", it.is_creator);
    try jw.kBool("isVerified", it.is_verified);
    try jw.kBool("hearted", it.hearted);
    try jw.end();
}

// ---------------------------------------------------------------- account verification

fn findAccountInMenu(a: Allocator, v: Value, depth: usize, out_name: *?[]const u8, out_handle: *?[]const u8, out_img: *?[]const u8, out_premium: *bool) void {
    if (depth > 22) return;
    switch (v) {
        .array => |arr| for (arr.items) |el| findAccountInMenu(a, el, depth + 1, out_name, out_handle, out_img, out_premium),
        .object => |obj| {
            const hdr_keys = [_][]const u8{ "activeAccountHeaderRenderer", "googleAccountHeaderRenderer" };
            for (hdr_keys) |hk| {
                if (obj.get(hk)) |hdr| {
                    const nm = textOf(a, util.field(hdr, "accountName"));
                    if (nm.len > 0) out_name.* = nm;
                    const hd = textOf(a, util.field(hdr, "channelHandle"));
                    if (hd.len > 0) out_handle.* = hd;
                    const em = textOf(a, util.field(hdr, "email"));
                    if (out_handle.* == null and em.len > 0) out_handle.* = em;
                    if (util.arr(util.field(hdr, "accountPhoto"), "thumbnails")) |ts| {
                        if (ts.len > 0) out_img.* = util.str(ts[ts.len - 1], "url");
                    }
                }
            }
            if (obj.get("topbarMenuButtonRenderer")) |tb| {
                if (util.arr(util.field(tb, "avatar"), "thumbnails")) |ts| {
                    if (ts.len > 0 and out_img.* == null) out_img.* = util.str(ts[ts.len - 1], "url");
                }
            }
            if (obj.get("iconType")) |it_val| {
                if (it_val == .string and std.mem.find(u8, it_val.string, "PREMIUM") != null) {
                    out_premium.* = true;
                }
            }
            var it = obj.iterator();
            while (it.next()) |e| {
                if (e.value_ptr.* == .string) {
                    const s = e.value_ptr.string;
                    if (std.mem.find(u8, s, "YouTube Premium") != null or std.mem.find(u8, s, "Premium benefits") != null or std.mem.find(u8, s, "YOUTUBE_PREMIUM") != null) {
                        out_premium.* = true;
                    }
                } else {
                    findAccountInMenu(a, e.value_ptr.*, depth + 1, out_name, out_handle, out_img, out_premium);
                }
            }
        },
        else => {},
    }
}

fn fetchCookieAccountOnce(a: Allocator, cookies: []const u8, auth_user: []const u8, page_id: ?[]const u8, visitor_id: ?[]const u8) !struct { json: []u8, signed_in: bool, premium: bool } {
    var name: ?[]const u8 = null;
    var handle: ?[]const u8 = null;
    var img: ?[]const u8 = null;
    var premium = false;
    var logged_in = false;

    if (innertubePostEx(a, "account/account_menu", "", cookies, auth_user, page_id, visitor_id)) |v| {
        const ctx_rc = util.field(util.field(v, "responseContext"), "mainAppWebResponseContext");
        if (util.boolean(ctx_rc, "loggedOut")) |lo| if (!lo) {
            logged_in = true;
        };
        findAccountInMenu(a, v, 0, &name, &handle, &img, &premium);
    } else |_| {}

    if (name != null or handle != null) logged_in = true;

    // Also inspect FEwhat_to_watch topbar for Premium logo & loggedOut flag
    if (!logged_in or !premium or img == null) {
        if (innertubePostEx(a, "browse", "\"browseId\":\"FEwhat_to_watch\"", cookies, auth_user, page_id, visitor_id)) |home| {
            const ctx_rc = util.field(util.field(home, "responseContext"), "mainAppWebResponseContext");
            if (util.boolean(ctx_rc, "loggedOut")) |lo| if (!lo) {
                logged_in = true;
            };
            if (util.field(home, "topbar")) |tb| {
                findAccountInMenu(a, tb, 0, &name, &handle, &img, &premium);
                const raw_tb = util.stringify(a, tb) catch "";
                if (std.mem.find(u8, raw_tb, "YOUTUBE_PREMIUM") != null or std.mem.find(u8, raw_tb, "YouTube Premium") != null) {
                    premium = true;
                }
            }
        } else |_| {}
    }

    if (!logged_in) {
        return .{ .json = try a.dupe(u8, "null"), .signed_in = false, .premium = false };
    }
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("name", name orelse handle orelse "YouTube Account");
    try jw.kOptStr("handle", handle);
    try jw.kOptStr("image", img);
    try jw.kBool("premium", premium);
    try jw.end();
    return .{ .json = try a.dupe(u8, jw.written()), .signed_in = true, .premium = premium };
}

fn loadOauthAccount(a: Allocator) void {
    const v = dataApiGet(a, "/channels?part=snippet&mine=true") catch return;
    const items = util.arr(v, "items") orelse return;
    if (items.len == 0) return;
    const ch = items[0];
    const sn = util.field(ch, "snippet");
    const thumbs = util.field(sn, "thumbnails");
    const img = util.str(util.field(thumbs, "default"), "url") orelse util.str(util.field(thumbs, "medium"), "url");
    const handle = util.str(sn, "customUrl");
    const id = util.str(ch, "id");
    var jw: Jw = undefined;
    jw.init(a);
    jw.obj() catch return;
    jw.kOptStr("id", id) catch return;
    jw.kOptStr("name", util.str(sn, "title") orelse handle orelse id) catch return;
    jw.kOptStr("handle", handle) catch return;
    jw.kOptStr("image", img) catch return;
    if (id) |cid| {
        const u = std.fmt.allocPrint(a, "https://www.youtube.com/channel/{s}", .{cid}) catch null;
        jw.kOptStr("url", u) catch return;
    }
    jw.end() catch return;
    lock();
    _ = setStr(&st.saved.oauth_account, jw.written());
    saveLocked();
    unlock();
}

// ---------------------------------------------------------------- REST router

pub fn api(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const m = req.method;
    if (s.len == 0 and m == .GET) return respondDoc(req);
    if (s.len == 0) return server.respondError(req, .method_not_allowed, "bad-method", "GET only");
    const sub = s[0];
    if (eq(sub, "callback") and m == .GET) return callback(req, actor);
    if (eq(sub, "config") and (m == .PUT or m == .POST)) return setConfig(req, actor);
    if (eq(sub, "connect") and m == .POST) return connectStart(req);
    if (eq(sub, "session") and m == .POST) return setSession(req, actor);
    if (eq(sub, "session") and m == .DELETE) return clearSession(req, actor);
    if (eq(sub, "account") and m == .DELETE) return disconnect(req, actor);
    if (eq(sub, "categories") and m == .GET) return getCategories(req);
    if (eq(sub, "feed") and m == .GET) return getFeed(req);
    if (eq(sub, "search") and m == .GET) return getSearch(req);
    if (eq(sub, "shorts") and m == .GET) return getShorts(req);
    if (eq(sub, "video") and m == .GET) return getVideo(req);
    if (eq(sub, "comments") and m == .GET) return getComments(req);
    if (eq(sub, "comment") and m == .POST) return postComment(req, actor);
    if (eq(sub, "rate") and m == .POST) return postRate(req, actor);
    if (eq(sub, "subscribe") and m == .POST) return postSubscribe(req, actor);
    if (eq(sub, "watch-later") and m == .POST) return postWatchLater(req, actor);
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

fn respondDoc(req: *Request) !void {
    var jw: Jw = undefined;
    jw.init(req.a);
    try writeDoc(req.a, &jw);
    return server.respondJson(req, .ok, jw.written());
}

fn setConfig(req: *Request, actor: []const u8) !void {
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const cid = std.mem.trim(u8, util.str(v, "clientId") orelse "", " \t\r\n");
    const has_sec_field = util.field(v, "clientSecret") != null;
    const csec = std.mem.trim(u8, util.str(v, "clientSecret") orelse "", " \t\r\n");
    lock();
    const cid_changed = !(if (st.saved.client_id) |cur| eq(cur, cid) else cid.len == 0);
    if (cid_changed) {
        clearOauthTokensLocked();
        _ = setStr(&st.saved.client_id, if (cid.len > 0) cid else null);
    }
    if (has_sec_field) {
        _ = setStr(&st.saved.client_secret, if (csec.len > 0) csec else null);
    }
    _ = setStr(&st.err, null);
    _ = setStr(&st.err_code, null);
    saveLocked();
    unlock();
    f().store.audit(actor, "youtube.config", null, null, if (cid.len > 0) cid else "(cleared)", util.nowMs());
    publish();
    return respondDoc(req);
}

fn connectStart(req: *Request) !void {
    const a = req.a;
    lock();
    const cid = if (st.saved.client_id) |x| try a.dupe(u8, x) else null;
    unlock();
    const client_id = cid orelse return server.respondError(req, .precondition_failed, "youtube/no-client-id", "Save your Google OAuth Client ID first (Settings > YouTube).");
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
        .{ "scope", oauth_scopes },
        .{ "access_type", "offline" },
        .{ "prompt", "consent" },
    });
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("url", try std.fmt.allocPrint(a, "{s}?{s}", .{ google_auth_url, q }));
    try jw.kStr("redirectUri", try redirectUri(a));
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn connectFailed(req: *Request, code: []const u8, msg: []const u8) !void {
    setError(code, msg);
    publish();
    return server.redirect(req, "/#/settings/youtube");
}

fn callback(req: *Request, actor: []const u8) !void {
    const a = req.a;
    if (util.queryParam(req.query, "error")) |e| {
        const why = try util.urlDecode(a, e);
        return connectFailed(req, "youtube/denied", if (eq(why, "access_denied")) "Google sign-in was cancelled." else try std.fmt.allocPrint(a, "Google sign-in failed: {s}", .{why}));
    }
    const code = try util.urlDecode(a, util.queryParam(req.query, "code") orelse return connectFailed(req, "youtube/bad-callback", "Google sent no authorization code."));
    const state = try util.urlDecode(a, util.queryParam(req.query, "state") orelse "");
    lock();
    const ok_state = st.pending_state != null and util.secretEql(st.pending_state.?, state) and util.nowMs() - st.pending_at < pending_ttl_ms;
    const verifier = if (st.pending_verifier) |x| try a.dupe(u8, x) else null;
    const cid = if (st.saved.client_id) |x| try a.dupe(u8, x) else null;
    const csec = if (st.saved.client_secret) |x| try a.dupe(u8, x) else null;
    if (ok_state) {
        _ = setStr(&st.pending_state, null);
        _ = setStr(&st.pending_verifier, null);
    }
    unlock();
    if (!ok_state or verifier == null or cid == null) return connectFailed(req, "youtube/bad-state", "That Google sign-in link is stale or was not started here. Press Sign in again.");

    var pairs_buf: [6][2][]const u8 = undefined;
    var n: usize = 0;
    pairs_buf[n] = .{ "grant_type", "authorization_code" };
    n += 1;
    pairs_buf[n] = .{ "code", code };
    n += 1;
    pairs_buf[n] = .{ "redirect_uri", try redirectUri(a) };
    n += 1;
    pairs_buf[n] = .{ "client_id", cid.? };
    n += 1;
    pairs_buf[n] = .{ "code_verifier", verifier.? };
    n += 1;
    if (csec) |sec| {
        pairs_buf[n] = .{ "client_secret", sec };
        n += 1;
    }
    const fb = try form(a, pairs_buf[0..n]);
    const r = httpSend(a, .POST, google_token_url, null, "application/x-www-form-urlencoded", fb, &.{}) catch |e|
        return connectFailed(req, "youtube/unreachable", try std.fmt.allocPrint(a, "Could not reach Google: {t}", .{e}));
    const pv = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch null;
    if (r.status != 200 or util.str(pv, "access_token") == null) {
        const why = util.str(pv, "error_description") orelse util.str(pv, "error") orelse "no token";
        return connectFailed(req, "youtube/token-failed", try std.fmt.allocPrint(a, "Google refused the sign-in (HTTP {d}: {s}).", .{ r.status, why }));
    }
    lock();
    applyTokenLocked(pv.?);
    _ = setStr(&st.err, null);
    _ = setStr(&st.err_code, null);
    saveLocked();
    unlock();
    loadOauthAccount(a);
    f().store.audit(actor, "youtube.oauth.connect", null, null, null, util.nowMs());
    publish();
    return server.redirect(req, "/#/youtube/connected");
}

/// POST /session {raw, authUser?}: parse cookies from ANY format, auto-probe authUser 0/1/2, verify live, save.
fn setSession(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const raw = util.str(v, "raw") orelse return server.respondError(req, .bad_request, "bad-request", "Paste your YouTube cookies, Copy as cURL, PowerShell, fetch, or Cookie-Editor JSON.");
    const parsed = try parseCookieInput(a, raw);
    if (parsed.header.len == 0) {
        return server.respondError(req, .bad_request, "youtube/no-cookies", "No YouTube cookies found in what you pasted. In DevTools Network on youtube.com, right-click a request → Copy as cURL (cmd or bash), Copy as PowerShell, or export with Cookie-Editor.");
    }
    const has_sapisid = findCookieValue(parsed.header, "SAPISID") != null or findCookieValue(parsed.header, "__Secure-3PAPISID") != null or findCookieValue(parsed.header, "__Secure-1PAPISID") != null;
    if (!has_sapisid) {
        return server.respondError(req, .bad_request, "youtube/missing-sapisid", "Missing SAPISID / __Secure-3PAPISID cookie. Make sure you are signed into youtube.com before copying.");
    }
    const has_httponly_sid = findCookieValue(parsed.header, "SID") != null or findCookieValue(parsed.header, "HSID") != null or findCookieValue(parsed.header, "SSID") != null or findCookieValue(parsed.header, "__Secure-3PSID") != null or findCookieValue(parsed.header, "__Secure-1PSID") != null;
    if (!has_httponly_sid) {
        return server.respondError(req, .bad_request, "youtube/missing-sid", "Missing HttpOnly session cookies (SID / __Secure-3PSID). Copying document.cookie omits them — use DevTools → Network → right-click a youtube.com request → Copy as cURL (or Cookie-Editor export).");
    }

    const req_au = std.mem.trim(u8, util.str(v, "authUser") orelse parsed.auth_user orelse "", " \t\r\n");
    var tried_au: []const u8 = if (req_au.len > 0) req_au else "0";
    var acc = fetchCookieAccountOnce(a, parsed.header, tried_au, parsed.page_id, parsed.visitor_id) catch |e| {
        return server.respondError(req, .bad_gateway, "youtube/verify-failed", try std.fmt.allocPrint(a, "Could not verify YouTube session: {t}", .{e}));
    };
    // If authUser wasn't explicitly pinned and slot 0 wasn't signed in, auto-probe slots 1 and 2
    if (!acc.signed_in and req_au.len == 0) {
        const fallbacks = [_][]const u8{ "1", "2" };
        for (fallbacks) |cand| {
            const next_acc = fetchCookieAccountOnce(a, parsed.header, cand, parsed.page_id, parsed.visitor_id) catch continue;
            if (next_acc.signed_in) {
                acc = next_acc;
                tried_au = cand;
                break;
            }
        }
    }
    if (!acc.signed_in) {
        return server.respondError(req, .unauthorized, "youtube/not-signed-in", "YouTube did not accept those cookies as a signed-in session (they may be expired or from a logged-out request — try refreshing youtube.com and copying a fresh browse or next request as cURL).");
    }

    lock();
    _ = setStr(&st.saved.cookies, parsed.header);
    _ = setStr(&st.saved.auth_user, tried_au);
    _ = setStr(&st.saved.page_id, parsed.page_id);
    _ = setStr(&st.saved.visitor_id, parsed.visitor_id);
    _ = setStr(&st.saved.cookie_account, acc.json);
    st.saved.has_premium = acc.premium;
    _ = setStr(&st.err, null);
    _ = setStr(&st.err_code, null);
    saveLocked();
    unlock();
    f().store.audit(actor, "youtube.session.connect", null, null, null, util.nowMs());
    publish();
    return respondDoc(req);
}

fn clearSession(req: *Request, actor: []const u8) !void {
    lock();
    clearCookiesLocked();
    _ = setStr(&st.err, null);
    _ = setStr(&st.err_code, null);
    saveLocked();
    unlock();
    f().store.audit(actor, "youtube.session.disconnect", null, null, null, util.nowMs());
    publish();
    return respondDoc(req);
}

fn disconnect(req: *Request, actor: []const u8) !void {
    const all = eq(util.queryParam(req.query, "all") orelse "", "1");
    lock();
    clearOauthTokensLocked();
    if (all) clearCookiesLocked();
    _ = setStr(&st.err, null);
    _ = setStr(&st.err_code, null);
    saveLocked();
    unlock();
    f().store.audit(actor, "youtube.disconnect", null, null, if (all) "all" else "oauth", util.nowMs());
    publish();
    return respondDoc(req);
}

// ---------------------------------------------------------------- Feeds, Search, Shorts

fn getCategories(req: *Request) !void {
    const a = req.a;
    lock();
    const has_cookies = st.saved.cookies != null;
    unlock();

    var chips: ChipCollector = .{ .a = a };
    var session_expired = false;
    if (innertubePost(a, "browse", "\"browseId\":\"FEwhat_to_watch\"", null, null)) |home| {
        if (has_cookies and isResponseLoggedOut(home)) session_expired = true;
        chips.walk(home, 0);
    } else |_| {}

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kBool("sessionExpired", session_expired);
    try jw.kBool("personalized", has_cookies and !session_expired and chips.items.items.len > 0);
    try jw.key("categories");
    try jw.arr();
    // Always lead with For You, plus Subscriptions when connected
    try jw.obj();
    try jw.kStr("id", "for_you");
    try jw.kStr("label", "For You");
    try jw.kStr("kind", "for_you");
    try jw.end();
    if (has_cookies and !session_expired) {
        try jw.obj();
        try jw.kStr("id", "subscriptions");
        try jw.kStr("label", "Subscriptions");
        try jw.kStr("kind", "subscriptions");
        try jw.end();
    }
    for (chips.items.items) |ch| {
        if (std.ascii.eqlIgnoreCase(ch.label, "All")) continue;
        try jw.obj();
        try jw.kStr("id", ch.label);
        try jw.kStr("label", ch.label);
        try jw.kStr("kind", "chip");
        if (ch.token.len > 0) try jw.kStr("token", ch.token);
        try jw.end();
    }
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn writeFeedResponse(req: *Request, tab: []const u8, items: []const VideoItem, chips: []const ChipItem, continuation: ?[]const u8, requires_sign_in: bool, session_expired: bool) !void {
    var jw: Jw = undefined;
    jw.init(req.a);
    try jw.obj();
    try jw.kStr("tab", tab);
    try jw.kBool("requiresSignIn", requires_sign_in);
    try jw.kBool("sessionExpired", session_expired);
    try jw.kOptStr("continuation", continuation);
    try jw.key("chips");
    try jw.arr();
    for (chips) |ch| {
        try jw.obj();
        try jw.kStr("label", ch.label);
        if (ch.token.len > 0) try jw.kStr("token", ch.token);
        try jw.end();
    }
    try jw.endArr();
    try jw.key("items");
    try jw.arr();
    for (items) |it| if (!it.is_short) try writeVideoItem(&jw, it);
    try jw.endArr();
    try jw.key("shorts");
    try jw.arr();
    for (items) |it| if (it.is_short) try writeVideoItem(&jw, it);
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn getFeed(req: *Request) !void {
    const a = req.a;
    const tab = util.queryParam(req.query, "tab") orelse "home";
    const cont_raw = util.queryParam(req.query, "continuation");
    const cont = if (cont_raw) |c| try util.urlDecode(a, c) else "";

    lock();
    const has_cookies = st.saved.cookies != null;
    const has_oauth = st.saved.refresh_token != null and st.saved.client_id != null;
    unlock();

    const browse_id: []const u8 = if (eq(tab, "subscriptions"))
        "FEsubscriptions"
    else if (eq(tab, "history"))
        "FEhistory"
    else if (eq(tab, "watch_later"))
        "VLWL"
    else if (eq(tab, "liked"))
        "VLLL"
    else
        "FEwhat_to_watch";

    const needs_auth = !eq(tab, "home");

    if (eq(tab, "liked") and !has_cookies and has_oauth) {
        const v = dataApiGet(a, "/videos?part=snippet,contentDetails,statistics&myRating=like&maxResults=30") catch {
            return writeFeedResponse(req, tab, &.{}, &.{}, null, false, false);
        };
        var out: std.ArrayList(VideoItem) = .empty;
        for (util.arr(v, "items") orelse &.{}) |it| {
            const id = util.str(it, "id") orelse continue;
            const sn = util.field(it, "snippet");
            const thumbs = util.field(sn, "thumbnails");
            const img = util.str(util.field(thumbs, "high"), "url") orelse util.str(util.field(thumbs, "medium"), "url") orelse "";
            try out.append(a, .{
                .id = id,
                .title = util.str(sn, "title") orelse "",
                .channel = util.str(sn, "channelTitle") orelse "",
                .thumbnail = img,
            });
        }
        return writeFeedResponse(req, tab, out.items, &.{}, null, false, false);
    }

    if (needs_auth and !has_cookies) {
        return writeFeedResponse(req, tab, &.{}, &.{}, null, true, false);
    }

    const chip_raw = util.queryParam(req.query, "chip");
    const chip_tok = if (chip_raw) |c| try util.urlDecode(a, c) else "";
    const active_cont = if (cont.len > 0) cont else chip_tok;

    const payload = if (active_cont.len > 0)
        try std.fmt.allocPrint(a, "\"continuation\":{f}", .{std.json.fmt(active_cont, .{})})
    else
        try std.fmt.allocPrint(a, "\"browseId\":{f}", .{std.json.fmt(browse_id, .{})});

    const v = innertubePost(a, "browse", payload, null, null) catch |e| {
        return server.respondError(req, .bad_gateway, "youtube/feed-failed", try std.fmt.allocPrint(a, "Could not load YouTube feed: {t}", .{e}));
    };

    const expired = has_cookies and isResponseLoggedOut(v);
    var col: Collector = .{ .a = a, .limit = 48 };
    col.walk(v, 0);
    var chips: ChipCollector = .{ .a = a };
    if (eq(tab, "home") and cont.len == 0) chips.walk(v, 0);

    // Only fall back to generic browse/trending for signed-out guests; if saved cookies expired,
    // keep items empty so the UI clearly prompts the user to reconnect instead of showing random clickbait.
    if (!expired and col.items.items.len == 0 and eq(tab, "home") and active_cont.len == 0) {
        if (innertubePost(a, "search", "\"query\":\"popular videos\"", null, null)) |sv| {
            col.walk(sv, 0);
        } else |_| {}
    }

    return writeFeedResponse(req, tab, col.items.items, chips.items.items, col.continuation, false, expired);
}

fn getSearch(req: *Request) !void {
    const a = req.a;
    const raw_q = util.queryParam(req.query, "q") orelse return server.respondError(req, .bad_request, "bad-request", "q required");
    const q = std.mem.trim(u8, try util.urlDecode(a, raw_q), " \t\r\n");
    if (q.len == 0) return server.respondError(req, .bad_request, "bad-request", "q required");
    const shorts_only = eq(util.queryParam(req.query, "shorts") orelse "", "1");

    const query_str = if (shorts_only and std.mem.find(u8, q, "short") == null)
        try std.fmt.allocPrint(a, "{s} #shorts", .{q})
    else
        q;
    const payload = if (shorts_only)
        try std.fmt.allocPrint(a, "\"query\":{f},\"params\":\"EgIYAQ%3D%3D\"", .{std.json.fmt(query_str, .{})})
    else
        try std.fmt.allocPrint(a, "\"query\":{f}", .{std.json.fmt(query_str, .{})});

    const v = innertubePost(a, "search", payload, null, null) catch |e| {
        return server.respondError(req, .bad_gateway, "youtube/search-failed", try std.fmt.allocPrint(a, "YouTube search failed: {t}", .{e}));
    };
    var col: Collector = .{ .a = a, .limit = 40 };
    col.walk(v, 0);

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("q", q);
    try jw.kOptStr("continuation", col.continuation);
    try jw.key("items");
    try jw.arr();
    for (col.items.items) |it| {
        if (shorts_only) {
            var copy = it;
            copy.is_short = true;
            try writeVideoItem(&jw, copy);
        } else if (!it.is_short) {
            try writeVideoItem(&jw, it);
        }
    }
    try jw.endArr();
    try jw.key("shorts");
    try jw.arr();
    for (col.items.items) |it| if (it.is_short) try writeVideoItem(&jw, it);
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn fetchShortMeta(a: Allocator, id: []const u8) VideoItem {
    var it: VideoItem = .{
        .id = id,
        .thumbnail = std.fmt.allocPrint(a, "https://i.ytimg.com/vi/{s}/hqdefault.jpg", .{id}) catch "",
        .is_short = true,
    };
    const payload = std.fmt.allocPrint(a, "\"playerRequest\":{{\"videoId\":{f}}},\"disablePlayerResponse\":true", .{std.json.fmt(id, .{})}) catch return it;
    const v = innertubePost(a, "reel/reel_item_watch", payload, null, null) catch return it;
    const ov = util.field(util.field(v, "overlay"), "reelPlayerOverlayRenderer");
    const hdr = util.field(util.field(ov, "reelPlayerHeaderSupportedRenderers"), "reelPlayerHeaderRenderer");
    const title = textOf(a, util.field(hdr, "reelTitleText"));
    const ch = textOf(a, util.field(hdr, "channelTitleText"));
    const a11y = util.str(util.field(util.field(hdr, "accessibility"), "accessibilityData"), "label") orelse "";
    const ts = textOf(a, util.field(hdr, "timestampText"));
    if (title.len > 0) it.title = title else if (a11y.len > 0) it.title = a11y;
    if (ch.len > 0) it.channel = ch;
    if (ts.len > 0) it.published = ts;
    return it;
}

fn getShorts(req: *Request) !void {
    const a = req.a;
    const source = util.queryParam(req.query, "source") orelse "";
    const tok_raw = util.queryParam(req.query, "token");
    const chip_tok = if (tok_raw) |t| try util.urlDecode(a, t) else "";
    const q_raw = util.queryParam(req.query, "q");

    // 1. Subscriptions Shorts: pull Shorts straight from subscribed channels
    if (eq(source, "subscriptions")) {
        var col: Collector = .{ .a = a, .limit = 48 };
        if (innertubePost(a, "browse", "\"browseId\":\"FEsubscriptions\"", null, null)) |v| {
            col.walk(v, 0);
        } else |_| {}
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.kOptStr("continuation", col.continuation);
        try jw.key("items");
        try jw.arr();
        for (col.items.items) |it| if (it.is_short) try writeVideoItem(&jw, it);
        try jw.endArr();
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }

    // 2. Personalized YouTube recommendation chip category (token from FEwhat_to_watch + personalized supplement)
    if (chip_tok.len > 0) {
        var col: Collector = .{ .a = a, .limit = 36 };
        const p_chip = try std.fmt.allocPrint(a, "\"continuation\":{f}", .{std.json.fmt(chip_tok, .{})});
        if (innertubePost(a, "browse", p_chip, null, null)) |cv| {
            col.walk(cv, 0);
        } else |_| {}
        var short_count: usize = 0;
        for (col.items.items) |it| if (it.is_short) {
            short_count += 1;
        };
        // Supplement with personalized Shorts search for this category label if the chip page has <8 Shorts
        if (short_count < 8) {
            if (q_raw) |qr| {
                const q = std.mem.trim(u8, try util.urlDecode(a, qr), " \t\r\n");
                if (q.len > 0) {
                    const query_str = try std.fmt.allocPrint(a, "{s} #shorts", .{q});
                    const p_s = try std.fmt.allocPrint(a, "\"query\":{f},\"params\":\"EgIYAQ%3D%3D\"", .{std.json.fmt(query_str, .{})});
                    if (innertubePost(a, "search", p_s, null, null)) |sv| col.walk(sv, 0) else |_| {}
                }
            }
        }
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.kOptStr("continuation", col.continuation);
        try jw.key("items");
        try jw.arr();
        for (col.items.items) |it| if (it.is_short) try writeVideoItem(&jw, it);
        if (short_count == 0) {
            for (col.items.items) |it| if (!it.is_short) {
                var copy = it;
                copy.is_short = true;
                try writeVideoItem(&jw, copy);
            };
        }
        try jw.endArr();
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }
    if (q_raw) |qr| {
        const q = std.mem.trim(u8, try util.urlDecode(a, qr), " \t\r\n");
        if (q.len > 0) {
            const query_str = if (std.mem.find(u8, q, "short") == null)
                try std.fmt.allocPrint(a, "{s} #shorts", .{q})
            else
                q;
            const payload = try std.fmt.allocPrint(a, "\"query\":{f},\"params\":\"EgIYAQ%3D%3D\"", .{std.json.fmt(query_str, .{})});
            const v = innertubePost(a, "search", payload, null, null) catch |e| {
                return server.respondError(req, .bad_gateway, "youtube/shorts-failed", try std.fmt.allocPrint(a, "Could not load Shorts: {t}", .{e}));
            };
            var col: Collector = .{ .a = a, .limit = 30 };
            col.walk(v, 0);
            var jw: Jw = undefined;
            jw.init(a);
            try jw.obj();
            try jw.kOptStr("continuation", col.continuation);
            try jw.key("items");
            try jw.arr();
            for (col.items.items) |it| if (it.is_short) try writeVideoItem(&jw, it);
            for (col.items.items) |it| if (!it.is_short) {
                var copy = it;
                copy.is_short = true;
                try writeVideoItem(&jw, copy);
            };
            try jw.endArr();
            try jw.end();
            return server.respondJson(req, .ok, jw.written());
        }
    }

    const cont_raw = util.queryParam(req.query, "continuation");
    const cont = if (cont_raw) |c| try util.urlDecode(a, c) else "";
    const seed = util.queryParam(req.query, "seed") orelse "";

    var col: Collector = .{ .a = a, .limit = 25 };
    if (seed.len > 0 and validVideoId(seed)) {
        col.add(fetchShortMeta(a, seed));
    }

    const payload1 = if (cont.len > 0)
        try std.fmt.allocPrint(a, "\"continuation\":{f}", .{std.json.fmt(cont, .{})})
    else
        "\"sequenceParams\":\"CA8%3D\"";

    const v1 = innertubePost(a, "reel/reel_watch_sequence", payload1, null, null) catch |e| {
        return server.respondError(req, .bad_gateway, "youtube/shorts-failed", try std.fmt.allocPrint(a, "Could not load Shorts feed: {t}", .{e}));
    };
    col.walk(v1, 0);

    if (cont.len == 0 and col.items.items.len < 6) {
        if (col.continuation) |tok| {
            col.continuation = null;
            const p2 = try std.fmt.allocPrint(a, "\"continuation\":{f}", .{std.json.fmt(tok, .{})});
            if (innertubePost(a, "reel/reel_watch_sequence", p2, null, null)) |v2| {
                col.walk(v2, 0);
            } else |_| {}
        }
    }

    var enriched: usize = 0;
    for (col.items.items) |*it| {
        if (it.title.len == 0 and enriched < 4) {
            const meta = fetchShortMeta(a, it.id);
            if (meta.title.len > 0) it.title = meta.title;
            if (meta.channel.len > 0) it.channel = meta.channel;
            if (meta.published.len > 0) it.published = meta.published;
            enriched += 1;
        }
    }

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kOptStr("continuation", col.continuation);
    try jw.key("items");
    try jw.arr();
    for (col.items.items) |it| try writeVideoItem(&jw, it);
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

// ---------------------------------------------------------------- Video details, likes, comments

const VideoMeta = struct {
    title: []const u8 = "",
    views: []const u8 = "",
    published: []const u8 = "",
    channel: []const u8 = "",
    channel_id: []const u8 = "",
    channel_avatar: []const u8 = "",
    subscribers: []const u8 = "",
    subscribed: bool = false,
    description: []const u8 = "",
    like_count: []const u8 = "",
    like_status: []const u8 = "INDIFFERENT",
    comment_count: []const u8 = "",
    comments_token: ?[]const u8 = null,
    create_comment_params: ?[]const u8 = null,
};

fn walkVideoMeta(a: Allocator, v: Value, depth: usize, m: *VideoMeta) void {
    if (depth > 22) return;
    switch (v) {
        .array => |arr| for (arr.items) |el| walkVideoMeta(a, el, depth + 1, m),
        .object => |obj| {
            if (obj.get("videoPrimaryInfoRenderer")) |p| {
                const t = textOf(a, util.field(p, "title"));
                if (t.len > 0) m.title = t;
                const vc = textOf(a, util.field(util.field(util.field(p, "viewCount"), "videoViewCountRenderer"), "shortViewCount"));
                const vc2 = textOf(a, util.field(util.field(util.field(p, "viewCount"), "videoViewCountRenderer"), "viewCount"));
                if (vc.len > 0) m.views = vc else if (vc2.len > 0) m.views = vc2;
                const dt = textOf(a, util.field(p, "dateText"));
                if (dt.len > 0) m.published = dt;
            }
            if (obj.get("segmentedLikeDislikeButtonViewModel")) |sld| {
                const lvm = util.field(util.field(sld, "likeButtonViewModel"), "likeButtonViewModel");
                const tvm = util.field(util.field(lvm, "toggleButtonViewModel"), "toggleButtonViewModel");
                const def_btn = util.field(util.field(tvm, "defaultButtonViewModel"), "buttonViewModel");
                const tog_btn = util.field(util.field(tvm, "toggledButtonViewModel"), "buttonViewModel");
                if (util.str(def_btn, "title")) |lc| if (lc.len > 0) {
                    m.like_count = lc;
                };
                if (m.like_count.len == 0) {
                    if (util.str(tog_btn, "title")) |lc| if (lc.len > 0) {
                        m.like_count = lc;
                    };
                }
            }
            if (obj.get("likeStatusEntity")) |lse| {
                if (util.str(lse, "likeStatus")) |ls| if (ls.len > 0) {
                    m.like_status = ls;
                };
            }
            if (obj.get("videoSecondaryInfoRenderer")) |sec| {
                const owner = util.field(util.field(sec, "owner"), "videoOwnerRenderer");
                const ch = textOf(a, util.field(owner, "title"));
                if (ch.len > 0) m.channel = ch;
                if (util.str(util.field(util.field(owner, "navigationEndpoint"), "browseEndpoint"), "browseId")) |cid| {
                    m.channel_id = cid;
                }
                if (util.arr(util.field(owner, "thumbnail"), "thumbnails")) |ts| {
                    if (ts.len > 0) if (util.str(ts[ts.len - 1], "url")) |u| {
                        m.channel_avatar = u;
                    };
                }
                const subs = textOf(a, util.field(owner, "subscriberCountText"));
                if (subs.len > 0) m.subscribers = subs;
                const sb = util.field(util.field(sec, "subscribeButton"), "subscribeButtonRenderer");
                if (util.boolean(sb, "subscribed")) |subbed| m.subscribed = subbed;
                const d = textOf(a, util.field(sec, "attributedDescription"));
                if (d.len > 0) m.description = d;
            }
            if (obj.get("commentsEntryPointHeaderRenderer")) |ce| {
                const cc = textOf(a, util.field(ce, "commentCount"));
                if (cc.len > 0) m.comment_count = cc;
            }
            if (obj.get("createCommentEndpoint")) |cce| {
                if (util.str(cce, "createCommentParams")) |cp| if (cp.len > 0) {
                    m.create_comment_params = cp;
                };
            }
            if (m.comments_token == null) {
                if (obj.get("itemSectionRenderer")) |isr| {
                    if (util.str(isr, "sectionIdentifier")) |sid| {
                        if (eq(sid, "comment-item-section")) {
                            m.comments_token = findFirstContinuation(isr, 0);
                        }
                    }
                }
            }
            var it = obj.iterator();
            while (it.next()) |e| {
                const k = e.key_ptr.*;
                if (eq(k, "responseContext") or eq(k, "topbar")) continue;
                walkVideoMeta(a, e.value_ptr.*, depth + 1, m);
            }
        },
        else => {},
    }
}

fn findFirstContinuation(v: Value, depth: usize) ?[]const u8 {
    if (depth > 14) return null;
    switch (v) {
        .array => |arr| for (arr.items) |el| if (findFirstContinuation(el, depth + 1)) |tok| return tok,
        .object => |obj| {
            if (obj.get("continuationCommand")) |cc| {
                if (util.str(cc, "token")) |tok| if (tok.len > 0) return tok;
            }
            var it = obj.iterator();
            while (it.next()) |e| if (findFirstContinuation(e.value_ptr.*, depth + 1)) |tok| return tok;
        },
        else => {},
    }
    return null;
}

fn collectCommentContinuations(a: Allocator, v: Value, depth: usize, out: *std.ArrayList([]const u8)) void {
    if (depth > 16 or out.items.len >= 6) return;
    switch (v) {
        .array => |arr| for (arr.items) |el| collectCommentContinuations(a, el, depth + 1, out),
        .object => |obj| {
            if (obj.get("continuationCommand")) |cc| {
                if (eq(util.str(cc, "request") orelse "", "CONTINUATION_REQUEST_TYPE_WATCH_NEXT")) {
                    if (util.str(cc, "token")) |tok| if (tok.len > 0) out.append(a, tok) catch {};
                }
            }
            var it = obj.iterator();
            while (it.next()) |e| {
                if (eq(e.key_ptr.*, "responseContext") or eq(e.key_ptr.*, "frameworkUpdates")) continue;
                collectCommentContinuations(a, e.value_ptr.*, depth + 1, out);
            }
        },
        else => {},
    }
}

const CommentCollector = struct {
    a: Allocator,
    items: std.ArrayList(CommentItem) = .empty,
    seen: std.StringHashMapUnmanaged(void) = .empty,
    continuation: ?[]const u8 = null,
    create_params: ?[]const u8 = null,
    total_text: []const u8 = "",
    limit: usize = 40,

    fn walk(self: *CommentCollector, v: Value, depth: usize) void {
        if (depth > 22) return;
        switch (v) {
            .array => |arr| for (arr.items) |el| self.walk(el, depth + 1),
            .object => |obj| {
                if (obj.get("commentsHeaderRenderer")) |hdr| {
                    const ct = textOf(self.a, util.field(hdr, "countText"));
                    if (ct.len > 0) self.total_text = ct;
                }
                if (obj.get("createCommentEndpoint")) |cce| {
                    if (util.str(cce, "createCommentParams")) |cp| if (cp.len > 0) {
                        self.create_params = cp;
                    };
                }
                if (obj.get("continuationItemRenderer")) |cir| {
                    if (self.continuation == null) {
                        const tok = findFirstContinuation(cir, 0);
                        if (tok) |t| self.continuation = t;
                    }
                }
                if (obj.get("commentEntityPayload")) |cep| {
                    const props = util.field(cep, "properties");
                    const id = util.str(props, "commentId") orelse "";
                    const text = textOf(self.a, util.field(props, "content"));
                    if (id.len > 0 and text.len > 0 and !self.seen.contains(id) and self.items.items.len < self.limit) {
                        self.seen.put(self.a, id, {}) catch {};
                        const auth = util.field(cep, "author");
                        const tb = util.field(cep, "toolbar");
                        self.items.append(self.a, .{
                            .id = id,
                            .author = util.str(auth, "displayName") orelse "",
                            .avatar = util.str(auth, "avatarThumbnailUrl") orelse "",
                            .text = text,
                            .published = util.str(props, "publishedTime") orelse "",
                            .likes = util.str(tb, "likeCountNotliked") orelse "",
                            .replies = util.str(tb, "replyCount") orelse "",
                            .is_creator = util.boolean(auth, "isCreator") orelse false,
                            .is_verified = util.boolean(auth, "isVerified") orelse false,
                            .hearted = util.str(tb, "heartActiveTooltip") != null,
                        }) catch {};
                    }
                    return;
                }
                var it = obj.iterator();
                while (it.next()) |e| {
                    if (eq(e.key_ptr.*, "responseContext") or eq(e.key_ptr.*, "topbar")) continue;
                    self.walk(e.value_ptr.*, depth + 1);
                }
            },
            else => {},
        }
    }
};

fn getVideo(req: *Request) !void {
    const a = req.a;
    const id = util.queryParam(req.query, "id") orelse return server.respondError(req, .bad_request, "bad-request", "id required");
    if (!validVideoId(id)) return server.respondError(req, .bad_request, "youtube/bad-id", "Invalid YouTube video ID.");

    const payload = try std.fmt.allocPrint(a, "\"videoId\":{f}", .{std.json.fmt(id, .{})});
    const v = innertubePost(a, "next", payload, null, null) catch |e| {
        return server.respondError(req, .bad_gateway, "youtube/video-failed", try std.fmt.allocPrint(a, "Could not load video details: {t}", .{e}));
    };

    var meta: VideoMeta = .{};
    walkVideoMeta(a, v, 0, &meta);

    var col: Collector = .{ .a = a, .limit = 24 };
    col.walk(v, 0);

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("video");
    try jw.obj();
    try jw.kStr("id", id);
    try jw.kStr("title", meta.title);
    try jw.kStr("channel", meta.channel);
    try jw.kStr("channelId", meta.channel_id);
    try jw.kStr("channelAvatar", meta.channel_avatar);
    try jw.kStr("subscribers", meta.subscribers);
    try jw.kBool("subscribed", meta.subscribed);
    try jw.kStr("views", meta.views);
    try jw.kStr("published", meta.published);
    try jw.kStr("description", meta.description[0..@min(meta.description.len, 2500)]);
    try jw.kStr("likeCount", meta.like_count);
    try jw.kStr("likeStatus", meta.like_status);
    try jw.kStr("commentCount", meta.comment_count);
    try jw.kOptStr("commentsToken", meta.comments_token);
    try jw.kOptStr("createCommentParams", meta.create_comment_params);
    try jw.kStr("thumbnail", try std.fmt.allocPrint(a, "https://i.ytimg.com/vi/{s}/hqdefault.jpg", .{id}));
    try jw.end();
    try jw.key("related");
    try jw.arr();
    for (col.items.items) |it| {
        if (!eq(it.id, id)) try writeVideoItem(&jw, it);
    }
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

/// GET /comments?id=<videoId>&continuation=<tok>: fetch comments for any Video or Short.
fn getComments(req: *Request) !void {
    const a = req.a;
    const id = util.queryParam(req.query, "id") orelse "";
    const cont_raw = util.queryParam(req.query, "continuation");
    var cont = if (cont_raw) |c| try util.urlDecode(a, c) else "";

    var cc: CommentCollector = .{ .a = a, .limit = 40 };

    if (cont.len > 0) {
        const p = try std.fmt.allocPrint(a, "\"continuation\":{f}", .{std.json.fmt(cont, .{})});
        const v = innertubePost(a, "next", p, null, null) catch |e| {
            return server.respondError(req, .bad_gateway, "youtube/comments-failed", try std.fmt.allocPrint(a, "Could not load comments: {t}", .{e}));
        };
        cc.walk(v, 0);
    } else {
        if (!validVideoId(id)) return server.respondError(req, .bad_request, "youtube/bad-id", "Valid video id or continuation required.");
        const p1 = try std.fmt.allocPrint(a, "\"videoId\":{f}", .{std.json.fmt(id, .{})});
        const nx = innertubePost(a, "next", p1, null, null) catch |e| {
            return server.respondError(req, .bad_gateway, "youtube/comments-failed", try std.fmt.allocPrint(a, "Could not load comments: {t}", .{e}));
        };
        var meta: VideoMeta = .{};
        walkVideoMeta(a, nx, 0, &meta);
        if (meta.comments_token) |tok| {
            cont = tok;
            const p2 = try std.fmt.allocPrint(a, "\"continuation\":{f}", .{std.json.fmt(tok, .{})});
            if (innertubePost(a, "next", p2, null, null)) |cm| cc.walk(cm, 0) else |_| {}
        }
        // Fallback: probe first few watch-next continuations until comments appear
        if (cc.items.items.len == 0) {
            var cands: std.ArrayList([]const u8) = .empty;
            collectCommentContinuations(a, nx, 0, &cands);
            for (cands.items) |tok| {
                if (cont.len > 0 and eq(tok, cont)) continue;
                const p2 = try std.fmt.allocPrint(a, "\"continuation\":{f}", .{std.json.fmt(tok, .{})});
                if (innertubePost(a, "next", p2, null, null)) |cm| {
                    cc.walk(cm, 0);
                    if (cc.items.items.len > 0 or cc.create_params != null) break;
                } else |_| {}
            }
        }
        if (cc.total_text.len == 0 and meta.comment_count.len > 0) cc.total_text = meta.comment_count;
        if (cc.create_params == null) cc.create_params = meta.create_comment_params;
    }

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("total", cc.total_text);
    try jw.kOptStr("continuation", cc.continuation);
    try jw.kOptStr("createCommentParams", cc.create_params);
    try jw.key("items");
    try jw.arr();
    for (cc.items.items) |it| try writeCommentItem(&jw, it);
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

// ---------------------------------------------------------------- Interactive actions (Like, Comment, Subscribe, Watch Later)

fn postRate(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const vid = util.str(v, "videoId") orelse return server.respondError(req, .bad_request, "bad-request", "videoId required");
    const action = util.str(v, "action") orelse return server.respondError(req, .bad_request, "bad-request", "action required");
    if (!validVideoId(vid)) return server.respondError(req, .bad_request, "youtube/bad-id", "Invalid videoId.");

    const endpoint: []const u8 = if (eq(action, "like"))
        "like/like"
    else if (eq(action, "dislike"))
        "like/dislike"
    else if (eq(action, "none") or eq(action, "remove"))
        "like/removelike"
    else
        return server.respondError(req, .bad_request, "bad-request", "action must be like, dislike, or none");

    lock();
    const has_cookies = st.saved.cookies != null;
    const has_oauth = st.saved.refresh_token != null and st.saved.client_id != null;
    unlock();

    if (has_cookies) {
        const p = try std.fmt.allocPrint(a, "\"target\":{{\"videoId\":{f}}}", .{std.json.fmt(vid, .{})});
        _ = innertubePost(a, endpoint, p, null, null) catch |e| {
            return server.respondError(req, .bad_gateway, "youtube/rate-failed", try std.fmt.allocPrint(a, "Could not update like: {t}", .{e}));
        };
    } else if (has_oauth) {
        const rating = if (eq(action, "remove")) "none" else action;
        const path = try std.fmt.allocPrint(a, "/videos/rate?id={s}&rating={s}", .{ vid, rating });
        const r = dataApiReq(a, .POST, path, "") catch |e| {
            return server.respondError(req, .bad_gateway, "youtube/rate-failed", try std.fmt.allocPrint(a, "Could not update like: {t}", .{e}));
        };
        if (r.status < 200 or r.status >= 300) {
            return server.respondError(req, .bad_gateway, "youtube/rate-failed", "YouTube rejected the rating request (re-sign in to grant write scope).");
        }
    } else {
        return server.respondError(req, .precondition_failed, "youtube/not-signed-in", "Connect your YouTube account in Settings → YouTube to like videos.");
    }

    f().store.audit(actor, "youtube.rate", null, null, vid, util.nowMs());
    const status_str = if (eq(action, "like")) "LIKE" else if (eq(action, "dislike")) "DISLIKE" else "INDIFFERENT";
    return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"likeStatus\":\"{s}\"}}", .{status_str}));
}

fn postComment(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const vid = util.str(v, "videoId") orelse return server.respondError(req, .bad_request, "bad-request", "videoId required");
    const text = std.mem.trim(u8, util.str(v, "text") orelse "", " \t\r\n");
    if (!validVideoId(vid)) return server.respondError(req, .bad_request, "youtube/bad-id", "Invalid videoId.");
    if (text.len == 0 or text.len > 5000) return server.respondError(req, .bad_request, "bad-request", "Comment text required (max 5000 chars).");

    lock();
    const has_cookies = st.saved.cookies != null;
    unlock();
    if (!has_cookies) {
        return server.respondError(req, .precondition_failed, "youtube/not-signed-in", "Connect your YouTube session in Settings → YouTube to post comments.");
    }

    var params: ?[]const u8 = util.str(v, "params");
    if (params == null or params.?.len == 0) {
        // Resolve createCommentParams from comments header
        const p1 = try std.fmt.allocPrint(a, "\"videoId\":{f}", .{std.json.fmt(vid, .{})});
        if (innertubePost(a, "next", p1, null, null)) |nx| {
            var meta: VideoMeta = .{};
            walkVideoMeta(a, nx, 0, &meta);
            params = meta.create_comment_params;
            if (params == null and meta.comments_token != null) {
                const p2 = try std.fmt.allocPrint(a, "\"continuation\":{f}", .{std.json.fmt(meta.comments_token.?, .{})});
                if (innertubePost(a, "next", p2, null, null)) |cm| {
                    var cc: CommentCollector = .{ .a = a, .limit = 1 };
                    cc.walk(cm, 0);
                    params = cc.create_params;
                } else |_| {}
            }
        } else |_| {}
    }
    const cp = params orelse return server.respondError(req, .conflict, "youtube/comments-disabled", "Comments are turned off or your YouTube session needs a channel to comment.");

    const payload = try std.fmt.allocPrint(a, "\"createCommentParams\":{f},\"commentText\":{f}", .{ std.json.fmt(cp, .{}), std.json.fmt(text, .{}) });
    _ = innertubePost(a, "comment/create_comment", payload, null, null) catch |e| {
        return server.respondError(req, .bad_gateway, "youtube/comment-failed", try std.fmt.allocPrint(a, "Could not post comment: {t}", .{e}));
    };
    f().store.audit(actor, "youtube.comment", null, null, vid, util.nowMs());
    return server.respondJson(req, .ok, "{\"ok\":true}");
}

fn postSubscribe(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const cid = util.str(v, "channelId") orelse return server.respondError(req, .bad_request, "bad-request", "channelId required");
    const sub = util.boolean(v, "subscribe") orelse true;
    if (!validChannelId(cid)) return server.respondError(req, .bad_request, "youtube/bad-channel", "Invalid channelId.");

    lock();
    const has_cookies = st.saved.cookies != null;
    unlock();
    if (!has_cookies) {
        return server.respondError(req, .precondition_failed, "youtube/not-signed-in", "Connect your YouTube session in Settings → YouTube to subscribe.");
    }

    const endpoint = if (sub) "subscription/subscribe" else "subscription/unsubscribe";
    const payload = try std.fmt.allocPrint(a, "\"channelIds\":[{f}]", .{std.json.fmt(cid, .{})});
    _ = innertubePost(a, endpoint, payload, null, null) catch |e| {
        return server.respondError(req, .bad_gateway, "youtube/subscribe-failed", try std.fmt.allocPrint(a, "Could not update subscription: {t}", .{e}));
    };
    f().store.audit(actor, "youtube.subscribe", null, null, cid, util.nowMs());
    return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"subscribed\":{s}}}", .{if (sub) "true" else "false"}));
}

fn postWatchLater(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const vid = util.str(v, "videoId") orelse return server.respondError(req, .bad_request, "bad-request", "videoId required");
    const add = util.boolean(v, "add") orelse true;
    if (!validVideoId(vid)) return server.respondError(req, .bad_request, "youtube/bad-id", "Invalid videoId.");

    lock();
    const has_cookies = st.saved.cookies != null;
    unlock();
    if (!has_cookies) {
        return server.respondError(req, .precondition_failed, "youtube/not-signed-in", "Connect your YouTube session in Settings → YouTube to save to Watch Later.");
    }

    const payload = if (add)
        try std.fmt.allocPrint(a, "\"playlistId\":\"WL\",\"actions\":[{{\"addedVideoId\":{f},\"action\":\"ACTION_ADD_VIDEO\"}}]", .{std.json.fmt(vid, .{})})
    else
        try std.fmt.allocPrint(a, "\"playlistId\":\"WL\",\"actions\":[{{\"removedVideoId\":{f},\"action\":\"ACTION_REMOVE_VIDEO_BY_VIDEO_ID\"}}]", .{std.json.fmt(vid, .{})});

    _ = innertubePost(a, "browse/edit_playlist", payload, null, null) catch |e| {
        return server.respondError(req, .bad_gateway, "youtube/watch-later-failed", try std.fmt.allocPrint(a, "Could not update Watch Later: {t}", .{e}));
    };
    f().store.audit(actor, "youtube.watch_later", null, null, vid, util.nowMs());
    return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"saved\":{s}}}", .{if (add) "true" else "false"}));
}

// ---------------------------------------------------------------- tests

test "youtube: cookie parsing from raw, bash cURL, Windows cmd cURL, PowerShell, fetch, Request Headers, Cookie-Editor JSON, and cookies.txt" {
    const a = std.testing.allocator;

    const raw = try parseCookieInput(a, "Cookie: SAPISID=abc123; SID=xyz");
    defer a.free(raw.header);
    try std.testing.expectEqualStrings("SAPISID=abc123; SID=xyz", raw.header);

    const bash_curl = try parseCookieInput(a, "curl 'https://www.youtube.com/youtubei/v1/browse' -H 'x-goog-authuser: 1' -b 'SAPISID=s1; SID=x1'");
    defer a.free(bash_curl.header);
    defer if (bash_curl.auth_user) |u| a.free(u);
    try std.testing.expectEqualStrings("SAPISID=s1; SID=x1", bash_curl.header);
    try std.testing.expectEqualStrings("1", bash_curl.auth_user.?);

    const win_curl = try parseCookieInput(a, "curl ^\"https://www.youtube.com/youtubei/v1/browse^\" ^\r\n  -H ^\"x-goog-authuser: 2^\" ^\r\n  -b ^\"SAPISID=win1; SID=win2^\"");
    defer a.free(win_curl.header);
    defer if (win_curl.auth_user) |u| a.free(u);
    try std.testing.expectEqualStrings("SAPISID=win1; SID=win2", win_curl.header);
    try std.testing.expectEqualStrings("2", win_curl.auth_user.?);

    const ps = try parseCookieInput(a, "$session = New-Object Microsoft.PowerShell.Commands.WebRequestSession\n$session.Cookies.Add((New-Object System.Net.Cookie(\"SAPISID\", \"ps1\", \"/\", \".youtube.com\")))\n$session.Cookies.Add((New-Object System.Net.Cookie(\"SID\", \"ps2\", \"/\", \".youtube.com\")))");
    defer a.free(ps.header);
    try std.testing.expectEqualStrings("SAPISID=ps1; SID=ps2", ps.header);

    const fetched = try parseCookieInput(a, "fetch(\"https://www.youtube.com/\", {\"headers\": {\"cookie\": \"SAPISID=f1; SID=f2\"}})");
    defer a.free(fetched.header);
    try std.testing.expectEqualStrings("SAPISID=f1; SID=f2", fetched.header);

    const ce_json = try parseCookieInput(a, "[{\"name\":\"SAPISID\",\"value\":\"j1\",\"domain\":\".youtube.com\"},{\"name\":\"SID\",\"value\":\"j2\",\"domain\":\".youtube.com\"},{\"name\":\"OTHER\",\"value\":\"x\",\"domain\":\".example.com\"}]");
    defer a.free(ce_json.header);
    try std.testing.expectEqualStrings("SAPISID=j1; SID=j2", ce_json.header);

    const req_hdrs = try parseCookieInput(a, "authority: www.youtube.com\ncookie: SAPISID=h1; SID=h2\nx-goog-authuser: 1\n");
    defer a.free(req_hdrs.header);
    defer if (req_hdrs.auth_user) |u| a.free(u);
    try std.testing.expectEqualStrings("SAPISID=h1; SID=h2", req_hdrs.header);
    try std.testing.expectEqualStrings("1", req_hdrs.auth_user.?);

    const txt = try parseCookieInput(a, "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2000000000\tSAPISID\tnetscape_val\n.example.com\tTRUE\t/\tFALSE\t2000000000\tOTHER\tignored\n");
    defer a.free(txt.header);
    try std.testing.expectEqualStrings("SAPISID=netscape_val", txt.header);

    const updates = [_][]const u8{ "__Secure-1PSIDTS=rotated_new", "SIDCC=fresh_cc" };
    const merged = try mergeCookies(a, "SAPISID=abc; __Secure-1PSIDTS=old_val", &updates);
    defer a.free(merged);
    try std.testing.expectEqualStrings("SAPISID=abc; __Secure-1PSIDTS=rotated_new; SIDCC=fresh_cc", merged);
}

test "youtube: SAPISIDHASH format and ID validation" {
    const a = std.testing.allocator;
    const auth = (try buildSapisidAuth(a, "SAPISID=testval; __Secure-1PAPISID=v1; __Secure-3PAPISID=v3", 1700000000)).?;
    defer a.free(auth);
    try std.testing.expect(std.mem.startsWith(u8, auth, "SAPISIDHASH 1700000000_"));
    try std.testing.expect(std.mem.find(u8, auth, "SAPISID1PHASH 1700000000_") != null);
    try std.testing.expect(std.mem.find(u8, auth, "SAPISID3PHASH 1700000000_") != null);

    try std.testing.expect(validVideoId("5C_HPTJg5ek"));
    try std.testing.expect(!validVideoId("bad/char123"));
    try std.testing.expect(validChannelId("UCiT_r1GD7JSftnbViKHcOtQ"));
}

test "youtube: InnerTube collector extracts videos, lockups, Shorts, and comments" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const sample =
        \\{
        \\  "contents": [
        \\    {"videoRenderer": {"videoId": "5C_HPTJg5ek", "title": {"runs": [{"text": "Rust in 100 Seconds"}]}, "ownerText": {"runs": [{"text": "Fireship"}]}, "lengthText": {"simpleText": "2:29"}, "shortViewCountText": {"simpleText": "2.1M views"}}},
        \\    {"shortsLockupViewModel": {"onTap": {"innertubeCommand": {"reelWatchEndpoint": {"videoId": "Fze6w1LbDmc"}}}, "overlayMetadata": {"primaryText": {"content": "No Inheritance"}, "secondaryText": {"content": "937K views"}}}},
        \\    {"lockupViewModel": {"contentId": "_uakNjlJ718", "contentType": "LOCKUP_CONTENT_TYPE_VIDEO", "metadata": {"lockupMetadataViewModel": {"title": {"content": "Dart in 100 Seconds"}}}}},
        \\    {"continuationCommand": {"token": "NEXT_TOK_123"}}
        \\  ],
        \\  "frameworkUpdates": {
        \\    "entityBatchUpdate": {
        \\      "mutations": [
        \\        {"payload": {"commentEntityPayload": {"properties": {"commentId": "c1", "content": {"content": "Great video!"}, "publishedTime": "2 days ago"}, "author": {"displayName": "@alice", "avatarThumbnailUrl": "https://img/a.jpg", "isCreator": true}, "toolbar": {"likeCountNotliked": "42", "replyCount": "3"}}}}
        \\      ]
        \\    }
        \\  }
        \\}
    ;
    const v = try std.json.parseFromSliceLeaky(Value, a, sample, .{});
    var col: Collector = .{ .a = a };
    col.walk(v, 0);
    try std.testing.expectEqual(@as(usize, 3), col.items.items.len);
    try std.testing.expectEqualStrings("NEXT_TOK_123", col.continuation.?);

    var cc: CommentCollector = .{ .a = a };
    cc.walk(v, 0);
    try std.testing.expectEqual(@as(usize, 1), cc.items.items.len);
    try std.testing.expectEqualStrings("@alice", cc.items.items[0].author);
    try std.testing.expectEqualStrings("Great video!", cc.items.items[0].text);
    try std.testing.expectEqualStrings("42", cc.items.items[0].likes);
    try std.testing.expect(cc.items.items[0].is_creator);
}
