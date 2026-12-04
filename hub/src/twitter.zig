//! X (Twitter) browsing & interaction for the fleet UI:
//! - Feeds: For You, Following, Bookmarks, Search (Top / Latest / Media), @User Profiles, Tweet Threads & Replies
//! - Interactions: Like / Unlike, Repost / Unrepost, Bookmark / Remove bookmark, Post & Reply
//! - Media: Photos, GIFs, MP4 video streams, Quote tweets, Long-form Note Tweets
//! - Auth: X web session cookies (auth_token + ct0) pasted via Windows cURL (cmd), bash cURL,
//!   PowerShell, Copy as fetch, DevTools Request Headers, Cookie-Editor JSON, cookies.txt, or direct
//!   auth_token + ct0 fields. Dynamic GraphQL queryId discovery from x.com bundles + v1.1/v2/fxtwitter fallbacks.
//!
//! Secrets live only in fleet.db kv "twitter" and never reach a browser.
const std = @import("std");
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const server = @import("server.zig");
const net = @import("net.zig");
const youtube = @import("youtube.zig");
const Fleet = @import("fleet.zig").Fleet;
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;

const kv_key = "twitter";
const web_bearer = "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";
const user_agent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";
const timeout_s = 18;
const ops_ttl_ms: i64 = 6 * 60 * 60_000;

const gql_features =
    "{" ++
    "\"rweb_video_screen_enabled\":false," ++
    "\"rweb_tipjar_consumption_enabled\":true," ++
    "\"responsive_web_graphql_exclude_directive_enabled\":true," ++
    "\"verified_phone_label_enabled\":false," ++
    "\"creator_subscriptions_tweet_preview_api_enabled\":true," ++
    "\"responsive_web_graphql_timeline_navigation_enabled\":true," ++
    "\"responsive_web_graphql_skip_user_profile_image_extensions_enabled\":false," ++
    "\"communities_web_enable_tweet_community_results_fetch\":true," ++
    "\"c9s_tweet_anatomy_moderator_badge_enabled\":true," ++
    "\"articles_preview_enabled\":true," ++
    "\"responsive_web_edit_tweet_api_enabled\":true," ++
    "\"graphql_is_translatable_rweb_tweet_is_translatable_enabled\":true," ++
    "\"view_counts_everywhere_api_enabled\":true," ++
    "\"longform_notetweets_consumption_enabled\":true," ++
    "\"responsive_web_twitter_article_tweet_consumption_enabled\":true," ++
    "\"tweet_awards_web_tipping_enabled\":false," ++
    "\"creator_subscriptions_quote_tweet_preview_enabled\":false," ++
    "\"freedom_of_speech_not_reach_fetch_enabled\":true," ++
    "\"standardized_nudges_misinfo\":true," ++
    "\"tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled\":true," ++
    "\"rweb_video_timestamps_enabled\":true," ++
    "\"longform_notetweets_rich_text_read_enabled\":true," ++
    "\"longform_notetweets_inline_media_enabled\":true," ++
    "\"responsive_web_enhance_cards_enabled\":false," ++
    "\"rweb_lists_timeline_redesign_enabled\":true," ++
    "\"responsive_web_jetfuel_frame\":true," ++
    "\"profile_label_improvements_pcf_label_in_post_enabled\":true," ++
    "\"premium_content_api_read_enabled\":false," ++
    "\"responsive_web_grok_analyze_button_fetch_trends_enabled\":false," ++
    "\"responsive_web_grok_analyze_post_followups_enabled\":false," ++
    "\"responsive_web_grok_share_attachment_enabled\":true," ++
    "\"responsive_web_grok_show_grok_translated_post\":false," ++
    "\"responsive_web_grok_analysis_button_from_backend\":false," ++
    "\"responsive_web_grok_community_note_auto_translation_is_enabled\":false," ++
    "\"responsive_web_grok_image_annotation_enabled\":true," ++
    "\"responsive_web_profile_redirect_enabled\":false" ++
    "}";

const user_features =
    "{" ++
    "\"hidden_profile_subscriptions_enabled\":true," ++
    "\"rweb_tipjar_consumption_enabled\":true," ++
    "\"responsive_web_graphql_exclude_directive_enabled\":true," ++
    "\"verified_phone_label_enabled\":false," ++
    "\"subscriptions_verification_info_is_identity_verified_enabled\":true," ++
    "\"subscriptions_verification_info_verified_since_enabled\":true," ++
    "\"highlights_tweets_tab_ui_enabled\":true," ++
    "\"responsive_web_twitter_article_notes_tab_enabled\":true," ++
    "\"subscriptions_feature_can_gift_premium\":true," ++
    "\"creator_subscriptions_tweet_preview_api_enabled\":true," ++
    "\"responsive_web_graphql_skip_user_profile_image_extensions_enabled\":false," ++
    "\"responsive_web_graphql_timeline_navigation_enabled\":true" ++
    "}";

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
    auth_token: ?[]u8 = null,
    ct0: ?[]u8 = null,
    account: ?[]u8 = null,
};

const State = struct {
    mu: std.Io.Mutex = .init,
    saved: Saved = .{},
    ops: std.StringHashMapUnmanaged([]u8) = .empty,
    ops_at: i64 = 0,
    err: ?[]u8 = null,
    err_code: ?[]u8 = null,
    last_doc: ?[]u8 = null,
};

var st: State = .{};
var discover_mu: std.Io.Mutex = .init;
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

fn putOpLocked(name: []const u8, qid: []const u8) void {
    if (name.len == 0 or qid.len == 0 or name.len > 96 or qid.len > 64) return;
    if (st.ops.getEntry(name)) |e| {
        if (eq(e.value_ptr.*, qid)) return;
        util.gpa.free(e.value_ptr.*);
        e.value_ptr.* = util.gpa.dupe(u8, qid) catch return;
    } else {
        const k = util.gpa.dupe(u8, name) catch return;
        const v = util.gpa.dupe(u8, qid) catch {
            util.gpa.free(k);
            return;
        };
        st.ops.put(util.gpa, k, v) catch {
            util.gpa.free(k);
            util.gpa.free(v);
        };
    }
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
    _ = setStr(&st.saved.auth_token, util.str(v, "authToken"));
    _ = setStr(&st.saved.ct0, util.str(v, "ct0"));
    if (util.field(v, "account")) |acc| if (acc == .object) {
        const txt = util.stringify(a, acc) catch null;
        _ = setStr(&st.saved.account, txt);
    };
}

fn saveLocked() void {
    var jw: Jw = undefined;
    jw.init(util.gpa);
    defer jw.deinit();
    jw.obj() catch return;
    jw.kOptStr("cookies", st.saved.cookies) catch return;
    jw.kOptStr("authToken", st.saved.auth_token) catch return;
    jw.kOptStr("ct0", st.saved.ct0) catch return;
    jw.kRaw("account", st.saved.account) catch return;
    jw.end() catch return;
    f().store.kvSet(kv_key, jw.written()) catch |e| std.log.warn("twitter: saving account failed: {t}", .{e});
}

fn clearLocked() void {
    _ = setStr(&st.saved.cookies, null);
    _ = setStr(&st.saved.auth_token, null);
    _ = setStr(&st.saved.ct0, null);
    _ = setStr(&st.saved.account, null);
}

// ---------------------------------------------------------------- browser document

fn writeDocLocked(jw: *Jw) !void {
    try jw.obj();
    try jw.kBool("connected", st.saved.auth_token != null and st.saved.ct0 != null);
    try jw.kRaw("account", st.saved.account);
    try jw.kInt("opsCount", @intCast(st.ops.count()));
    try jw.kOptStr("error", st.err);
    try jw.kOptStr("errorCode", st.err_code);
    try jw.end();
}

pub fn writeDoc(_: Allocator, jw: *Jw) !void {
    lock();
    defer unlock();
    try writeDocLocked(jw);
}

pub fn publish() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    var jw: Jw = undefined;
    jw.init(a);
    lock();
    writeDocLocked(&jw) catch {
        unlock();
        return;
    };
    const doc = jw.written();
    const changed = setStr(&st.last_doc, doc);
    unlock();
    if (!changed) return;
    const msg = std.fmt.allocPrint(a, "{{\"t\":\"twitter\",\"doc\":{s}}}", .{doc}) catch return;
    f().broadcast(msg);
}

// ---------------------------------------------------------------- cookie & ID helpers

pub const ParsedTwitterAuth = struct {
    cookies: []u8,
    auth_token: ?[]u8 = null,
    ct0: ?[]u8 = null,
};

