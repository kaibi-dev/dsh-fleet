//! ClickUp task links for repositories and pull requests.
//!
//! Nothing is stored beyond the link config in the hub's kv store. The poller looks at
//! the GitHub pull requests the hub already knows about (plus local branch names) and
//! finds ClickUp task references the way ClickUp's own GitHub integration does:
//! CU-<id>, #<id>, and custom task ids such as ENG-123 (prefixes are configurable).
//! Each referenced task is fetched from api.clickup.com and reduced to the facts the
//! UI shows beside a PR: name, status, assignee, list and URL. The token never leaves
//! the hub.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const net = @import("net.zig");
const server = @import("server.zig");
const fleet_mod = @import("fleet.zig");
const Fleet = fleet_mod.Fleet;
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;

fn f() *Fleet {
    return server.fleet;
}
fn eq(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}

var wake: std.atomic.Value(bool) = .init(false);

/// Re-check linked tasks soon (config changed, user asked, GitHub poll finished).
pub fn poke() void {
    wake.store(true, .release);
}

fn waitFor(flag: *std.atomic.Value(bool), ms: i64) void {
    var waited: i64 = 0;
    while (waited < ms) : (waited += 500) {
        util.sleepMs(500);
        if (flag.swap(false, .acq_rel)) return;
    }
}

const MAX_REFS = 100;
const OK_TTL_MS: i64 = 3 * 60_000;
const ERR_TTL_MS: i64 = 10 * 60_000;

// ---------------------------------------------------------------- config

const Config = struct {
    api_key: ?[]const u8 = null,
    team_id: ?[]const u8 = null,
    team_name: ?[]const u8 = null,
    prefixes: []const []const u8 = &.{},
    teams: []const Team = &.{},
};

fn cleanPrefix(a: Allocator, s: []const u8) ?[]const u8 {
    const t = std.mem.trim(u8, s, " \t\r\n");
    if (t.len == 0 or t.len > 12) return null;
    const out = a.alloc(u8, t.len) catch return null;
    for (t, 0..) |ch, i| {
        if (!(std.ascii.isAlphanumeric(ch) or ch == '_')) return null;
        out[i] = std.ascii.toUpper(ch);
    }
    return out;
}

fn loadConfig(a: Allocator) Config {
    var cfg: Config = .{};
    const raw = (f().store.kvGet(a, "clickup") catch null) orelse return cfg;
    const p = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch return cfg;
    cfg.api_key = util.str(p, "apiKey");
    cfg.team_id = util.str(p, "teamId");
    cfg.team_name = util.str(p, "teamName");
    if (util.arr(p, "teams")) |ts| {
        var list: std.ArrayList(Team) = .empty;
        for (ts) |t| {
            const id = util.str(t, "id") orelse continue;
            list.append(a, .{ .id = id, .name = util.str(t, "name") orelse "" }) catch {};
        }
        cfg.teams = list.toOwnedSlice(a) catch &.{};
    }
    if (util.arr(p, "prefixes")) |xs| {
        var list: std.ArrayList([]const u8) = .empty;
        for (xs) |x| switch (x) {
            .string => |s| if (cleanPrefix(a, s)) |c| {
                if (list.items.len < 12) list.append(a, c) catch {};
            },
            else => {},
        };
        cfg.prefixes = list.toOwnedSlice(a) catch &.{};
    }
    return cfg;
}

fn saveConfig(a: Allocator, cfg: Config) !void {
    var jw: Jw = undefined;
    jw.init(a);
    defer jw.deinit();
    try jw.obj();
    try jw.kOptStr("apiKey", cfg.api_key);
    try jw.kOptStr("teamId", cfg.team_id);
    try jw.kOptStr("teamName", cfg.team_name);
    try jw.key("teams");
    try jw.arr();
    for (cfg.teams) |t| {
        try jw.obj();
        try jw.kStr("id", t.id);
        try jw.kStr("name", t.name);
        try jw.end();
    }
    try jw.endArr();
    try jw.key("prefixes");
    try jw.arr();
    for (cfg.prefixes) |p| try jw.str(p);
    try jw.endArr();
    try jw.end();
    try f().store.kvSet("clickup", jw.written());
}

// ---------------------------------------------------------------- public document

const EMPTY_DOC = "{\"configured\":false,\"teamId\":null,\"teamName\":null,\"teams\":[],\"tokenHint\":null,\"taskPrefixes\":[],\"tasks\":{},\"checkedAt\":0,\"error\":null}";

fn hint(a: Allocator, tok: []const u8) []const u8 {
    return std.fmt.allocPrint(a, "…{s}", .{tok[tok.len - @min(tok.len, 4) ..]}) catch "…";
}

/// Write the public ClickUp document (no token). `t` adds the live-socket type.
fn writeDoc(a: Allocator, jw: *Jw, cfg: Config, tasks: []const u8, checked_at: i64, err: ?[]const u8, t: ?[]const u8) !void {
    try jw.obj();
    if (t) |tt| try jw.kStr("t", tt);
    try jw.kBool("configured", cfg.api_key != null);
    try jw.kOptStr("teamId", cfg.team_id);
    try jw.kOptStr("teamName", cfg.team_name);
    try jw.key("teams");
    try jw.arr();
    for (cfg.teams) |tm| {
        try jw.obj();
        try jw.kStr("id", tm.id);
        try jw.kStr("name", tm.name);
        try jw.end();
    }
    try jw.endArr();
    try jw.kOptStr("tokenHint", if (cfg.api_key) |k| hint(a, k) else null);
    try jw.key("taskPrefixes");
    try jw.arr();
    for (cfg.prefixes) |p| try jw.str(p);
    try jw.endArr();
    try jw.kRaw("tasks", tasks);
    try jw.kInt("checkedAt", checked_at);
    try jw.kOptStr("error", err);
    try jw.end();
}

/// Rebuild f.clickup_raw and tell live clients.
pub fn publish() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const cfg = loadConfig(a);
    var checked: i64 = 0;
    var err: ?[]u8 = null;
    var tasks: []const u8 = undefined;
    f().lock();
    checked = f().clickup_checked_at;
    tasks = a.dupe(u8, f().clickup_tasks_raw orelse "{}") catch "{}";
    if (f().clickup_error) |x| err = a.dupe(u8, x) catch null;
    f().unlock();

    var doc: Jw = undefined;
    doc.init(a);
    writeDoc(a, &doc, cfg, tasks, checked, err, null) catch return;

    var msg: Jw = undefined;
    msg.init(a);
    writeDoc(a, &msg, cfg, tasks, checked, err, "clickup") catch return;

    const g = util.gpa;
    const copy = g.dupe(u8, doc.written()) catch null;
    f().lock();
    if (f().clickup_raw) |x| g.free(x);
    f().clickup_raw = copy;
    f().unlock();
    if (copy != null) f().broadcast(msg.written());
}

// ---------------------------------------------------------------- reference extraction

const Refs = std.StringArrayHashMapUnmanaged([]const u8);

fn isAlnum(c: u8) bool {
    return std.ascii.isAlphanumeric(c);
}

fn boundaryBefore(s: []const u8, i: usize) bool {
    return i == 0 or !isAlnum(s[i - 1]);
}

fn boundaryAfter(s: []const u8, i: usize) bool {
    return i >= s.len or !isAlnum(s[i]);
}

fn hasLetter(s: []const u8) bool {
    for (s) |c| if (std.ascii.isAlphabetic(c)) return true;
    return false;
}

fn hasDigit(s: []const u8) bool {
    for (s) |c| if (std.ascii.isDigit(c)) return true;
    return false;
}

fn addRef(a: Allocator, refs: *Refs, raw: []const u8) void {
    if (raw.len < 2 or raw.len > 40) return;
    const lower = std.ascii.allocLowerString(a, raw) catch return;
    if (refs.contains(lower)) {
        a.free(lower);
        return;
    }
    const canon = a.dupe(u8, raw) catch {
        a.free(lower);
        return;
    };
    refs.put(a, lower, canon) catch {
        a.free(lower);
        a.free(canon);
    };
}

fn alnumRun(s: []const u8, start: usize, max: usize) usize {
    var i = start;
    while (i < s.len and i - start < max and isAlnum(s[i])) i += 1;
    return i;
}