fn parseTwitterCookieJson(a: Allocator, trimmed: []const u8) !?[]u8 {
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
            if (std.mem.find(u8, dom, "x.com") == null and std.mem.find(u8, dom, "twitter.com") == null) continue;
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

fn parseTwitterNetscape(a: Allocator, trimmed: []const u8) !?[]u8 {
    if (std.mem.findScalar(u8, trimmed, '\t') == null or std.mem.findScalar(u8, trimmed, '\n') == null) return null;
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
        if (std.mem.find(u8, domain, "x.com") == null and std.mem.find(u8, domain, "twitter.com") == null) continue;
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

fn cleanTokenInput(raw: []const u8, name: []const u8) []const u8 {
    var s = std.mem.trim(u8, raw, " \t\r\n;'\"");
    if (s.len > name.len + 1 and std.ascii.eqlIgnoreCase(s[0..name.len], name) and s[name.len] == '=') {
        s = std.mem.trim(u8, s[name.len + 1 ..], " \t\r\n;'\"");
    }
    return s;
}

fn extractXCsrfFromRaw(a: Allocator, raw: []const u8) ?[]u8 {
    var pos: usize = 0;
    while (pos < raw.len) {
        const nl = std.mem.findScalarPos(u8, raw, pos, '\n') orelse raw.len;
        const line = raw[pos..nl];
        pos = if (nl < raw.len) nl + 1 else raw.len;
        // Case-insensitive search for "x-csrf-token"
        var i: usize = 0;
        const needle = "x-csrf-token";
        while (i + needle.len <= line.len) : (i += 1) {
            if (std.ascii.eqlIgnoreCase(line[i .. i + needle.len], needle)) {
                var j = i + needle.len;
                while (j < line.len and (line[j] == ' ' or line[j] == '\t' or line[j] == ':' or line[j] == '=' or line[j] == '"' or line[j] == '\'' or line[j] == '^')) : (j += 1) {}
                const beg = j;
                while (j < line.len and (std.ascii.isAlphanumeric(line[j]) or line[j] == '-' or line[j] == '_')) : (j += 1) {}
                if (j - beg >= 16) return a.dupe(u8, line[beg..j]) catch null;
                break;
            }
        }
    }
    return null;
}

pub fn parseTwitterAuth(a: Allocator, raw_in: []const u8, explicit_auth: []const u8, explicit_ct0: []const u8) !ParsedTwitterAuth {
    const trimmed = std.mem.trim(u8, raw_in, " \t\r\n");
    var header: []u8 = undefined;
    if (trimmed.len > 0) {
        if (try parseTwitterCookieJson(a, trimmed)) |h| {
            header = h;
        } else if (try parseTwitterNetscape(a, trimmed)) |h| {
            header = h;
        } else {
            const parsed = try youtube.parseCookieInput(a, trimmed);
            if (parsed.auth_user) |au| a.free(au);
            if (parsed.page_id) |pid| a.free(pid);
            if (parsed.visitor_id) |vid| a.free(vid);
            header = parsed.header;
        }
    } else {
        header = try a.dupe(u8, "");
    }
    errdefer a.free(header);

    const ea = cleanTokenInput(explicit_auth, "auth_token");
    const ec = cleanTokenInput(explicit_ct0, "ct0");
    const found_a_slice = if (ea.len > 0) ea else youtube.findCookieValue(header, "auth_token");
    const auth_token = if (found_a_slice) |x| try a.dupe(u8, x) else null;
    errdefer if (auth_token) |x| a.free(x);

    const found_c_slice = if (ec.len > 0) ec else youtube.findCookieValue(header, "ct0");
    const ct0 = if (found_c_slice) |x| try a.dupe(u8, x) else if (trimmed.len > 0) extractXCsrfFromRaw(a, trimmed) else null;
    errdefer if (ct0) |x| a.free(x);

    // Ensure Cookie header always carries auth_token and ct0 cleanly
    if (auth_token) |at| {
        const has_at = youtube.findCookieValue(header, "auth_token") != null;
        const has_ct = youtube.findCookieValue(header, "ct0") != null;
        if (header.len == 0) {
            a.free(header);
            header = if (ct0) |ct|
                try std.fmt.allocPrint(a, "auth_token={s}; ct0={s}", .{ at, ct })
            else
                try std.fmt.allocPrint(a, "auth_token={s}", .{at});
        } else if (!has_at or (ct0 != null and !has_ct)) {
            const old = header;
            defer a.free(old);
            header = if (!has_at and ct0 != null and !has_ct)
                try std.fmt.allocPrint(a, "{s}; auth_token={s}; ct0={s}", .{ old, at, ct0.? })
            else if (!has_at)
                try std.fmt.allocPrint(a, "{s}; auth_token={s}", .{ old, at })
            else
                try std.fmt.allocPrint(a, "{s}; ct0={s}", .{ old, ct0.? });
        }
    }

    return .{
        .cookies = header,
        .auth_token = auth_token,
        .ct0 = ct0,
    };
}

pub fn validTweetId(s: []const u8) bool {
    if (s.len == 0 or s.len > 24) return false;
    for (s) |ch| if (!std.ascii.isDigit(ch)) return false;
    return true;
}

pub fn validHandle(s: []const u8) bool {
    if (s.len == 0 or s.len > 32) return false;
    for (s) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '_')) return false;
    return true;
}

// ---------------------------------------------------------------- HTTP

const Resp = struct { status: u16, body: []u8, set_ct0: ?[]u8 = null };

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
    var set_ct0: ?[]u8 = null;
    var hit = resp.head.iterateHeaders();
    while (hit.next()) |h| {
        if (std.ascii.eqlIgnoreCase(h.name, "set-cookie")) {
            if (youtube.findCookieValue(h.value, "ct0")) |v| {
                if (v.len >= 16) set_ct0 = a.dupe(u8, v) catch null;
            }
        }
    }
    var tb: [8192]u8 = undefined;
    const rd = resp.reader(&tb);
    const b = rd.allocRemaining(a, .limited(16 << 20)) catch return error.ReadFailed;
    return .{ .status = status, .body = b, .set_ct0 = set_ct0 };
}

fn xApiSend(a: Allocator, method: std.http.Method, url: []const u8, ctype: ?[]const u8, payload: ?[]const u8, cookie_ov: ?[]const u8, ct0_ov: ?[]const u8) !Resp {
    var ck: ?[]u8 = null;
    var ct0: ?[]u8 = null;
    if (cookie_ov != null and ct0_ov != null) {
        ck = try a.dupe(u8, cookie_ov.?);
        ct0 = try a.dupe(u8, ct0_ov.?);
    } else {
        lock();
        if (st.saved.cookies) |x| ck = try a.dupe(u8, x);
        if (st.saved.ct0) |x| ct0 = try a.dupe(u8, x);
        unlock();
    }
    if (ck == null or ct0 == null) return error.NotConnected;

    const extra = [_]std.http.Header{
        .{ .name = "accept", .value = "*/*" },
        .{ .name = "cookie", .value = ck.? },
        .{ .name = "x-csrf-token", .value = ct0.? },
        .{ .name = "x-twitter-auth-type", .value = "OAuth2Session" },
        .{ .name = "x-twitter-active-user", .value = "yes" },
        .{ .name = "x-twitter-client-language", .value = "en" },
        .{ .name = "origin", .value = "https://x.com" },
        .{ .name = "referer", .value = "https://x.com/home" },
        .{ .name = "sec-fetch-dest", .value = "empty" },
        .{ .name = "sec-fetch-mode", .value = "cors" },
        .{ .name = "sec-fetch-site", .value = "same-origin" },
    };
    return httpSend(a, method, url, web_bearer, ctype, payload, &extra);
}

// ---------------------------------------------------------------- GraphQL queryId discovery

/// Scan JS text for queryId/operationName pairs and cache them.
pub fn scanOpsFromJs(js: []const u8) usize {
    var added: usize = 0;
    const needle = "queryId:\"";
    var pos: usize = 0;
    lock();
    defer unlock();
    while (std.mem.findPos(u8, js, pos, needle)) |idx| {
        const q_start = idx + needle.len;
        const q_end = std.mem.findScalarPos(u8, js, q_start, '"') orelse break;
        const qid = js[q_start..q_end];
        const op_needle = "operationName:\"";
        const search_end = @min(js.len, q_end + 48);
        if (std.mem.find(u8, js[q_end..search_end], op_needle)) |rel| {
            const o_start = q_end + rel + op_needle.len;
            if (std.mem.findScalarPos(u8, js, o_start, '"')) |o_end| {
                const op = js[o_start..o_end];
                putOpLocked(op, qid);
                added += 1;
                pos = o_end;
                continue;
            }
        }
        pos = q_end + 1;
    }
    return added;
}

fn harvestOpFromRaw(raw: []const u8) void {
    const marker = "/graphql/";
    const idx = std.mem.find(u8, raw, marker) orelse return;
    const s = raw[idx + marker.len ..];
    const sl = std.mem.findScalar(u8, s, '/') orelse return;
    const qid = s[0..sl];
    const rest = s[sl + 1 ..];
    var end: usize = 0;
    while (end < rest.len and (std.ascii.isAlphanumeric(rest[end]) or rest[end] == '_')) : (end += 1) {}
    const op = rest[0..end];
    if (qid.len >= 10 and op.len >= 4) {
        lock();
        putOpLocked(op, qid);
        unlock();
    }
}

fn isHexStr(s: []const u8) bool {
    if (s.len < 7 or s.len > 20) return false;
    for (s) |ch| if (!((ch >= '0' and ch <= '9') or (ch >= 'a' and ch <= 'f'))) return false;
    return true;
}