/// Find CU-<id>, #<id> and <prefix>-<number> references in one text.
fn extract(a: Allocator, refs: *Refs, text: []const u8, prefixes: []const []const u8) void {
    const n = text.len;
    var i: usize = 0;
    while (i < n) : (i += 1) {
        if (!boundaryBefore(text, i)) continue;
        const c = text[i];
        if (c == 'C' or c == 'c') {
            if (i + 3 < n and (text[i + 1] == 'U' or text[i + 1] == 'u') and text[i + 2] == '-') {
                const j = alnumRun(text, i + 3, 24);
                if (j >= i + 6 and boundaryAfter(text, j)) {
                    const raw = std.fmt.allocPrint(a, "CU-{s}", .{text[i + 3 .. j]}) catch {
                        i = j;
                        continue;
                    };
                    addRef(a, refs, raw);
                    i = j;
                    continue;
                }
            }
        }
        if (c == '#') {
            const j = alnumRun(text, i + 1, 24);
            if (j >= i + 6 and boundaryAfter(text, j)) {
                const id = text[i + 1 .. j];
                if (hasLetter(id) and hasDigit(id)) addRef(a, refs, id);
                i = j;
                continue;
            }
        }
        for (prefixes) |p| {
            if (i + p.len + 1 >= n) continue;
            if (!std.ascii.eqlIgnoreCase(text[i .. i + p.len], p)) continue;
            var k = i + p.len;
            if (text[k] != '-') continue;
            k += 1;
            const s0 = k;
            while (k < n and std.ascii.isDigit(text[k]) and k - s0 < 12) k += 1;
            if (k == s0 or !boundaryAfter(text, k)) continue;
            const raw = std.fmt.allocPrint(a, "{s}-{s}", .{ p, text[s0..k] }) catch continue;
            addRef(a, refs, raw);
            i = k - 1;
            break;
        }
    }
}

fn collectRefs(a: Allocator, prefixes: []const []const u8) Refs {
    var refs: Refs = .empty;
    var gh_raw: ?[]u8 = null;
    var repo_raws: std.ArrayList([]u8) = .empty;
    f().lock();
    if (f().github_raw) |x| gh_raw = a.dupe(u8, x) catch null;
    for (f().repos.values()) |x| repo_raws.append(a, a.dupe(u8, x) catch continue) catch {};
    f().unlock();

    if (gh_raw) |raw| if (std.json.parseFromSliceLeaky(Value, a, raw, .{})) |v| {
        if (v == .object) {
            var it = v.object.iterator();
            while (it.next()) |ent| {
                for (util.arr(ent.value_ptr.*, "pulls") orelse &.{}) |pr| {
                    if (util.str(pr, "title")) |s| extract(a, &refs, s, prefixes);
                    if (util.str(pr, "headRef")) |s| extract(a, &refs, s, prefixes);
                    if (util.str(pr, "body")) |s| extract(a, &refs, s[0..@min(s.len, 4000)], prefixes);
                    if (refs.count() >= MAX_REFS) break;
                }
            }
        }
    } else |_| {};

    for (repo_raws.items) |raw| {
        const v = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch continue;
        for (util.arr(v, "items") orelse &.{}) |item| {
            if (util.str(item, "branch")) |s| extract(a, &refs, s, prefixes);
            if (util.str(item, "upstreamBranch")) |s| extract(a, &refs, s, prefixes);
            if (util.field(item, "head")) |head| if (util.str(head, "subject")) |s| extract(a, &refs, s[0..@min(s.len, 400)], prefixes);
            if (refs.count() >= MAX_REFS) break;
        }
    }
    return refs;
}


// ---------------------------------------------------------------- ClickUp HTTP

var cu_client: ?std.http.Client = null;
const cu_timeout_s = 20;

fn cuClient() *std.http.Client {
    if (cu_client == null) cu_client = .{ .allocator = util.gpa, .io = util.io };
    return &cu_client.?;
}