/// Extract webpack <digits>:"<chunkName>" and <digits>:"<hexHash>" pairs from x.com/home HTML.
pub fn parseWebpackChunkMaps(a: Allocator, html: []const u8, names: *std.StringHashMapUnmanaged([]const u8), hashes: *std.StringHashMapUnmanaged([]const u8)) void {
    var i: usize = 0;
    while (i + 4 < html.len) : (i += 1) {
        if (html[i] != ':' or html[i + 1] != '"') continue;
        // Look backward for pure digits (preceded by , or {)
        var d_start = i;
        while (d_start > 0 and std.ascii.isDigit(html[d_start - 1])) : (d_start -= 1) {}
        if (d_start == i or i - d_start > 8) continue;
        if (d_start > 0 and html[d_start - 1] != ',' and html[d_start - 1] != '{') continue;
        const cid = html[d_start..i];
        const v_start = i + 2;
        const v_end = std.mem.findScalarPos(u8, html, v_start, '"') orelse break;
        const val = html[v_start..v_end];
        if (isHexStr(val)) {
            hashes.put(a, cid, val) catch {};
        } else if (std.mem.find(u8, val, "HomeTimeline") != null or std.mem.find(u8, val, "Bookmarks") != null) {
            names.put(a, cid, val) catch {};
        }
        i = v_end;
    }
}

fn discoverGraphqlOps(a: Allocator, force: bool) void {
    discover_mu.lockUncancelable(util.io);
    defer discover_mu.unlock(util.io);
    lock();
    const fresh = !force and st.ops.count() >= 10 and util.nowMs() - st.ops_at < ops_ttl_ms;
    const ck = if (st.saved.cookies) |c| a.dupe(u8, c) catch null else null;
    unlock();
    if (fresh or ck == null) return;

    const extra = [_]std.http.Header{
        .{ .name = "accept", .value = "text/html,application/xhtml+xml" },
        .{ .name = "cookie", .value = ck.? },
    };
    const hr = httpSend(a, .GET, "https://x.com/home", null, null, null, &extra) catch return;
    if (hr.status != 200) return;

    // 1. Scan direct main.*.js script tags
    var pos: usize = 0;
    const prefix = "https://abs.twimg.com/";
    var fetched: usize = 0;
    while (std.mem.findPos(u8, hr.body, pos, prefix)) |idx| {
        var end = idx + prefix.len;
        while (end < hr.body.len and hr.body[end] != '"' and hr.body[end] != '\'' and hr.body[end] != '<' and hr.body[end] != ' ') : (end += 1) {}
        const url = hr.body[idx..end];
        pos = end;
        if (!std.mem.endsWith(u8, url, ".js")) continue;
        if (std.mem.find(u8, url, "/main.") == null and std.mem.find(u8, url, "api.") == null) continue;
        if (fetched >= 3) break;
        fetched += 1;
        const jr = httpSend(a, .GET, url, null, null, null, &.{}) catch continue;
        if (jr.status == 200) _ = scanOpsFromJs(jr.body);
    }

    // 2. Parse webpack chunkId->name and chunkId->hash maps in x.com/home HTML to fetch
    //    HomeTimeline / HomeLatestTimeline / Bookmarks chunks automatically.
    var names: std.StringHashMapUnmanaged([]const u8) = .empty;
    var hashes: std.StringHashMapUnmanaged([]const u8) = .empty;
    parseWebpackChunkMaps(a, hr.body, &names, &hashes);
    var nit = names.iterator();
    var chunk_fetches: usize = 0;
    while (nit.next()) |e| {
        if (chunk_fetches >= 8) break;
        const hsh = hashes.get(e.key_ptr.*) orelse continue;
        const nm = e.value_ptr.*;
        const url = std.fmt.allocPrint(a, "https://abs.twimg.com/responsive-web/client-web/{s}.{s}a.js", .{ nm, hsh }) catch continue;
        chunk_fetches += 1;
        const jr = httpSend(a, .GET, url, null, null, null, &.{}) catch continue;
        if (jr.status == 200) _ = scanOpsFromJs(jr.body);
    }

    lock();
    st.ops_at = util.nowMs();
    const n_ops = st.ops.count();
    unlock();
    std.log.info("twitter: discovered {d} live GraphQL operations", .{n_ops});
}

fn getOpId(a: Allocator, op: []const u8) ?[]u8 {
    lock();
    const existing = if (st.ops.get(op)) |v| a.dupe(u8, v) catch null else null;
    unlock();
    if (existing != null) return existing;
    discoverGraphqlOps(a, false);
    lock();
    defer unlock();
    return if (st.ops.get(op)) |v| a.dupe(u8, v) catch null else null;
}

fn gqlGet(a: Allocator, op: []const u8, vars_json: []const u8, feats_json: []const u8) !Value {
    var qid = getOpId(a, op) orelse return error.OpNotFound;
    var attempt: u8 = 0;
    while (attempt < 2) : (attempt += 1) {
        const qs = try youtube.form(a, &.{
            .{ "variables", vars_json },
            .{ "features", feats_json },
        });
        const url = try std.fmt.allocPrint(a, "https://x.com/i/api/graphql/{s}/{s}?{s}", .{ qid, op, qs });
        const r = try xApiSend(a, .GET, url, null, null, null, null);
        if (r.status == 200) {
            return std.json.parseFromSliceLeaky(Value, a, r.body, .{ .max_value_len = std.math.maxInt(u32) }) catch return error.BadJson;
        }
        if (r.status == 404 and attempt == 0) {
            discoverGraphqlOps(a, true);
            qid = getOpId(a, op) orelse return error.OpNotFound;
            continue;
        }
        if (r.status == 401 or r.status == 403) return error.Unauthorized;
        return error.UpstreamError;
    }
    return error.UpstreamError;
}

fn gqlPost(a: Allocator, op: []const u8, vars_json: []const u8, include_features: bool) !Value {
    var qid = getOpId(a, op) orelse return error.OpNotFound;
    var attempt: u8 = 0;
    while (attempt < 2) : (attempt += 1) {
        const url = try std.fmt.allocPrint(a, "https://x.com/i/api/graphql/{s}/{s}", .{ qid, op });
        const payload = if (include_features)
            try std.fmt.allocPrint(a, "{{\"variables\":{s},\"features\":{s},\"queryId\":{f}}}", .{ vars_json, gql_features, std.json.fmt(qid, .{}) })
        else
            try std.fmt.allocPrint(a, "{{\"variables\":{s},\"queryId\":{f}}}", .{ vars_json, std.json.fmt(qid, .{}) });
        const r = try xApiSend(a, .POST, url, "application/json", payload, null, null);
        if (r.status == 200) {
            return std.json.parseFromSliceLeaky(Value, a, r.body, .{ .max_value_len = std.math.maxInt(u32) }) catch return error.BadJson;
        }
        if (r.status == 404 and attempt == 0) {
            discoverGraphqlOps(a, true);
            qid = getOpId(a, op) orelse return error.OpNotFound;
            continue;
        }
        if (r.status == 401 or r.status == 403) return error.Unauthorized;
        return error.UpstreamError;
    }
    return error.UpstreamError;
}

// ---------------------------------------------------------------- Tweet normalization

pub const MediaItem = struct {
    kind: []const u8,
    url: []const u8,
    video_url: []const u8 = "",
};

pub const AuthorInfo = struct {
    id: []const u8 = "",
    name: []const u8 = "",
    screen_name: []const u8 = "",
    avatar: []const u8 = "",
    verified: bool = false,
};

pub const TweetItem = struct {
    id: []const u8,
    text: []const u8 = "",
    created_at: []const u8 = "",
    author: AuthorInfo = .{},
    retweeted_by_name: []const u8 = "",
    retweeted_by_handle: []const u8 = "",
    reply_to_handle: []const u8 = "",
    reply_to_id: []const u8 = "",
    likes: i64 = 0,
    retweets: i64 = 0,
    replies: i64 = 0,
    bookmarks: i64 = 0,
    views: []const u8 = "",
    liked: bool = false,
    retweeted: bool = false,
    bookmarked: bool = false,
    media: []const MediaItem = &.{},
    quoted: ?*const TweetItem = null,
};

fn bestMp4Url(media_obj: Value) []const u8 {
    const vi = util.field(media_obj, "video_info") orelse return "";
    const vars = util.arr(vi, "variants") orelse return "";
    var best_url: []const u8 = "";
    var best_br: i64 = -1;
    for (vars) |v| {
        const ct = util.str(v, "content_type") orelse "";
        if (!std.mem.startsWith(u8, ct, "video/mp4")) continue;
        const u = util.str(v, "url") orelse continue;
        const br = util.int(v, "bitrate") orelse 0;
        if (br > best_br) {
            best_br = br;
            best_url = u;
        }
    }
    return best_url;
}

fn extractMediaList(a: Allocator, legacy: Value) []MediaItem {
    const ext = util.field(legacy, "extended_entities") orelse util.field(legacy, "entities") orelse return &.{};
    const arr = util.arr(ext, "media") orelse return &.{};
    var out: std.ArrayList(MediaItem) = .empty;
    for (arr) |m| {
        const t = util.str(m, "type") orelse "photo";
        const img = util.str(m, "media_url_https") orelse "";
        const kind: []const u8 = if (eq(t, "video")) "video" else if (eq(t, "animated_gif")) "gif" else "photo";
        const vurl = if (!eq(kind, "photo")) bestMp4Url(m) else "";
        if (img.len > 0 or vurl.len > 0) {
            out.append(a, .{ .kind = kind, .url = img, .video_url = vurl }) catch {};
        }
    }
    return out.toOwnedSlice(a) catch &.{};
}