fn armTimeouts(req: *std.http.Client.Request) void {
    const conn = req.connection orelse return;
    const fd = conn.stream_reader.stream.socket.handle;
    const tv: std.posix.timeval = .{ .sec = cu_timeout_s, .usec = 0 };
    const bytes = std.mem.asBytes(&tv);
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.RCVTIMEO, bytes) catch {};
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.SNDTIMEO, bytes) catch {};
}

const Resp = struct { status: u16, body: []const u8 };

fn authHeader(a: Allocator, key: []const u8) ![]const u8 {
    if (std.ascii.startsWithIgnoreCase(key, "bearer ")) return key;
    return a.dupe(u8, key);
}

fn cuGet(a: Allocator, token: []const u8, path: []const u8) !Resp {
    const url = try std.fmt.allocPrint(a, "https://api.clickup.com/api/v2{s}", .{path});
    const auth = try authHeader(a, token);
    const uri = try std.Uri.parse(url);
    net.refreshTls(cuClient());
    var req = try cuClient().request(.GET, uri, .{
        .headers = .{
            .authorization = .{ .override = auth },
            .user_agent = .{ .override = "dsh-fleet-hub" },
            .accept_encoding = .{ .override = "identity" },
        },
        .keep_alive = false,
    });
    defer req.deinit();
    armTimeouts(&req);
    try req.sendBodiless();
    var redirect_buf: [8192]u8 = undefined;
    var resp = try req.receiveHead(&redirect_buf);
    const status: u16 = @intCast(@backingInt(resp.head.status));
    var tb: [8192]u8 = undefined;
    const rd = resp.reader(&tb);
    const body = rd.allocRemaining(a, .limited(4 << 20)) catch return error.ReadFailed;
    return .{ .status = status, .body = body };
}

fn validToken(t: []const u8) bool {
    if (t.len < 8 or t.len > 600) return false;
    for (t) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '_' or ch == '-' or ch == '.' or ch == ':' or ch == ' ')) return false;
    return true;
}

const Team = struct { id: []const u8, name: []const u8 };

fn fetchTeams(a: Allocator, token: []const u8) ![]Team {
    const res = try cuGet(a, token, "/team");
    if (res.status == 401 or res.status == 403) return error.Rejected;
    if (res.status != 200) return error.Unreachable;
    const v = std.json.parseFromSliceLeaky(Value, a, res.body, .{}) catch return error.BadResponse;
    var out: std.ArrayList(Team) = .empty;
    for (util.arr(v, "teams") orelse &.{}) |t| {
        const id = util.str(t, "id") orelse continue;
        const name = util.str(t, "name") orelse "";
        try out.append(a, .{ .id = id, .name = name });
    }
    return out.toOwnedSlice(a);
}

fn msOf(task: Value, key: []const u8) ?i64 {
    const s = util.str(task, key) orelse return null;
    return std.fmt.parseInt(i64, s, 10) catch null;
}

fn normTask(a: Allocator, ref: []const u8, task: Value) ![]u8 {
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kBool("found", true);
    try jw.kStr("ref", ref);
    try jw.kOptStr("id", util.str(task, "id"));
    try jw.kOptStr("customId", util.str(task, "custom_id"));
    try jw.kOptStr("name", util.str(task, "name"));
    try jw.key("status");
    try jw.obj();
    const st = util.field(task, "status");
    try jw.kOptStr("name", util.str(st, "status"));
    try jw.kOptStr("color", util.str(st, "color"));
    try jw.kOptStr("type", util.str(st, "type"));
    try jw.end();
    try jw.kOptStr("url", util.str(task, "url"));
    const list = util.field(task, "list");
    try jw.key("list");
    try jw.obj();
    try jw.kOptStr("id", util.str(list, "id"));
    try jw.kOptStr("name", util.str(list, "name"));
    try jw.end();
    const folder = util.field(task, "folder");
    try jw.key("folder");
    try jw.obj();
    try jw.kOptStr("name", util.str(folder, "name"));
    try jw.end();
    const space = util.field(task, "space");
    try jw.key("space");
    try jw.obj();
    try jw.kOptStr("id", util.str(space, "id"));
    try jw.end();
    try jw.key("assignees");
    try jw.arr();
    for (util.arr(task, "assignees") orelse &.{}) |u| {
        try jw.obj();
        try jw.kOptStr("username", util.str(u, "username") orelse util.str(u, "email"));
        try jw.kOptStr("initials", util.str(u, "initials"));
        try jw.kOptStr("color", util.str(u, "color"));
        try jw.end();
    }
    try jw.endArr();
    const prio = util.field(task, "priority");
    try jw.key("priority");
    if (prio != null and prio.? != .null) {
        try jw.obj();
        try jw.kOptStr("level", util.str(prio, "priority"));
        try jw.kOptStr("color", util.str(prio, "color"));
        try jw.end();
    } else try jw.nul();
    try jw.kOptInt("dueDate", msOf(task, "due_date"));
    try jw.kOptInt("updatedAt", msOf(task, "date_updated"));
    try jw.end();
    return jw.toOwned();
}

fn negTask(a: Allocator, ref: []const u8, msg: []const u8) ![]u8 {
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kBool("found", false);
    try jw.kStr("ref", ref);
    try jw.kStr("error", msg);
    try jw.end();
    return jw.toOwned();
}

fn encPath(a: Allocator, ref: []const u8) ![]const u8 {
    var out: std.ArrayList(u8) = .empty;
    for (ref) |ch| {
        if (std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_' or ch == '.') try out.append(a, ch) else {
            var b: [3]u8 = undefined;
            _ = try std.fmt.bufPrint(&b, "%{X:0>2}", .{ch});
            try out.appendSlice(a, &b);
        }
    }
    return out.toOwnedSlice(a);
}

/// Fetch one task; returns normalized facts (or a normalized "not found" fact).
fn fetchFacts(a: Allocator, cfg: Config, ref: []const u8) ![]u8 {
    const token = cfg.api_key orelse return negTask(a, ref, "ClickUp is not linked");
    const encoded = try encPath(a, ref);
    var paths: [2][]const u8 = undefined;
    var n: usize = 0;
    if (std.mem.startsWith(u8, ref, "CU-")) {
        paths[n] = try std.fmt.allocPrint(a, "/task/{s}", .{encoded});
        n += 1;
        paths[n] = try std.fmt.allocPrint(a, "/task/{s}", .{encoded[3..]});
        n += 1;
    } else if (std.mem.indexOfScalar(u8, ref, '-') != null) {
        const team = cfg.team_id orelse return negTask(a, ref, "no ClickUp workspace selected");
        paths[n] = try std.fmt.allocPrint(a, "/task/{s}?custom_task_ids=true&team_id={s}", .{ encoded, team });
        n += 1;
        paths[n] = try std.fmt.allocPrint(a, "/task/{s}", .{encoded});
        n += 1;
    } else {
        paths[n] = try std.fmt.allocPrint(a, "/task/{s}", .{encoded});
        n += 1;
    }
    var last_status: u16 = 0;
    for (paths[0..n]) |path| {
        const res = cuGet(a, token, path) catch |e| {
            if (e == error.ReadFailed) return negTask(a, ref, "ClickUp unreachable");
            return e;
        };
        last_status = res.status;
        if (res.status == 200) {
            const v = std.json.parseFromSliceLeaky(Value, a, res.body, .{}) catch continue;
            return normTask(a, ref, v);
        }
        if (res.status == 401 or res.status == 403) return negTask(a, ref, "ClickUp rejected the token");
        if (res.status == 429) return negTask(a, ref, "ClickUp rate limit reached");
    }
    const msg = if (last_status == 404) "ClickUp task not found" else try std.fmt.allocPrint(a, "ClickUp HTTP {d}", .{last_status});
    return negTask(a, ref, msg);
}

// ---------------------------------------------------------------- poller

const CacheEnt = struct { at: i64, facts: []u8, found: bool };
var cache: std.StringHashMapUnmanaged(CacheEnt) = .empty;
/// Set by API threads; only the poller clears the map itself.
var cache_clear: std.atomic.Value(bool) = .init(false);

fn clearCache() void {
    cache_clear.store(true, .release);
}