fn extractAuthorFromGql(core: ?Value) AuthorInfo {
    var ur = util.field(util.field(core, "user_results"), "result") orelse return .{};
    if (util.field(ur, "user")) |usr| ur = usr;
    const leg = util.field(ur, "legacy");
    const ucore = util.field(ur, "core");
    const av = util.field(ur, "avatar");
    const screen = util.str(leg, "screen_name") orelse util.str(ucore, "screen_name") orelse "";
    const name = util.str(leg, "name") orelse util.str(ucore, "name") orelse screen;
    const img = util.str(leg, "profile_image_url_https") orelse util.str(av, "image_url") orelse "";
    return .{
        .id = util.str(ur, "rest_id") orelse "",
        .name = name,
        .screen_name = screen,
        .avatar = img,
        .verified = (util.boolean(ur, "is_blue_verified") orelse false) or (util.boolean(leg, "verified") orelse false),
    };
}

fn extractGqlTweet(a: Allocator, raw_res: Value, depth: usize) ?TweetItem {
    if (depth > 3) return null;
    var res = raw_res;
    if (eq(util.str(res, "__typename") orelse "", "TweetWithVisibilityResults")) {
        res = util.field(res, "tweet") orelse return null;
    }
    const leg = util.field(res, "legacy") orelse return null;
    const outer_author = extractAuthorFromGql(util.field(res, "core"));

    if (util.field(util.field(leg, "retweeted_status_result"), "result")) |rt_res| {
        if (extractGqlTweet(a, rt_res, depth + 1)) |inner_in| {
            var inner = inner_in;
            inner.retweeted_by_name = outer_author.name;
            inner.retweeted_by_handle = outer_author.screen_name;
            return inner;
        }
    }

    const id = util.str(res, "rest_id") orelse util.str(leg, "id_str") orelse return null;
    if (!validTweetId(id)) return null;

    const note_txt = util.str(util.field(util.field(util.field(res, "note_tweet"), "note_tweet_results"), "result"), "text");
    const text = note_txt orelse util.str(leg, "full_text") orelse "";

    var quoted_ptr: ?*const TweetItem = null;
    if (depth < 2) {
        if (util.field(util.field(res, "quoted_status_result"), "result")) |qres| {
            if (extractGqlTweet(a, qres, depth + 1)) |qt| {
                const slot = a.create(TweetItem) catch null;
                if (slot) |s| {
                    s.* = qt;
                    quoted_ptr = s;
                }
            }
        }
    }

    return .{
        .id = id,
        .text = text,
        .created_at = util.str(leg, "created_at") orelse "",
        .author = outer_author,
        .reply_to_handle = util.str(leg, "in_reply_to_screen_name") orelse "",
        .reply_to_id = util.str(leg, "in_reply_to_status_id_str") orelse "",
        .likes = util.int(leg, "favorite_count") orelse 0,
        .retweets = util.int(leg, "retweet_count") orelse 0,
        .replies = util.int(leg, "reply_count") orelse 0,
        .bookmarks = util.int(leg, "bookmark_count") orelse 0,
        .views = util.str(util.field(res, "views"), "count") orelse "",
        .liked = util.boolean(leg, "favorited") orelse false,
        .retweeted = util.boolean(leg, "retweeted") orelse false,
        .bookmarked = util.boolean(leg, "bookmarked") orelse false,
        .media = extractMediaList(a, leg),
        .quoted = quoted_ptr,
    };
}

const TweetCollector = struct {
    a: Allocator,
    items: std.ArrayList(TweetItem) = .empty,
    seen: std.StringHashMapUnmanaged(void) = .empty,
    cursor: ?[]const u8 = null,
    limit: usize = 40,

    fn walk(self: *TweetCollector, v: Value, depth: usize) void {
        if (depth > 22) return;
        switch (v) {
            .array => |arr| for (arr.items) |el| self.walk(el, depth + 1),
            .object => |obj| {
                if (self.cursor == null) {
                    if (util.str(v, "cursorType")) |ct| {
                        if (eq(ct, "Bottom")) {
                            if (util.str(v, "value")) |val| if (val.len > 0) {
                                self.cursor = val;
                            };
                        }
                    }
                }
                // Skip promoted ads
                if (obj.get("promotedMetadata") != null) return;
                if (util.str(v, "entryId")) |eid| {
                    if (std.mem.startsWith(u8, eid, "promoted-tweet") or std.mem.startsWith(u8, eid, "who-to-follow")) return;
                }
                if (obj.get("tweet_results")) |tr| {
                    if (util.field(tr, "result")) |res| {
                        if (extractGqlTweet(self.a, res, 0)) |tw| {
                            if (!self.seen.contains(tw.id) and self.items.items.len < self.limit) {
                                self.seen.put(self.a, tw.id, {}) catch {};
                                self.items.append(self.a, tw) catch {};
                            }
                        }
                    }
                    return;
                }
                var it = obj.iterator();
                while (it.next()) |e| self.walk(e.value_ptr.*, depth + 1);
            },
            else => {},
        }
    }
};

fn writeTweet(jw: *Jw, t: TweetItem) !void {
    try jw.obj();
    try jw.kStr("id", t.id);
    try jw.kStr("text", t.text);
    try jw.kStr("createdAt", t.created_at);
    try jw.key("author");
    try jw.obj();
    try jw.kStr("id", t.author.id);
    try jw.kStr("name", t.author.name);
    try jw.kStr("screenName", t.author.screen_name);
    try jw.kStr("avatar", t.author.avatar);
    try jw.kBool("verified", t.author.verified);
    try jw.end();
    if (t.retweeted_by_handle.len > 0) {
        try jw.key("retweetedBy");
        try jw.obj();
        try jw.kStr("name", t.retweeted_by_name);
        try jw.kStr("screenName", t.retweeted_by_handle);
        try jw.end();
    } else try jw.kRaw("retweetedBy", null);
    try jw.kOptStr("replyToHandle", if (t.reply_to_handle.len > 0) t.reply_to_handle else null);
    try jw.kOptStr("replyToId", if (t.reply_to_id.len > 0) t.reply_to_id else null);
    try jw.kInt("likes", t.likes);
    try jw.kInt("retweets", t.retweets);
    try jw.kInt("replies", t.replies);
    try jw.kInt("bookmarks", t.bookmarks);
    try jw.kStr("views", t.views);
    try jw.kBool("liked", t.liked);
    try jw.kBool("retweeted", t.retweeted);
    try jw.kBool("bookmarked", t.bookmarked);
    try jw.key("media");
    try jw.arr();
    for (t.media) |m| {
        try jw.obj();
        try jw.kStr("type", m.kind);
        try jw.kStr("url", m.url);
        if (m.video_url.len > 0) try jw.kStr("videoUrl", m.video_url);
        try jw.end();
    }
    try jw.endArr();
    if (t.quoted) |qt| {
        try jw.key("quoted");
        try writeTweet(jw, qt.*);
    } else try jw.kRaw("quoted", null);
    try jw.end();
}

fn extractFxTweet(a: Allocator, tw: Value, depth: usize) ?TweetItem {
    if (depth > 2) return null;
    const id = util.str(tw, "id") orelse return null;
    const auth = util.field(tw, "author");
    var media_list: std.ArrayList(MediaItem) = .empty;
    if (util.field(tw, "media")) |md| {
        for (util.arr(md, "photos") orelse &.{}) |p| {
            if (util.str(p, "url")) |u| media_list.append(a, .{ .kind = "photo", .url = u }) catch {};
        }
        for (util.arr(md, "videos") orelse &.{}) |vid| {
            const vurl = util.str(vid, "url") orelse "";
            const thumb = util.str(vid, "thumbnail_url") orelse "";
            const kind: []const u8 = if (eq(util.str(vid, "type") orelse "", "gif")) "gif" else "video";
            if (vurl.len > 0 or thumb.len > 0) media_list.append(a, .{ .kind = kind, .url = thumb, .video_url = vurl }) catch {};
        }
    }
    var quoted_ptr: ?*const TweetItem = null;
    if (depth < 1) {
        if (util.field(tw, "quote")) |q| {
            if (extractFxTweet(a, q, depth + 1)) |qt| {
                if (a.create(TweetItem) catch null) |slot| {
                    slot.* = qt;
                    quoted_ptr = slot;
                }
            }
        }
    }
    const views_str = if (util.int(tw, "views")) |vn| std.fmt.allocPrint(a, "{d}", .{vn}) catch "" else "";
    return .{
        .id = id,
        .text = util.str(tw, "text") orelse "",
        .created_at = util.str(tw, "created_at") orelse "",
        .author = .{
            .id = util.str(auth, "id") orelse "",
            .name = util.str(auth, "name") orelse "",
            .screen_name = util.str(auth, "screen_name") orelse "",
            .avatar = util.str(auth, "avatar_url") orelse "",
        },
        .reply_to_handle = util.str(tw, "replying_to") orelse "",
        .reply_to_id = util.str(tw, "replying_to_status") orelse "",
        .likes = util.int(tw, "likes") orelse 0,
        .retweets = util.int(tw, "retweets") orelse 0,
        .replies = util.int(tw, "replies") orelse 0,
        .views = views_str,
        .media = media_list.toOwnedSlice(a) catch &.{},
        .quoted = quoted_ptr,
    };
}

fn collectV2Timeline(a: Allocator, v: Value, out: *std.ArrayList(TweetItem), out_cursor: *?[]const u8) void {
    const go = util.field(v, "globalObjects") orelse return;
    const tweets_obj = util.obj(util.field(go, "tweets")) orelse return;
    const users_obj = util.obj(util.field(go, "users")) orelse return;
    var it = tweets_obj.iterator();
    while (it.next()) |e| {
        if (out.items.len >= 40) break;
        const tw = e.value_ptr.*;
        const id = util.str(tw, "id_str") orelse e.key_ptr.*;
        const uid = util.str(tw, "user_id_str") orelse "";
        const u = users_obj.get(uid);
        out.append(a, .{
            .id = id,
            .text = util.str(tw, "full_text") orelse util.str(tw, "text") orelse "",
            .created_at = util.str(tw, "created_at") orelse "",
            .author = .{
                .id = uid,
                .name = util.str(u, "name") orelse "",
                .screen_name = util.str(u, "screen_name") orelse "",
                .avatar = util.str(u, "profile_image_url_https") orelse "",
                .verified = util.boolean(u, "verified") orelse false,
            },
            .likes = util.int(tw, "favorite_count") orelse 0,
            .retweets = util.int(tw, "retweet_count") orelse 0,
            .replies = util.int(tw, "reply_count") orelse 0,
            .liked = util.boolean(tw, "favorited") orelse false,
            .retweeted = util.boolean(tw, "retweeted") orelse false,
            .media = extractMediaList(a, tw),
        }) catch {};
    }
    var col: TweetCollector = .{ .a = a, .limit = 0 };
    col.walk(v, 0);
    if (col.cursor) |c| out_cursor.* = c;
}

// ---------------------------------------------------------------- REST router