fn clearCacheNow() void {
    const g = util.gpa;
    var it = cache.iterator();
    while (it.next()) |e| {
        g.free(e.key_ptr.*);
        g.free(e.value_ptr.facts);
    }
    cache.deinit(g);
    cache = .empty;
}

pub fn poller() void {
    util.sleepMs(7000);
    while (true) {
        pollOnce() catch |e| std.log.warn("clickup poll: {t}", .{e});
        waitFor(&wake, 120_000);
    }
}

fn pollOnce() !void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const cfg = loadConfig(a);
    if (cache_clear.swap(false, .acq_rel)) clearCacheNow();
    if (cfg.api_key == null) {
        // Nothing to poll: never rebroadcast an unchanged empty document every cycle.
        var empty = false;
        f().lock();
        empty = (f().clickup_tasks_raw == null or eq(f().clickup_tasks_raw.?, "{}")) and f().clickup_error == null;
        f().unlock();
        if (!empty) {
            setState(null, "{}", null);
            publish();
        }
        return;
    }
    const refs = collectRefs(a, cfg.prefixes);
    const now = util.nowMs();
    var err: ?[]const u8 = null;
    var fetched: usize = 0;

    var it = refs.iterator();
    while (it.next()) |e| {
        const key = e.key_ptr.*;
        const ref = e.value_ptr.*;
        var have = false;
        if (cache.get(key)) |c| {
            const ttl = if (c.found) OK_TTL_MS else ERR_TTL_MS;
            if (now - c.at < ttl) have = true;
        }
        if (have) continue;
        if (fetched >= 60) continue;
        const f2 = fetchFacts(a, cfg, ref) catch |e2| blk: {
            err = @errorName(e2);
            break :blk null;
        };
        if (f2 == null) continue;
        fetched += 1;
        const g = util.gpa;
        const keep = g.dupe(u8, f2.?) catch continue;
        const found = std.mem.find(u8, f2.?, "\"found\":true") != null;
        if (cache.getPtr(key)) |c| {
            g.free(c.facts);
            c.* = .{ .at = now, .facts = keep, .found = found };
        } else if (g.dupe(u8, key) catch null) |k| {
            cache.put(g, k, .{ .at = now, .facts = keep, .found = found }) catch {
                g.free(k);
                g.free(keep);
                continue;
            };
        } else {
            g.free(keep);
            continue;
        }
    }

    var out: Jw = undefined;
    out.init(a);
    try out.obj();
    var it2 = refs.iterator();
    while (it2.next()) |e| {
        const key = e.key_ptr.*;
        if (cache.get(key)) |c| {
            try out.key(key);
            try out.raw(c.facts);
        }
    }
    try out.end();
    setState(err, out.written(), null);
    publish();
}

fn setState(err: ?[]const u8, tasks: []const u8, checked: ?i64) void {
    const g = util.gpa;
    f().lock();
    if (f().clickup_tasks_raw) |x| g.free(x);
    f().clickup_tasks_raw = g.dupe(u8, tasks) catch null;
    if (f().clickup_error) |x| g.free(x);
    f().clickup_error = if (err) |e| g.dupe(u8, e) catch null else null;
    f().clickup_checked_at = checked orelse util.nowMs();
    f().unlock();
}

// ---------------------------------------------------------------- REST API

fn reqBody(req: *Request) ?Value {
    if (req.body.len == 0) return null;
    return std.json.parseFromSliceLeaky(Value, req.a, req.body, .{}) catch null;
}

fn prefixesFrom(a: Allocator, v: Value) []const []const u8 {
    var list: std.ArrayList([]const u8) = .empty;
    for (util.arr(v, "prefixes") orelse &.{}) |x| switch (x) {
        .string => |s| if (cleanPrefix(a, s)) |c| {
            if (list.items.len < 12) list.append(a, c) catch {};
        },
        else => {},
    };
    return list.toOwnedSlice(a) catch &.{};
}

fn teamsJson(a: Allocator, teams: []const Team) ![]u8 {
    var jw: Jw = undefined;
    jw.init(a);
    try jw.arr();
    for (teams) |t| {
        try jw.obj();
        try jw.kStr("id", t.id);
        try jw.kStr("name", t.name);
        try jw.end();
    }
    try jw.endArr();
    return jw.toOwned();
}