pub fn api(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const m = req.method;
    if (s.len == 0 and m == .GET) return respondDoc(req);
    if (s.len == 0) return server.respondError(req, .method_not_allowed, "bad-method", "GET only");
    const sub = s[0];
    if (eq(sub, "session") and m == .POST) return setSession(req, actor);
    if (eq(sub, "session") and m == .DELETE) return clearSession(req, actor);
    if (eq(sub, "feed") and m == .GET) return getFeed(req);
    if (eq(sub, "search") and m == .GET) return getSearch(req);
    if (eq(sub, "user") and m == .GET) return getUser(req);
    if (eq(sub, "tweet") and m == .GET) return getTweet(req);
    if (eq(sub, "like") and m == .POST) return postLike(req, actor);
    if (eq(sub, "retweet") and m == .POST) return postRetweet(req, actor);
    if (eq(sub, "bookmark") and m == .POST) return postBookmark(req, actor);
    if (eq(sub, "post") and m == .POST) return postTweet(req, actor);
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

fn respondDoc(req: *Request) !void {
    var jw: Jw = undefined;
    jw.init(req.a);
    try writeDoc(req.a, &jw);
    return server.respondJson(req, .ok, jw.written());
}

fn replaceCt0InCookies(a: Allocator, cookies: []const u8, new_ct0: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    var it = std.mem.splitScalar(u8, cookies, ';');
    var count: usize = 0;
    var replaced = false;
    while (it.next()) |pair| {
        const p = std.mem.trim(u8, pair, " \t\r\n");
        if (p.len == 0) continue;
        if (count > 0) try out.appendSlice(a, "; ");
        if (std.mem.findScalar(u8, p, '=')) |eqp| {
            const k = std.mem.trim(u8, p[0..eqp], " \t");
            if (eq(k, "ct0")) {
                try out.appendSlice(a, "ct0=");
                try out.appendSlice(a, new_ct0);
                replaced = true;
                count += 1;
                continue;
            }
        }
        try out.appendSlice(a, p);
        count += 1;
    }
    if (!replaced) {
        if (count > 0) try out.appendSlice(a, "; ");
        try out.appendSlice(a, "ct0=");
        try out.appendSlice(a, new_ct0);
    }
    return out.toOwnedSlice(a);
}

fn xErrorSummary(a: Allocator, r: Resp) []const u8 {
    if (std.json.parseFromSliceLeaky(Value, a, r.body, .{})) |v| {
        if (util.arr(v, "errors")) |errs| if (errs.len > 0) {
            const msg = util.str(errs[0], "message") orelse "";
            const code = util.int(errs[0], "code");
            if (msg.len > 0) {
                if (code) |c| return std.fmt.allocPrint(a, "HTTP {d} (code {d}: {s})", .{ r.status, c, msg }) catch msg;
                return std.fmt.allocPrint(a, "HTTP {d} ({s})", .{ r.status, msg }) catch msg;
            }
        };
    } else |_| {}
    return std.fmt.allocPrint(a, "HTTP {d}", .{r.status}) catch "error";
}

fn setSession(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const raw = util.str(v, "raw") orelse "";
    const auth_in = util.str(v, "authToken") orelse "";
    const ct0_in = util.str(v, "ct0") orelse "";
    const parsed = try parseTwitterAuth(a, raw, auth_in, ct0_in);
    const at = parsed.auth_token orelse return server.respondError(req, .bad_request, "twitter/missing-auth-token", "Missing auth_token cookie. Paste Copy as cURL from x.com, Cookie-Editor JSON, or paste auth_token (and ct0) directly.");

    var cookies: []const u8 = parsed.cookies;
    var ct0: []const u8 = parsed.ct0 orelse "";

    // If ct0 was omitted (user only pasted auth_token), bootstrap a fresh ct0 from X's Set-Cookie
    if (ct0.len == 0) {
        const probe = xApiSend(a, .GET, "https://api.x.com/1.1/account/settings.json", null, null, cookies, "00000000000000000000000000000000") catch null;
        if (probe) |pr| if (pr.set_ct0) |fresh| {
            ct0 = fresh;
            cookies = try replaceCt0InCookies(a, cookies, fresh);
        };
    }
    if (ct0.len == 0) {
        return server.respondError(req, .bad_request, "twitter/missing-ct0", "Missing ct0 (CSRF token) cookie. Paste both auth_token and ct0 from DevTools → Application → Cookies → https://x.com (or Copy as cURL).");
    }

    // Verify using X's actual web endpoints (account/settings.json & account/multi/list.json);
    // auto-retry once if X issues a refreshed ct0 via Set-Cookie.
    var screen: ?[]const u8 = null;
    var disp_name: ?[]const u8 = null;
    var avatar: ?[]const u8 = null;
    var uid: ?[]const u8 = null;
    var followers: i64 = 0;
    var following: i64 = 0;
    var verified = false;
    var last_err: []const u8 = "unknown error";

    const verify_urls = [_][]const u8{
        "https://api.x.com/1.1/account/settings.json",
        "https://x.com/i/api/1.1/account/settings.json",
        "https://x.com/i/api/1.1/account/multi/list.json",
        "https://api.x.com/1.1/account/verify_credentials.json?skip_status=true",
    };

    for (verify_urls) |u| {
        var r = xApiSend(a, .GET, u, null, null, cookies, ct0) catch |e| {
            last_err = @errorName(e);
            continue;
        };
        if ((r.status == 403 or r.status == 401) and r.set_ct0 != null and !eq(r.set_ct0.?, ct0)) {
            ct0 = r.set_ct0.?;
            cookies = try replaceCt0InCookies(a, cookies, ct0);
            r = xApiSend(a, .GET, u, null, null, cookies, ct0) catch continue;
        }
        if (r.status == 200) {
            const jv = std.json.parseFromSliceLeaky(Value, a, r.body, .{}) catch continue;
            if (util.str(jv, "screen_name")) |sn| if (sn.len > 0) {
                screen = sn;
                if (util.str(jv, "name")) |nm| disp_name = nm;
                if (util.str(jv, "profile_image_url_https")) |av| avatar = av;
                if (util.str(jv, "id_str")) |id| uid = id;
                if (util.int(jv, "followers_count")) |fc| followers = fc;
                if (util.int(jv, "friends_count")) |fr| following = fr;
                if (util.boolean(jv, "verified")) |vf| verified = vf;
                break;
            };
            if (util.arr(jv, "users")) |users| if (users.len > 0) {
                if (util.str(users[0], "screen_name")) |sn| if (sn.len > 0) {
                    screen = sn;
                    disp_name = util.str(users[0], "name");
                    avatar = util.str(users[0], "avatar_image_url");
                    if (util.int(users[0], "user_id")) |idn| uid = std.fmt.allocPrint(a, "{d}", .{idn}) catch null;
                    break;
                };
            };
        } else {
            last_err = xErrorSummary(a, r);
            std.log.warn("twitter: verify {s} failed: {s}", .{ u, last_err });
        }
    }

    const handle = screen orelse {
        return server.respondError(req, .unauthorized, "twitter/invalid-session", try std.fmt.allocPrint(a, "X rejected the session ({s}). Make sure auth_token and ct0 come from an active x.com login (Application → Cookies → https://x.com).", .{last_err}));
    };

    // Enrich display name, avatar, and follower counts if settings.json only gave screen_name
    if (avatar == null or disp_name == null) {
        if (xApiSend(a, .GET, "https://x.com/i/api/1.1/account/multi/list.json", null, null, cookies, ct0)) |mr| {
            if (mr.status == 200) {
                if (std.json.parseFromSliceLeaky(Value, a, mr.body, .{})) |mv| {
                    for (util.arr(mv, "users") orelse &.{}) |u| {
                        if (std.ascii.eqlIgnoreCase(util.str(u, "screen_name") orelse "", handle)) {
                            if (disp_name == null) disp_name = util.str(u, "name");
                            if (avatar == null) avatar = util.str(u, "avatar_image_url");
                            break;
                        }
                    }
                } else |_| {}
            }
        } else |_| {}
    }
    if (avatar == null or disp_name == null) {
        const fx_url = try std.fmt.allocPrint(a, "https://api.fxtwitter.com/{s}", .{handle});
        if (httpSend(a, .GET, fx_url, null, null, null, &.{.{ .name = "accept", .value = "application/json" }})) |fr| {
            if (fr.status == 200) {
                if (std.json.parseFromSliceLeaky(Value, a, fr.body, .{})) |fv| {
                    if (util.field(fv, "user")) |u| {
                        if (disp_name == null) disp_name = util.str(u, "name");
                        if (avatar == null) avatar = util.str(u, "avatar_url");
                        if (followers == 0) followers = util.int(u, "followers") orelse 0;
                        if (following == 0) following = util.int(u, "following") orelse 0;
                    }
                } else |_| {}
            }
        } else |_| {}
    }

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kOptStr("id", uid);
    try jw.kStr("name", disp_name orelse handle);
    try jw.kStr("screenName", handle);
    try jw.kOptStr("avatar", avatar);
    try jw.kInt("followers", followers);
    try jw.kInt("following", following);
    try jw.kBool("verified", verified);
    try jw.end();

    lock();
    _ = setStr(&st.saved.cookies, cookies);
    _ = setStr(&st.saved.auth_token, at);
    _ = setStr(&st.saved.ct0, ct0);
    _ = setStr(&st.saved.account, jw.written());
    _ = setStr(&st.err, null);
    _ = setStr(&st.err_code, null);
    saveLocked();
    unlock();

    harvestOpFromRaw(raw);
    discoverGraphqlOps(a, true);
    f().store.audit(actor, "twitter.session.connect", null, null, handle, util.nowMs());
    publish();
    return respondDoc(req);
}

fn clearSession(req: *Request, actor: []const u8) !void {
    lock();
    clearLocked();
    _ = setStr(&st.err, null);
    _ = setStr(&st.err_code, null);
    saveLocked();
    unlock();
    f().store.audit(actor, "twitter.session.disconnect", null, null, null, util.nowMs());
    publish();
    return respondDoc(req);
}

fn isConnected() bool {
    lock();
    defer unlock();
    return st.saved.auth_token != null and st.saved.ct0 != null;
}

fn getFeed(req: *Request) !void {
    const a = req.a;
    const tab = util.queryParam(req.query, "tab") orelse "for_you";
    const cursor_raw = util.queryParam(req.query, "cursor");
    const cursor = if (cursor_raw) |c| try util.urlDecode(a, c) else "";

    if (!isConnected()) {
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.kStr("tab", tab);
        try jw.kBool("requiresSignIn", true);
        try jw.kOptStr("cursor", null);
        try jw.key("items");
        try jw.arr();
        try jw.endArr();
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }

    const op: []const u8 = if (eq(tab, "following"))
        "HomeLatestTimeline"
    else if (eq(tab, "bookmarks"))
        "Bookmarks"
    else
        "HomeTimeline";

    const vars = if (cursor.len > 0)
        try std.fmt.allocPrint(a, "{{\"count\":25,\"cursor\":{f},\"includePromotedContent\":false,\"latestControlAvailable\":true,\"requestContext\":\"ptr\",\"withCommunity\":true}}", .{std.json.fmt(cursor, .{})})
    else
        "{\"count\":25,\"includePromotedContent\":false,\"latestControlAvailable\":true,\"requestContext\":\"launch\",\"withCommunity\":true}";

    var items: std.ArrayList(TweetItem) = .empty;
    var next_cursor: ?[]const u8 = null;

    if (gqlGet(a, op, vars, gql_features)) |v| {
        var col: TweetCollector = .{ .a = a, .limit = 40 };
        col.walk(v, 0);
        items = col.items;
        next_cursor = col.cursor;
    } else |_| {
        if (!eq(tab, "bookmarks")) {
            const ep = if (eq(tab, "following"))
                "https://x.com/i/api/2/timeline/home_latest.json?tweet_mode=extended&count=30"
            else
                "https://x.com/i/api/2/timeline/home.json?tweet_mode=extended&count=30";
            const url = if (cursor.len > 0)
                try std.fmt.allocPrint(a, "{s}&{s}", .{ ep, try youtube.form(a, &.{.{ "cursor", cursor }}) })
            else
                ep;
            const r = xApiSend(a, .GET, url, null, null, null, null) catch |e| {
                return server.respondError(req, .bad_gateway, "twitter/feed-failed", try std.fmt.allocPrint(a, "Could not load X timeline: {t}", .{e}));
            };
            if (r.status == 200) {
                if (std.json.parseFromSliceLeaky(Value, a, r.body, .{ .max_value_len = std.math.maxInt(u32) })) |v2| {
                    collectV2Timeline(a, v2, &items, &next_cursor);
                } else |_| {}
            } else if (r.status == 401 or r.status == 403) {
                return server.respondError(req, .unauthorized, "twitter/session-expired", "Your X session expired. Reconnect in Settings → X (Twitter).");
            }
        }
    }

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("tab", tab);
    try jw.kBool("requiresSignIn", false);
    try jw.kOptStr("cursor", next_cursor);
    try jw.key("items");
    try jw.arr();
    for (items.items) |t| try writeTweet(&jw, t);
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn getSearch(req: *Request) !void {
    const a = req.a;
    const raw_q = util.queryParam(req.query, "q") orelse return server.respondError(req, .bad_request, "bad-request", "q required");
    const q = std.mem.trim(u8, try util.urlDecode(a, raw_q), " \t\r\n");
    if (q.len == 0) return server.respondError(req, .bad_request, "bad-request", "q required");
    const product = util.queryParam(req.query, "product") orelse "Top";
    const cursor_raw = util.queryParam(req.query, "cursor");
    const cursor = if (cursor_raw) |c| try util.urlDecode(a, c) else "";

    if (!isConnected()) {
        var jw: Jw = undefined;
        jw.init(a);
        try jw.obj();
        try jw.kStr("q", q);
        try jw.kBool("requiresSignIn", true);
        try jw.kOptStr("cursor", null);
        try jw.key("items");
        try jw.arr();
        try jw.endArr();
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }

    const vars = if (cursor.len > 0)
        try std.fmt.allocPrint(a, "{{\"rawQuery\":{f},\"count\":25,\"cursor\":{f},\"querySource\":\"typed_query\",\"product\":{f}}}", .{ std.json.fmt(q, .{}), std.json.fmt(cursor, .{}), std.json.fmt(product, .{}) })
    else
        try std.fmt.allocPrint(a, "{{\"rawQuery\":{f},\"count\":25,\"querySource\":\"typed_query\",\"product\":{f}}}", .{ std.json.fmt(q, .{}), std.json.fmt(product, .{}) });

    var items: std.ArrayList(TweetItem) = .empty;
    var next_cursor: ?[]const u8 = null;

    if (gqlGet(a, "SearchTimeline", vars, gql_features)) |v| {
        var col: TweetCollector = .{ .a = a, .limit = 40 };
        col.walk(v, 0);
        items = col.items;
        next_cursor = col.cursor;
    } else |_| {
        const qs = try youtube.form(a, &.{ .{ "q", q }, .{ "tweet_mode", "extended" }, .{ "count", "25" }, .{ "query_source", "typed_query" } });
        const url = try std.fmt.allocPrint(a, "https://x.com/i/api/2/search/adaptive.json?{s}", .{qs});
        if (xApiSend(a, .GET, url, null, null, null, null)) |r| {
            if (r.status == 200) {
                if (std.json.parseFromSliceLeaky(Value, a, r.body, .{ .max_value_len = std.math.maxInt(u32) })) |v2| {
                    collectV2Timeline(a, v2, &items, &next_cursor);
                } else |_| {}
            }
        } else |_| {}
    }

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("q", q);
    try jw.kBool("requiresSignIn", false);
    try jw.kOptStr("cursor", next_cursor);
    try jw.key("items");
    try jw.arr();
    for (items.items) |t| try writeTweet(&jw, t);
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn getUser(req: *Request) !void {
    const a = req.a;
    const raw_h = util.queryParam(req.query, "handle") orelse return server.respondError(req, .bad_request, "bad-request", "handle required");
    const handle = std.mem.trim(u8, try util.urlDecode(a, raw_h), " @\t\r\n");
    if (!validHandle(handle)) return server.respondError(req, .bad_request, "twitter/bad-handle", "Invalid X handle.");
    const cursor_raw = util.queryParam(req.query, "cursor");
    const cursor = if (cursor_raw) |c| try util.urlDecode(a, c) else "";

    var user_json: ?[]u8 = null;
    var user_id: ?[]const u8 = null;
    var items: std.ArrayList(TweetItem) = .empty;
    var next_cursor: ?[]const u8 = null;

    if (isConnected()) {
        const uvars = try std.fmt.allocPrint(a, "{{\"screen_name\":{f},\"withSafetyModeUserFields\":true}}", .{std.json.fmt(handle, .{})});
        if (gqlGet(a, "UserByScreenName", uvars, user_features)) |uv| {
            const ur = util.field(util.field(util.field(uv, "data"), "user"), "result");
            const leg = util.field(ur, "legacy");
            user_id = util.str(ur, "rest_id");
            if (leg != null) {
                var ujw: Jw = undefined;
                ujw.init(a);
                try ujw.obj();
                try ujw.kOptStr("id", user_id);
                try ujw.kStr("name", util.str(leg, "name") orelse handle);
                try ujw.kStr("screenName", util.str(leg, "screen_name") orelse handle);
                try ujw.kStr("bio", util.str(leg, "description") orelse "");
                try ujw.kOptStr("avatar", util.str(leg, "profile_image_url_https"));
                try ujw.kOptStr("banner", util.str(leg, "profile_banner_url"));
                try ujw.kInt("followers", util.int(leg, "followers_count") orelse 0);
                try ujw.kInt("following", util.int(leg, "friends_count") orelse 0);
                try ujw.kBool("verified", (util.boolean(ur, "is_blue_verified") orelse false) or (util.boolean(leg, "verified") orelse false));
                try ujw.end();
                user_json = try a.dupe(u8, ujw.written());
            }
        } else |_| {}

        if (user_id) |uid| {
            const tvars = if (cursor.len > 0)
                try std.fmt.allocPrint(a, "{{\"userId\":{f},\"count\":25,\"cursor\":{f},\"includePromotedContent\":false,\"withQuickPromoteEligibilityTweetFields\":true,\"withVoice\":true,\"withV2Timeline\":true}}", .{ std.json.fmt(uid, .{}), std.json.fmt(cursor, .{}) })
            else
                try std.fmt.allocPrint(a, "{{\"userId\":{f},\"count\":25,\"includePromotedContent\":false,\"withQuickPromoteEligibilityTweetFields\":true,\"withVoice\":true,\"withV2Timeline\":true}}", .{std.json.fmt(uid, .{})});
            if (gqlGet(a, "UserTweets", tvars, gql_features)) |tv| {
                var col: TweetCollector = .{ .a = a, .limit = 40 };
                col.walk(tv, 0);
                items = col.items;
                next_cursor = col.cursor;
            } else |_| {}
        }
    }

    if (user_json == null) {
        const fx_url = try std.fmt.allocPrint(a, "https://api.fxtwitter.com/{s}", .{handle});
        if (httpSend(a, .GET, fx_url, null, null, null, &.{.{ .name = "accept", .value = "application/json" }})) |r| {
            if (r.status == 200) {
                if (std.json.parseFromSliceLeaky(Value, a, r.body, .{})) |fv| {
                    if (util.field(fv, "user")) |u| {
                        var ujw: Jw = undefined;
                        ujw.init(a);
                        try ujw.obj();
                        try ujw.kOptStr("id", util.str(u, "id"));
                        try ujw.kStr("name", util.str(u, "name") orelse handle);
                        try ujw.kStr("screenName", util.str(u, "screen_name") orelse handle);
                        try ujw.kStr("bio", util.str(u, "description") orelse "");
                        try ujw.kOptStr("avatar", util.str(u, "avatar_url"));
                        try ujw.kOptStr("banner", util.str(u, "banner_url"));
                        try ujw.kInt("followers", util.int(u, "followers") orelse 0);
                        try ujw.kInt("following", util.int(u, "following") orelse 0);
                        try ujw.kBool("verified", false);
                        try ujw.end();
                        user_json = try a.dupe(u8, ujw.written());
                    }
                } else |_| {}
            }
        } else |_| {}
    }

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kRaw("user", user_json);
    try jw.kBool("requiresSignIn", !isConnected());
    try jw.kOptStr("cursor", next_cursor);
    try jw.key("items");
    try jw.arr();
    for (items.items) |t| try writeTweet(&jw, t);
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

fn getTweet(req: *Request) !void {
    const a = req.a;
    const id = util.queryParam(req.query, "id") orelse return server.respondError(req, .bad_request, "bad-request", "id required");
    if (!validTweetId(id)) return server.respondError(req, .bad_request, "twitter/bad-id", "Invalid tweet ID.");
    const cursor_raw = util.queryParam(req.query, "cursor");
    const cursor = if (cursor_raw) |c| try util.urlDecode(a, c) else "";

    var main_tweet: ?TweetItem = null;
    var replies: std.ArrayList(TweetItem) = .empty;
    var next_cursor: ?[]const u8 = null;

    if (isConnected()) {
        const vars = if (cursor.len > 0)
            try std.fmt.allocPrint(a, "{{\"focalTweetId\":{f},\"cursor\":{f},\"with_rux_injections\":false,\"rankingMode\":\"Relevance\",\"includePromotedContent\":false,\"withCommunity\":true,\"withQuickPromoteEligibilityTweetFields\":true,\"withBirdwatchNotes\":true,\"withVoice\":true}}", .{ std.json.fmt(id, .{}), std.json.fmt(cursor, .{}) })
        else
            try std.fmt.allocPrint(a, "{{\"focalTweetId\":{f},\"with_rux_injections\":false,\"rankingMode\":\"Relevance\",\"includePromotedContent\":false,\"withCommunity\":true,\"withQuickPromoteEligibilityTweetFields\":true,\"withBirdwatchNotes\":true,\"withVoice\":true}}", .{std.json.fmt(id, .{})});
        if (gqlGet(a, "TweetDetail", vars, gql_features)) |v| {
            var col: TweetCollector = .{ .a = a, .limit = 40 };
            col.walk(v, 0);
            next_cursor = col.cursor;
            for (col.items.items) |t| {
                if (eq(t.id, id)) main_tweet = t else try replies.append(a, t);
            }
        } else |_| {}
    }

    if (main_tweet == null) {
        const fx_url = try std.fmt.allocPrint(a, "https://api.fxtwitter.com/i/status/{s}", .{id});
        if (httpSend(a, .GET, fx_url, null, null, null, &.{.{ .name = "accept", .value = "application/json" }})) |r| {
            if (r.status == 200) {
                if (std.json.parseFromSliceLeaky(Value, a, r.body, .{})) |fv| {
                    if (util.field(fv, "tweet")) |tw| {
                        main_tweet = extractFxTweet(a, tw, 0);
                    }
                } else |_| {}
            }
        } else |_| {}
    }

    if (main_tweet == null) {
        return server.respondError(req, .not_found, "twitter/not-found", "Could not load that post (it may be protected or deleted).");
    }

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("tweet");
    try writeTweet(&jw, main_tweet.?);
    try jw.kOptStr("cursor", next_cursor);
    try jw.key("replies");
    try jw.arr();
    for (replies.items) |t| try writeTweet(&jw, t);
    try jw.endArr();
    try jw.end();
    return server.respondJson(req, .ok, jw.written());
}

// ---------------------------------------------------------------- Interactive actions

fn postLike(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const id = util.str(v, "id") orelse return server.respondError(req, .bad_request, "bad-request", "id required");
    const like = util.boolean(v, "like") orelse true;
    if (!validTweetId(id)) return server.respondError(req, .bad_request, "twitter/bad-id", "Invalid tweet ID.");
    if (!isConnected()) return server.respondError(req, .precondition_failed, "twitter/not-signed-in", "Connect your X account in Settings → X (Twitter) to like posts.");

    const op = if (like) "FavoriteTweet" else "UnfavoriteTweet";
    const vars = try std.fmt.allocPrint(a, "{{\"tweet_id\":{f}}}", .{std.json.fmt(id, .{})});
    if (gqlPost(a, op, vars, false)) |_| {} else |_| {
        const ep = if (like) "https://x.com/i/api/1.1/favorites/create.json" else "https://x.com/i/api/1.1/favorites/destroy.json";
        const fb = try youtube.form(a, &.{.{ "id", id }});
        const r = xApiSend(a, .POST, ep, "application/x-www-form-urlencoded", fb, null, null) catch |e| {
            return server.respondError(req, .bad_gateway, "twitter/like-failed", try std.fmt.allocPrint(a, "Could not update like: {t}", .{e}));
        };
        if (r.status < 200 or r.status >= 300) return server.respondError(req, .bad_gateway, "twitter/like-failed", "X rejected the like request.");
    }
    f().store.audit(actor, "twitter.like", null, null, id, util.nowMs());
    return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"liked\":{s}}}", .{if (like) "true" else "false"}));
}

fn postRetweet(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const id = util.str(v, "id") orelse return server.respondError(req, .bad_request, "bad-request", "id required");
    const rt = util.boolean(v, "retweet") orelse true;
    if (!validTweetId(id)) return server.respondError(req, .bad_request, "twitter/bad-id", "Invalid tweet ID.");
    if (!isConnected()) return server.respondError(req, .precondition_failed, "twitter/not-signed-in", "Connect your X account in Settings → X (Twitter) to repost.");

    const op = if (rt) "CreateRetweet" else "DeleteRetweet";
    const vars = if (rt)
        try std.fmt.allocPrint(a, "{{\"tweet_id\":{f},\"dark_request\":false}}", .{std.json.fmt(id, .{})})
    else
        try std.fmt.allocPrint(a, "{{\"source_tweet_id\":{f},\"dark_request\":false}}", .{std.json.fmt(id, .{})});

    if (gqlPost(a, op, vars, false)) |_| {} else |_| {
        const ep = if (rt)
            try std.fmt.allocPrint(a, "https://x.com/i/api/1.1/statuses/retweet/{s}.json", .{id})
        else
            try std.fmt.allocPrint(a, "https://x.com/i/api/1.1/statuses/unretweet/{s}.json", .{id});
        const r = xApiSend(a, .POST, ep, "application/x-www-form-urlencoded", "", null, null) catch |e| {
            return server.respondError(req, .bad_gateway, "twitter/retweet-failed", try std.fmt.allocPrint(a, "Could not repost: {t}", .{e}));
        };
        if (r.status < 200 or r.status >= 300) return server.respondError(req, .bad_gateway, "twitter/retweet-failed", "X rejected the repost request.");
    }
    f().store.audit(actor, "twitter.retweet", null, null, id, util.nowMs());
    return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"retweeted\":{s}}}", .{if (rt) "true" else "false"}));
}

fn postBookmark(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const id = util.str(v, "id") orelse return server.respondError(req, .bad_request, "bad-request", "id required");
    const bm = util.boolean(v, "bookmark") orelse true;
    if (!validTweetId(id)) return server.respondError(req, .bad_request, "twitter/bad-id", "Invalid tweet ID.");
    if (!isConnected()) return server.respondError(req, .precondition_failed, "twitter/not-signed-in", "Connect your X account in Settings → X (Twitter) to bookmark posts.");

    const op = if (bm) "CreateBookmark" else "DeleteBookmark";
    const vars = try std.fmt.allocPrint(a, "{{\"tweet_id\":{f}}}", .{std.json.fmt(id, .{})});
    _ = gqlPost(a, op, vars, false) catch |e| {
        return server.respondError(req, .bad_gateway, "twitter/bookmark-failed", try std.fmt.allocPrint(a, "Could not update bookmark: {t}", .{e}));
    };
    f().store.audit(actor, "twitter.bookmark", null, null, id, util.nowMs());
    return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"bookmarked\":{s}}}", .{if (bm) "true" else "false"}));
}

fn postTweet(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const text = std.mem.trim(u8, util.str(v, "text") orelse "", " \t\r\n");
    const reply_to = std.mem.trim(u8, util.str(v, "replyToId") orelse "", " \t\r\n");
    if (text.len == 0 or text.len > 4000) return server.respondError(req, .bad_request, "bad-request", "Post text required.");
    if (reply_to.len > 0 and !validTweetId(reply_to)) return server.respondError(req, .bad_request, "twitter/bad-id", "Invalid replyToId.");
    if (!isConnected()) return server.respondError(req, .precondition_failed, "twitter/not-signed-in", "Connect your X account in Settings → X (Twitter) to post.");

    const vars = if (reply_to.len > 0)
        try std.fmt.allocPrint(a, "{{\"tweet_text\":{f},\"reply\":{{\"in_reply_to_tweet_id\":{f},\"exclude_reply_user_ids\":[]}},\"dark_request\":false,\"media\":{{\"media_entities\":[],\"possibly_sensitive\":false}},\"semantic_annotation_ids\":[]}}", .{ std.json.fmt(text, .{}), std.json.fmt(reply_to, .{}) })
    else
        try std.fmt.allocPrint(a, "{{\"tweet_text\":{f},\"dark_request\":false,\"media\":{{\"media_entities\":[],\"possibly_sensitive\":false}},\"semantic_annotation_ids\":[]}}", .{std.json.fmt(text, .{})});

    if (gqlPost(a, "CreateTweet", vars, true)) |_| {} else |_| {
        var pairs: [3][2][]const u8 = undefined;
        var n: usize = 0;
        pairs[n] = .{ "status", text };
        n += 1;
        if (reply_to.len > 0) {
            pairs[n] = .{ "in_reply_to_status_id", reply_to };
            n += 1;
            pairs[n] = .{ "auto_populate_reply_metadata", "true" };
            n += 1;
        }
        const fb = try youtube.form(a, pairs[0..n]);
        const r = xApiSend(a, .POST, "https://x.com/i/api/1.1/statuses/update.json", "application/x-www-form-urlencoded", fb, null, null) catch |e| {
            return server.respondError(req, .bad_gateway, "twitter/post-failed", try std.fmt.allocPrint(a, "Could not publish post: {t}", .{e}));
        };
        if (r.status < 200 or r.status >= 300) return server.respondError(req, .bad_gateway, "twitter/post-failed", "X rejected the post.");
    }
    f().store.audit(actor, "twitter.post", null, null, if (reply_to.len > 0) reply_to else "new", util.nowMs());
    return server.respondJson(req, .ok, "{\"ok\":true}");
}