/// /api/v1/clickup[...]
pub fn api(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    const m = req.method;
    if (s.len == 0 and m == .GET) {
        var raw: ?[]u8 = null;
        f().lock();
        if (f().clickup_raw) |x| raw = a.dupe(u8, x) catch null;
        f().unlock();
        return server.respondJson(req, .ok, raw orelse EMPTY_DOC);
    }
    if (s.len == 1 and eq(s[0], "refresh") and m == .POST) {
        poke();
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    if (s.len == 1 and eq(s[0], "account")) {
        if (m == .DELETE) {
            saveConfig(a, .{}) catch return server.respondError(req, .internal_server_error, "clickup/store", "could not clear the ClickUp config");
            clearCache();
            setState(null, "{}", null);
            publish();
            f().store.audit(actor, "clickup.account.unlink", null, null, null, util.nowMs());
            return server.respondJson(req, .ok, "{\"ok\":true}");
        }
        if (m == .POST) {
            const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
            const token = std.mem.trim(u8, util.str(v, "token") orelse "", " \t\r\n");
            if (!validToken(token)) return server.respondError(req, .bad_request, "clickup/bad-token", "that does not look like a ClickUp API token");
            const teams = fetchTeams(a, token) catch |e| return switch (e) {
                error.Rejected => server.respondError(req, .bad_request, "clickup/rejected", "ClickUp rejected this token (401)"),
                else => server.respondError(req, .bad_gateway, "clickup/unreachable", "could not verify the token with ClickUp"),
            };
            if (teams.len == 0) return server.respondError(req, .bad_request, "clickup/no-workspace", "this token cannot see a ClickUp workspace");
            var team = teams[0];
            if (util.str(v, "teamId")) |want| for (teams) |t| if (eq(t.id, want)) {
                team = t;
            };
            const prefixes = if (util.field(v, "prefixes") != null) prefixesFrom(a, v) else loadConfig(a).prefixes;
            saveConfig(a, .{ .api_key = token, .team_id = team.id, .team_name = team.name, .prefixes = prefixes, .teams = teams }) catch
                return server.respondError(req, .internal_server_error, "clickup/store", "could not save the ClickUp config");
            clearCache();
            poke();
            f().store.audit(actor, "clickup.account.link", null, null, team.name, util.nowMs());
            var jw: Jw = undefined;
            jw.init(a);
            try jw.obj();
            try jw.kBool("ok", true);
            try jw.kRaw("teams", try teamsJson(a, teams));
            try jw.key("team");
            try jw.obj();
            try jw.kStr("id", team.id);
            try jw.kStr("name", team.name);
            try jw.end();
            try jw.kOptStr("tokenHint", hint(a, token));
            try jw.end();
            return server.respondJson(req, .ok, jw.written());
        }
    }
    if (s.len == 1 and eq(s[0], "config") and m == .POST) {
        const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const cur = loadConfig(a);
        if (cur.api_key == null) return server.respondError(req, .precondition_failed, "clickup/not-linked", "link a ClickUp token first");
        var next = cur;
        if (util.str(v, "teamId")) |t| next.team_id = t;
        if (util.str(v, "teamName")) |t| next.team_name = t;
        if (util.field(v, "prefixes") != null) next.prefixes = prefixesFrom(a, v);
        saveConfig(a, next) catch return server.respondError(req, .internal_server_error, "clickup/store", "could not save the ClickUp config");
        clearCache();
        poke();
        f().store.audit(actor, "clickup.config", null, null, req.body[0..@min(req.body.len, 500)], util.nowMs());
        publish();
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

test "clickup reference extraction" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const prefixes = [_][]const u8{ "PROJ", "ENG" };
    var refs: Refs = .empty;
    extract(a, &refs, "fix: CU-1abc2de and #86cxy1 plus proj-42 (not HTTP-2, not #12345678)", &prefixes);
    try std.testing.expect(refs.contains("cu-1abc2de"));
    try std.testing.expect(refs.contains("86cxy1"));
    try std.testing.expect(refs.contains("proj-42"));
    try std.testing.expect(!refs.contains("http-2"));
}