// ---------------------------------------------------------------- tests

test "twitter: multi-format auth_token + ct0 parsing and ID/handle validation" {
    const a = std.testing.allocator;

    const p1 = try parseTwitterAuth(a, "", "auth_token=tok123;", "'ct0=csrf456'");
    defer a.free(p1.cookies);
    defer if (p1.auth_token) |x| a.free(x);
    defer if (p1.ct0) |x| a.free(x);
    try std.testing.expectEqualStrings("tok123", p1.auth_token.?);
    try std.testing.expectEqualStrings("csrf456", p1.ct0.?);
    try std.testing.expectEqualStrings("auth_token=tok123; ct0=csrf456", p1.cookies);

    const p2 = try parseTwitterAuth(a, "curl ^\"https://x.com/i/api/graphql/abc/HomeTimeline^\" -b ^\"auth_token=win_a; ct0=win_c^\"", "", "");
    defer a.free(p2.cookies);
    defer if (p2.auth_token) |x| a.free(x);
    defer if (p2.ct0) |x| a.free(x);
    try std.testing.expectEqualStrings("win_a", p2.auth_token.?);
    try std.testing.expectEqualStrings("win_c", p2.ct0.?);

    const p3 = try parseTwitterAuth(a, "[{\"name\":\"auth_token\",\"value\":\"j_a\",\"domain\":\".x.com\"},{\"name\":\"ct0\",\"value\":\"j_c\",\"domain\":\".x.com\"}]", "", "");
    defer a.free(p3.cookies);
    defer if (p3.auth_token) |x| a.free(x);
    defer if (p3.ct0) |x| a.free(x);
    try std.testing.expectEqualStrings("j_a", p3.auth_token.?);
    try std.testing.expectEqualStrings("j_c", p3.ct0.?);

    const ff = try parseTwitterAuth(a, "curl 'https://x.com/i/api/graphql/abc/HomeTimeline' \\\n  -H 'Cookie: guest_id=1; auth_token=ff_a' \\\n  -H 'x-csrf-token: ff_csrf_token_0123456789abcdef'", "", "");
    defer a.free(ff.cookies);
    defer if (ff.auth_token) |x| a.free(x);
    defer if (ff.ct0) |x| a.free(x);
    try std.testing.expectEqualStrings("ff_a", ff.auth_token.?);
    try std.testing.expectEqualStrings("ff_csrf_token_0123456789abcdef", ff.ct0.?);
    try std.testing.expect(std.mem.find(u8, ff.cookies, "ct0=ff_csrf_token_0123456789abcdef") != null);

    try std.testing.expect(validTweetId("20"));
    try std.testing.expect(!validTweetId("abc"));
    try std.testing.expect(validHandle("OpenAI"));
    try std.testing.expect(!validHandle("bad/handle"));
}

test "twitter: GraphQL tweet & cursor collector" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const sample =
        \\{
        \\  "entries": [
        \\    {
        \\      "tweet_results": {
        \\        "result": {
        \\          "rest_id": "1900000001",
        \\          "core": {"user_results": {"result": {"rest_id": "42", "is_blue_verified": true, "legacy": {"name": "Alice", "screen_name": "alice", "profile_image_url_https": "https://pbs.twimg.com/a.jpg"}}}},
        \\          "legacy": {"id_str": "1900000001", "full_text": "Hello from X!", "favorite_count": 99, "retweet_count": 12, "reply_count": 3, "favorited": true},
        \\          "views": {"count": "1234"}
        \\        }
        \\      }
        \\    },
        \\    {"cursorType": "Bottom", "value": "CUR_BOTTOM_99"}
        \\  ]
        \\}
    ;
    const v = try std.json.parseFromSliceLeaky(Value, a, sample, .{});
    var col: TweetCollector = .{ .a = a };
    col.walk(v, 0);
    try std.testing.expectEqual(@as(usize, 1), col.items.items.len);
    try std.testing.expectEqualStrings("1900000001", col.items.items[0].id);
    try std.testing.expectEqualStrings("alice", col.items.items[0].author.screen_name);
    try std.testing.expectEqualStrings("Hello from X!", col.items.items[0].text);
    try std.testing.expectEqual(@as(i64, 99), col.items.items[0].likes);
    try std.testing.expect(col.items.items[0].liked);
    try std.testing.expectEqualStrings("CUR_BOTTOM_99", col.cursor.?);
}
