//! Repository linking.
//!
//! 1. The scanner asks each machine's agent (git/status) which git repositories its
//!    workspaces and recent session folders live in: branch, upstream, ahead/behind,
//!    dirty counts, HEAD commit, remotes. The hub keeps the latest answer per machine
//!    in memory (f.repos) and pushes {t:"repos"} to live clients.
//! 2. The GitHub poller resolves every GitHub remote it sees through the linked
//!    GitHub accounts (several are allowed: each private repo uses the first account
//!    that can see it, owner routing first), and records repo facts, open pull
//!    requests, recent commits and check status for the default branch and every
//!    locally tracked branch. Conditional requests (ETag) keep it cheap. Results are
//!    pushed as {t:"github"}.
//! Account tokens live only in fleet.db and are never serialized.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const net = @import("net.zig");
const server = @import("server.zig");
const fleet_mod = @import("fleet.zig");
const clickup = @import("clickup.zig");
const Fleet = fleet_mod.Fleet;
const Store = @import("store.zig").Store;
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;
const Account = Store.GithubAccount;

fn f() *Fleet {
    return server.fleet;
}
fn eq(a: []const u8, b: []const u8) bool {
    return std.mem.eql(u8, a, b);
}

var wake_scan: std.atomic.Value(bool) = .init(false);
var wake_gh: std.atomic.Value(bool) = .init(false);
var last_scan_at: std.atomic.Value(i64) = .init(0);

/// Rescan repositories soon (machine connected, workspace added, user asked).
pub fn pokeScan() void {
    wake_scan.store(true, .release);
}
/// Re-poll GitHub soon (accounts changed, user asked).
pub fn pokeGithub() void {
    wake_gh.store(true, .release);
}

fn waitFor(flag: *std.atomic.Value(bool), ms: i64) void {
    var waited: i64 = 0;
    while (waited < ms) : (waited += 500) {
        util.sleepMs(500);
        if (flag.swap(false, .acq_rel)) return;
    }
}

// ---------------------------------------------------------------- scanner

pub fn scanner() void {
    util.sleepMs(3000);
    while (true) {
        // Coalesce bursts of pokes (several machines reconnecting at once).
        const since = util.nowMs() - last_scan_at.load(.acquire);
        if (since < 4000) util.sleepMs(4000 - since);
        scanAll();
        last_scan_at.store(util.nowMs(), .release);
        pokeGithub();
        waitFor(&wake_scan, 120_000);
    }
}

const ScanJob = struct { mid: []const u8, args: []const u8 };

fn scanAll() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const now = util.nowMs();
    const max_age: i64 = 60 * 24 * 3600 * 1000;

    // Snapshot under the lock; parse after.
    const Snap = struct { mid: []const u8, ws: ?[]const u8, sums: [][]const u8 };
    var snaps: std.ArrayList(Snap) = .empty;
    f().lock();
    for (f().links.keys(), f().links.values()) |mid, l| {
        if (!l.alive) continue;
        const caps = l.caps orelse continue;
        if (std.mem.find(u8, caps, "\"git/status\"") == null) continue;
        var sums: std.ArrayList([]const u8) = .empty;
        for (l.sessions.values()) |s| {
            if (s.archived) continue;
            if (s.updated_at != 0 and now - s.updated_at > max_age) continue;
            const sum = s.summary orelse continue;
            sums.append(a, a.dupe(u8, sum) catch continue) catch {};
        }
        snaps.append(a, .{
            .mid = a.dupe(u8, mid) catch continue,
            .ws = if (l.workspaces_raw) |w| a.dupe(u8, w) catch null else null,
            .sums = sums.toOwnedSlice(a) catch &.{},
        }) catch {};
    }
    f().unlock();

    for (snaps.items) |snap| {
        var paths: std.StringArrayHashMapUnmanaged(void) = .empty;
        if (snap.ws) |w| if (std.json.parseFromSliceLeaky(Value, a, w, .{})) |wv| {
            if (util.arr(wv, "items")) |items| for (items) |it| if (util.str(it, "path")) |p| paths.put(a, p, {}) catch {};
        } else |_| {};
        for (snap.sums) |sum| {
            const pv = std.json.parseFromSliceLeaky(Value, a, sum, .{}) catch continue;
            if (util.str(pv, "cwd")) |c| paths.put(a, c, {}) catch {};
        }
        var jw: Jw = undefined;
        jw.init(a);
        jw.obj() catch continue;
        jw.key("paths") catch continue;
        jw.arr() catch continue;
        for (paths.keys(), 0..) |p, i| {
            if (i >= 400) break;
            jw.str(p) catch {};
        }
        jw.endArr() catch continue;
        jw.end() catch continue;
        const r = f().call(a, snap.mid, "git/status", jw.written(), 90_000) catch continue;
        if (!r.ok) continue;
        setMachineRepos(snap.mid, r.body);
    }
}

/// Replace one machine's repository list and tell live clients when it changed.
pub fn setMachineRepos(mid: []const u8, body: []const u8) void {
    const g = util.gpa;
    const now = util.nowMs();
    var changed = false;
    f().lock();
    if (f().repos.getPtr(mid)) |cur| {
        if (!eq(cur.*, body)) {
            if (g.dupe(u8, body)) |copy| {
                g.free(cur.*);
                cur.* = copy;
                changed = true;
            } else |_| {}
        }
    } else if (g.dupe(u8, mid)) |k| {
        if (g.dupe(u8, body)) |copy| {
            f().repos.put(g, k, copy) catch {
                g.free(k);
                g.free(copy);
            };
            changed = true;
        } else |_| g.free(k);
    } else |_| {}
    if (f().repos_scanned_at.getPtr(mid)) |p| p.* = now else if (g.dupe(u8, mid)) |k| f().repos_scanned_at.put(g, k, now) catch g.free(k) else |_| {}
    var msg: ?[]u8 = null;
    if (changed) msg = std.fmt.allocPrint(g, "{{\"t\":\"repos\",\"machineId\":{f},\"repos\":{s},\"scannedAt\":{d}}}", .{ std.json.fmt(mid, .{}), f().repos.get(mid) orelse "null", now }) catch null;
    f().unlock();
    if (msg) |m| {
        defer g.free(m);
        f().broadcast(m);
    }
}

/// Drop a deleted machine's repositories.
pub fn forget(mid: []const u8) void {
    const g = util.gpa;
    f().lock();
    if (f().repos.fetchSwapRemove(mid)) |kv| {
        g.free(kv.key);
        g.free(kv.value);
    }
    if (f().repos_scanned_at.fetchSwapRemove(mid)) |kv| g.free(kv.key);
    f().unlock();
}

// ---------------------------------------------------------------- GitHub HTTP

const CacheEnt = struct { etag: []u8, body: []u8, pass: u64 };
var gh_mu: Io.Mutex = .init;
/// "<account id> <path>" -> last 200 body + its ETag (poller thread only).
var cache: std.StringHashMapUnmanaged(CacheEnt) = .empty;
var pass: u64 = 0;

const Rate = struct { remaining: ?i64 = null, limit: ?i64 = null, reset: ?i64 = null, scopes: ?[]u8 = null, last_error: ?[]u8 = null, repos: i64 = 0 };
/// account id -> latest rate-limit headers and status.
var rates: std.StringArrayHashMapUnmanaged(Rate) = .empty;

const Resp = struct { status: u16, body: []const u8, scopes: ?[]const u8 = null, rate_limited: bool = false };

fn validToken(t: []const u8) bool {
    if (t.len < 8 or t.len > 255) return false;
    for (t) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '_' or ch == '-' or ch == '.')) return false;
    return true;
}

/// GET with one retry: pooled keep-alive connections go stale between polls (GitHub
/// closes idle ones), and a 304 for an evicted cache entry needs an unconditional GET.
fn ghGet(a: Allocator, acct: ?Account, path: []const u8, use_cache: bool) !Resp {
    return ghGetOnce(a, acct, path, use_cache) catch |e| switch (e) {
        error.BadToken => e,
        error.CacheMiss => ghGetOnce(a, acct, path, false),
        else => ghGetOnce(a, acct, path, use_cache),
    };
}

/// The poller owns its own client: one stuck GitHub socket must never wedge the shared
/// client's pool (Cursor, ntfy), and every request gets a fresh connection with a hard
/// socket timeout so a silent peer cannot block the poller forever.
var gh_client: ?std.http.Client = null;
const gh_timeout_s = 20;

fn ghClient() *std.http.Client {
    if (gh_client == null) gh_client = .{ .allocator = util.gpa, .io = util.io };
    return &gh_client.?;
}

/// SO_RCVTIMEO + SO_SNDTIMEO on the request's connection: blocking reads then fail
/// with a timeout instead of waiting on a dead peer.
fn armTimeouts(req: *std.http.Client.Request) void {
    const conn = req.connection orelse return;
    const fd = conn.stream_reader.stream.socket.handle;
    const tv: std.posix.timeval = .{ .sec = gh_timeout_s, .usec = 0 };
    const bytes = std.mem.asBytes(&tv);
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.RCVTIMEO, bytes) catch {};
    std.posix.setsockopt(fd, std.posix.SOL.SOCKET, std.posix.SO.SNDTIMEO, bytes) catch {};
}

fn ghGetOnce(a: Allocator, acct: ?Account, path: []const u8, use_cache: bool) !Resp {
    const url = try std.fmt.allocPrint(a, "https://api.github.com{s}", .{path});
    const ckey = try std.fmt.allocPrint(a, "{s} {s}", .{ if (acct) |x| x.id else "-", path });
    var cached_etag: ?[]u8 = null;
    if (use_cache) {
        gh_mu.lockUncancelable(util.io);
        if (cache.get(ckey)) |c| cached_etag = a.dupe(u8, c.etag) catch null;
        gh_mu.unlock(util.io);
    }
    var hdrs: [3]std.http.Header = undefined;
    var n: usize = 0;
    hdrs[n] = .{ .name = "accept", .value = "application/vnd.github+json" };
    n += 1;
    hdrs[n] = .{ .name = "x-github-api-version", .value = "2022-11-28" };
    n += 1;
    if (cached_etag) |e| {
        hdrs[n] = .{ .name = "if-none-match", .value = e };
        n += 1;
    }
    var auth: ?[]u8 = null;
    if (acct) |x| {
        if (!validToken(x.token)) return error.BadToken;
        auth = try std.fmt.allocPrint(a, "Bearer {s}", .{x.token});
    }
    const uri = try std.Uri.parse(url);
    net.refreshTls(ghClient());
    var req = try ghClient().request(.GET, uri, .{
        .headers = .{
            .authorization = if (auth) |x| .{ .override = x } else .omit,
            .user_agent = .{ .override = "dsh-fleet-hub" },
            .accept_encoding = .{ .override = "identity" },
        },
        .extra_headers = hdrs[0..n],
        .keep_alive = false,
    });
    defer req.deinit();
    armTimeouts(&req);
    try req.sendBodiless();
    var redirect_buf: [8192]u8 = undefined;
    var resp = try req.receiveHead(&redirect_buf);
    const status: u16 = @intCast(@backingInt(resp.head.status));
    var etag: ?[]u8 = null;
    var scopes: ?[]u8 = null;
    var rate: Rate = .{};
    var it = resp.head.iterateHeaders();
    while (it.next()) |h| {
        const v = std.mem.trim(u8, h.value, " \t");
        if (std.ascii.eqlIgnoreCase(h.name, "etag")) etag = try a.dupe(u8, v)
        else if (std.ascii.eqlIgnoreCase(h.name, "x-oauth-scopes")) scopes = try a.dupe(u8, v)
        else if (std.ascii.eqlIgnoreCase(h.name, "x-ratelimit-remaining")) rate.remaining = std.fmt.parseInt(i64, v, 10) catch null
        else if (std.ascii.eqlIgnoreCase(h.name, "x-ratelimit-limit")) rate.limit = std.fmt.parseInt(i64, v, 10) catch null
        else if (std.ascii.eqlIgnoreCase(h.name, "x-ratelimit-reset")) rate.reset = std.fmt.parseInt(i64, v, 10) catch null;
    }
    if (acct) |x| if (rate.remaining != null) recordRate(x.id, rate, scopes);
    const limited = (status == 403 or status == 429) and rate.remaining != null and rate.remaining.? == 0;
    if (status == 304) {
        gh_mu.lockUncancelable(util.io);
        defer gh_mu.unlock(util.io);
        if (cache.getPtr(ckey)) |c| {
            c.pass = pass;
            return .{ .status = 200, .body = try a.dupe(u8, c.body), .scopes = scopes };
        }
        return error.CacheMiss;
    }
    var tb: [8192]u8 = undefined;
    const rd = resp.reader(&tb);
    const body = rd.allocRemaining(a, .limited(8 << 20)) catch return error.ReadFailed;
    if (use_cache and status == 200) if (etag) |e| {
        const g = util.gpa;
        gh_mu.lockUncancelable(util.io);
        defer gh_mu.unlock(util.io);
        const e2 = g.dupe(u8, e) catch null;
        const b2 = g.dupe(u8, body) catch null;
        if (e2 != null and b2 != null) {
            if (cache.getPtr(ckey)) |c| {
                g.free(c.etag);
                g.free(c.body);
                c.* = .{ .etag = e2.?, .body = b2.?, .pass = pass };
            } else if (g.dupe(u8, ckey)) |k| {
                cache.put(g, k, .{ .etag = e2.?, .body = b2.?, .pass = pass }) catch {
                    g.free(k);
                    g.free(e2.?);
                    g.free(b2.?);
                };
            } else |_| {
                g.free(e2.?);
                g.free(b2.?);
            }
        } else {
            if (e2) |x| g.free(x);
            if (b2) |x| g.free(x);
        }
    };
    return .{ .status = status, .body = body, .scopes = scopes, .rate_limited = limited };
}

fn recordRate(id: []const u8, r: Rate, scopes: ?[]const u8) void {
    const g = util.gpa;
    gh_mu.lockUncancelable(util.io);
    defer gh_mu.unlock(util.io);
    const gop = rates.getOrPut(g, id) catch return;
    if (!gop.found_existing) {
        gop.key_ptr.* = g.dupe(u8, id) catch {
            _ = rates.swapRemove(id);
            return;
        };
        gop.value_ptr.* = .{};
    }
    gop.value_ptr.remaining = r.remaining;
    gop.value_ptr.limit = r.limit;
    gop.value_ptr.reset = r.reset;
    if (scopes) |s| {
        if (gop.value_ptr.scopes) |x| g.free(x);
        gop.value_ptr.scopes = g.dupe(u8, s) catch null;
    }
}

fn setAccountError(id: []const u8, msg: ?[]const u8) void {
    const g = util.gpa;
    gh_mu.lockUncancelable(util.io);
    defer gh_mu.unlock(util.io);
    const gop = rates.getOrPut(g, id) catch return;
    if (!gop.found_existing) {
        gop.key_ptr.* = g.dupe(u8, id) catch {
            _ = rates.swapRemove(id);
            return;
        };
        gop.value_ptr.* = .{};
    }
    if (gop.value_ptr.last_error) |x| g.free(x);
    gop.value_ptr.last_error = if (msg) |m| g.dupe(u8, m) catch null else null;
}

fn pruneCache() void {
    const g = util.gpa;
    gh_mu.lockUncancelable(util.io);
    defer gh_mu.unlock(util.io);
    var dead: std.ArrayList([]const u8) = .empty;
    defer dead.deinit(g);
    var it = cache.iterator();
    while (it.next()) |e| if (pass > e.value_ptr.pass + 3) dead.append(g, e.key_ptr.*) catch {};
    for (dead.items) |k| if (cache.fetchRemove(k)) |kv| {
        g.free(kv.value.etag);
        g.free(kv.value.body);
        g.free(kv.key);
    };
}

// ---------------------------------------------------------------- GitHub poller

/// "owner/name" (lowercase) -> account id that last worked for it.
var preferred: std.StringHashMapUnmanaged([]u8) = .empty;
/// "owner/name" (lowercase) -> next time an anonymous (no account) poll is allowed.
var anon_next: std.StringHashMapUnmanaged(i64) = .empty;

const RepoRef = struct {
    owner: []const u8,
    name: []const u8,
    key: []const u8,
    branches: std.StringArrayHashMapUnmanaged(void) = .empty,
};

pub fn githubPoller() void {
    util.sleepMs(6000);
    while (true) {
        const t0 = util.nowMs();
        pollGithub();
        const dt = util.nowMs() - t0;
        if (dt > 30_000) std.log.warn("github poll took {d} ms", .{dt});
        waitFor(&wake_gh, 90_000);
    }
}

fn lowerDup(a: Allocator, s: []const u8) []const u8 {
    const out = a.alloc(u8, s.len) catch return s;
    for (s, 0..) |ch, i| out[i] = std.ascii.toLower(ch);
    return out;
}

fn safeName(s: []const u8) bool {
    if (s.len == 0 or s.len > 100) return false;
    for (s) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_' or ch == '.')) return false;
    return true;
}

fn encQuery(a: Allocator, s: []const u8) ![]u8 {
    var out: std.ArrayList(u8) = .empty;
    for (s) |ch| {
        if (std.ascii.isAlphanumeric(ch) or ch == '-' or ch == '_' or ch == '.' or ch == '~' or ch == '/') {
            try out.append(a, ch);
        } else {
            var b: [3]u8 = undefined;
            _ = try std.fmt.bufPrint(&b, "%{X:0>2}", .{ch});
            try out.appendSlice(a, &b);
        }
    }
    return out.toOwnedSlice(a);
}

fn ownersMatch(acct: Account, owner: []const u8) bool {
    const list = acct.owners orelse return false;
    var it = std.mem.splitScalar(u8, list, ',');
    while (it.next()) |o| if (o.len > 0 and std.ascii.eqlIgnoreCase(o, owner)) return true;
    return false;
}

fn pollGithub() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    pass += 1;
    const accounts = f().store.listGithubAccounts(a) catch &.{};

    // Every GitHub remote seen on any machine, with the branches tracked locally.
    var raws: std.ArrayList([]const u8) = .empty;
    f().lock();
    for (f().repos.values()) |r| raws.append(a, a.dupe(u8, r) catch continue) catch {};
    f().unlock();
    var refs: std.StringArrayHashMapUnmanaged(RepoRef) = .empty;
    for (raws.items) |raw| {
        const v = std.json.parseFromSliceLeaky(Value, a, raw, .{}) catch continue;
        const items = util.arr(v, "items") orelse continue;
        for (items) |it| {
            const gh = util.field(it, "github") orelse continue;
            const owner = util.str(gh, "owner") orelse continue;
            const name = util.str(gh, "name") orelse continue;
            if (!safeName(owner) or !safeName(name)) continue;
            const key = std.fmt.allocPrint(a, "{s}/{s}", .{ lowerDup(a, owner), lowerDup(a, name) }) catch continue;
            const gop = refs.getOrPut(a, key) catch continue;
            if (!gop.found_existing) gop.value_ptr.* = .{ .owner = owner, .name = name, .key = key };
            // A branch tracked on the GitHub remote is worth watching.
            const remote = util.str(gh, "remote") orelse "origin";
            if (util.str(it, "upstream")) |up| if (std.mem.startsWith(u8, up, remote) and up.len > remote.len + 1 and up[remote.len] == '/') {
                gop.value_ptr.branches.put(a, up[remote.len + 1 ..], {}) catch {};
            };
        }
    }

    var jw: Jw = undefined;
    jw.init(a);
    jw.obj() catch return;
    const now = util.nowMs();
    var used: std.StringHashMapUnmanaged(i64) = .empty;
    for (refs.values()) |*r| {
        jw.key(std.fmt.allocPrint(a, "{s}/{s}", .{ r.owner, r.name }) catch continue) catch return;
        const login = pollRepo(a, accounts, r, &jw, now) catch |e| blk: {
            jw.nul() catch {};
            std.log.warn("github {s}: {t}", .{ r.key, e });
            break :blk null;
        };
        if (login) |l| {
            const gop = used.getOrPut(a, l) catch continue;
            if (!gop.found_existing) gop.value_ptr.* = 0;
            gop.value_ptr.* += 1;
        }
    }
    jw.end() catch return;
    pruneCache();

    // Repo counts per account for the settings page.
    gh_mu.lockUncancelable(util.io);
    for (accounts) |acct| if (rates.getPtr(acct.id)) |rt| {
        rt.repos = used.get(acct.id) orelse 0;
    };
    gh_mu.unlock(util.io);

    const g = util.gpa;
    const accts = buildAccountsJson(a) catch "[]";
    f().lock();
    if (f().github_raw) |x| g.free(x);
    f().github_raw = g.dupe(u8, jw.written()) catch null;
    f().github_checked_at = now;
    if (f().github_accounts_raw) |x| g.free(x);
    f().github_accounts_raw = g.dupe(u8, accts) catch null;
    const msg = std.fmt.allocPrint(a, "{{\"t\":\"github\",\"repos\":{s},\"checkedAt\":{d},\"accounts\":{s}}}", .{ f().github_raw orelse "{}", now, accts }) catch null;
    f().unlock();
    if (msg) |m| f().broadcast(m);
    clickup.poke();
}

/// Fetch one repository through the first account that can see it and write its
/// object into jw. Returns the id of the account used (null: anonymous or not found).
fn pollRepo(a: Allocator, accounts: []const Account, r: *RepoRef, jw: *Jw, now: i64) !?[]const u8 {
    const g = util.gpa;
    // Candidate order: owner-routed accounts, the account that worked last time, the
    // rest in the user's order, then anonymous (public repos only, rate-limited hard).
    var cands: std.ArrayList(?Account) = .empty;
    for (accounts) |x| if (ownersMatch(x, r.owner)) try cands.append(a, x);
    if (preferred.get(r.key)) |pid| for (accounts) |x| if (eq(x.id, pid) and !ownersMatch(x, r.owner)) try cands.append(a, x);
    for (accounts) |x| {
        var dup = false;
        for (cands.items) |c| if (c != null and eq(c.?.id, x.id)) {
            dup = true;
        };
        if (!dup) try cands.append(a, x);
    }
    const anon_ok = (anon_next.get(r.key) orelse 0) <= now;
    if (anon_ok) try cands.append(a, null);

    const base = try std.fmt.allocPrint(a, "/repos/{s}/{s}", .{ r.owner, r.name });
    var chosen: ?Account = null;
    var info: ?Value = null;
    var last_status: u16 = 0;
    var last_err: ?[]const u8 = null;
    var transport_failed = false;
    for (cands.items) |c| {
        const res = ghGet(a, c, base, true) catch |e| {
            last_err = @errorName(e);
            transport_failed = true;
            std.log.warn("github {s} via {s}: {t}", .{ r.key, if (c) |x| x.login else "anonymous", e });
            continue;
        };
        if (res.status == 200) {
            info = std.json.parseFromSliceLeaky(Value, a, res.body, .{}) catch null;
            chosen = c;
            break;
        }
        last_status = res.status;
        if (res.rate_limited) last_err = "rate limited";
        if (c) |acct| if (res.status == 401) setAccountError(acct.id, "GitHub rejected this token (401)");
    }
    if (chosen == null and info != null) {
        // Anonymous success: public repo; poll it anonymously at most every 10 minutes.
        const k = g.dupe(u8, r.key) catch null;
        if (k) |kk| {
            if (anon_next.getPtr(kk)) |p| {
                p.* = now + 10 * 60_000;
                g.free(kk);
            } else anon_next.put(g, kk, now + 10 * 60_000) catch g.free(kk);
        }
    }

    try jw.obj();
    try jw.kStr("owner", r.owner);
    try jw.kStr("name", r.name);
    if (info == null) {
        try jw.kOptStr("account", null);
        const msg = if (transport_failed)
            try std.fmt.allocPrint(a, "GitHub unreachable: {s}", .{last_err orelse "unknown error"})
        else if (last_status == 404 or last_status == 401 or last_status == 403)
            try std.fmt.allocPrint(a, "not visible to any linked GitHub account (HTTP {d})", .{last_status})
        else if (!anon_ok and accounts.len == 0)
            "waiting: no GitHub account linked (public repos are polled every 10 minutes)"
        else
            try std.fmt.allocPrint(a, "GitHub unreachable: {s}", .{last_err orelse "unknown error"});
        try jw.kStr("error", msg);
        try jw.kBool("needsAccount", !transport_failed and (last_status == 404 or last_status == 401 or (accounts.len == 0 and last_status == 403)));
        try jw.end();
        return null;
    }
    if (chosen) |c| {
        if (preferred.getPtr(r.key)) |p| {
            if (!eq(p.*, c.id)) if (g.dupe(u8, c.id)) |nid| {
                g.free(p.*);
                p.* = nid;
            } else |_| {};
        } else if (g.dupe(u8, r.key)) |k| {
            if (g.dupe(u8, c.id)) |v| preferred.put(g, k, v) catch {
                g.free(k);
                g.free(v);
            } else |_| g.free(k);
        } else |_| {}
        setAccountError(c.id, null);
    }
    const iv = info.?;
    try jw.kOptStr("account", if (chosen) |c| c.login else null);
    try jw.kOptStr("error", null);
    try jw.kOptStr("fullName", util.str(iv, "full_name"));
    try jw.kBool("private", util.boolean(iv, "private") orelse false);
    try jw.kBool("archived", util.boolean(iv, "archived") orelse false);
    try jw.kOptStr("htmlUrl", util.str(iv, "html_url"));
    try jw.kOptStr("description", util.str(iv, "description"));
    const default_branch = util.str(iv, "default_branch") orelse "main";
    try jw.kStr("defaultBranch", default_branch);
    try jw.kOptStr("pushedAt", util.str(iv, "pushed_at"));
    try jw.kOptInt("openIssues", util.int(iv, "open_issues_count"));
    try jw.kOptInt("stars", util.int(iv, "stargazers_count"));
    try jw.kOptStr("permission", permissionOf(iv));

    // Open pull requests.
    try jw.key("pulls");
    if (ghGet(a, chosen, try std.fmt.allocPrint(a, "{s}/pulls?state=open&per_page=100&sort=updated&direction=desc", .{base}), true)) |res| {
        if (res.status == 200) {
            const pv = std.json.parseFromSliceLeaky(Value, a, res.body, .{}) catch Value{ .array = .init(a) };
            try jw.arr();
            if (pv == .array) for (pv.array.items) |pr| {
                try jw.obj();
                try jw.kOptInt("number", util.int(pr, "number"));
                try jw.kOptStr("title", util.str(pr, "title"));
                try jw.kBool("draft", util.boolean(pr, "draft") orelse false);
                try jw.kOptStr("author", util.str(util.field(pr, "user"), "login"));
                const head = util.field(pr, "head");
                try jw.kOptStr("headRef", util.str(head, "ref"));
                try jw.kOptStr("headSha", util.str(head, "sha"));
                try jw.kOptStr("headRepo", util.str(util.field(head, "repo"), "full_name"));
                try jw.kOptStr("baseRef", util.str(util.field(pr, "base"), "ref"));
                try jw.kOptStr("createdAt", util.str(pr, "created_at"));
                try jw.kOptStr("updatedAt", util.str(pr, "updated_at"));
                try jw.kOptStr("htmlUrl", util.str(pr, "html_url"));
                try jw.key("labels");
                try jw.arr();
                for (util.arr(pr, "labels") orelse &.{}) |lb| {
                    const lname = util.str(lb, "name") orelse continue;
                    try jw.obj();
                    try jw.kStr("name", lname);
                    try jw.kOptStr("color", util.str(lb, "color"));
                    try jw.end();
                }
                try jw.endArr();
                try jw.key("requestedReviewers");
                try jw.arr();
                for (util.arr(pr, "requested_reviewers") orelse &.{}) |rv| {
                    if (util.str(rv, "login")) |login| try jw.str(login);
                }
                try jw.endArr();
                try jw.key("assignees");
                try jw.arr();
                for (util.arr(pr, "assignees") orelse &.{}) |as| {
                    if (util.str(as, "login")) |login| try jw.str(login);
                }
                try jw.endArr();
                // The body carries ClickUp references (the same place ClickUp's integration looks).
                if (util.str(pr, "body")) |body| try jw.kOptStr("body", body[0..@min(body.len, 4000)]);
                try jw.end();
            };
            try jw.endArr();
        } else try jw.nul();
    } else |_| try jw.nul();

    // Default branch plus every branch some machine tracks (bounded).
    var branches: std.ArrayList([]const u8) = .empty;
    try branches.append(a, default_branch);
    for (r.branches.keys()) |b| {
        if (branches.items.len >= 8) break;
        if (!eq(b, default_branch)) try branches.append(a, b);
    }
    // Anonymous: only the default branch, no checks (60 requests/hour).
    if (chosen == null) branches.shrinkRetainingCapacity(1);
    try jw.key("branches");
    try jw.obj();
    for (branches.items) |b| {
        try jw.key(b);
        writeBranch(a, chosen, base, b, jw) catch try jw.nul();
    }
    try jw.end();
    try jw.end();
    return if (chosen) |c| c.id else null;
}

fn permissionOf(iv: Value) ?[]const u8 {
    const p = util.field(iv, "permissions") orelse return null;
    if (util.boolean(p, "admin") orelse false) return "admin";
    if (util.boolean(p, "maintain") orelse false) return "maintain";
    if (util.boolean(p, "push") orelse false) return "write";
    if (util.boolean(p, "triage") orelse false) return "triage";
    if (util.boolean(p, "pull") orelse false) return "read";
    return null;
}

fn firstLine(s: []const u8) []const u8 {
    const end = std.mem.findScalar(u8, s, '\n') orelse s.len;
    return s[0..@min(end, 200)];
}

fn writeBranch(a: Allocator, acct: ?Account, base: []const u8, branch: []const u8, jw: *Jw) !void {
    const res = try ghGet(a, acct, try std.fmt.allocPrint(a, "{s}/commits?sha={s}&per_page=20", .{ base, try encQuery(a, branch) }), true);
    if (res.status != 200) {
        try jw.obj();
        try jw.kStr("error", if (res.status == 404 or res.status == 409) "branch not on GitHub" else try std.fmt.allocPrint(a, "HTTP {d}", .{res.status}));
        try jw.end();
        return;
    }
    const cv = try std.json.parseFromSliceLeaky(Value, a, res.body, .{});
    if (cv != .array) return error.BadResponse;
    try jw.obj();
    try jw.key("commits");
    try jw.arr();
    var head_sha: ?[]const u8 = null;
    for (cv.array.items) |c| {
        const sha = util.str(c, "sha") orelse continue;
        if (head_sha == null) head_sha = sha;
        const cm = util.field(c, "commit");
        try jw.obj();
        try jw.kStr("sha", sha);
        try jw.kStr("message", firstLine(util.str(cm, "message") orelse ""));
        try jw.kOptStr("author", util.str(util.field(c, "author"), "login") orelse util.str(util.field(cm, "author"), "name"));
        try jw.kOptStr("date", util.str(util.field(cm, "committer"), "date") orelse util.str(util.field(cm, "author"), "date"));
        try jw.kOptStr("htmlUrl", util.str(c, "html_url"));
        try jw.end();
    }
    try jw.endArr();
    try jw.key("checks");
    if (head_sha != null and acct != null) {
        writeChecks(a, acct, base, head_sha.?, jw) catch try jw.nul();
    } else try jw.nul();
    try jw.end();
}

fn writeChecks(a: Allocator, acct: ?Account, base: []const u8, sha: []const u8, jw: *Jw) !void {
    var total: i64 = 0;
    var passed: i64 = 0;
    var failed: i64 = 0;
    var pending: i64 = 0;
    var failing: std.ArrayList([]const u8) = .empty;
    var url: ?[]const u8 = null;
    const res = try ghGet(a, acct, try std.fmt.allocPrint(a, "{s}/commits/{s}/check-runs?per_page=100&filter=latest", .{ base, sha }), true);
    if (res.status == 200) {
        const v = try std.json.parseFromSliceLeaky(Value, a, res.body, .{});
        for (util.arr(v, "check_runs") orelse &.{}) |cr| {
            total += 1;
            const st = util.str(cr, "status") orelse "";
            const concl = util.str(cr, "conclusion") orelse "";
            if (!eq(st, "completed")) {
                pending += 1;
            } else if (eq(concl, "failure") or eq(concl, "timed_out") or eq(concl, "action_required") or eq(concl, "startup_failure")) {
                failed += 1;
                if (failing.items.len < 5) try failing.append(a, util.str(cr, "name") orelse "check");
                if (url == null) url = util.str(cr, "html_url");
            } else passed += 1;
        }
    }
    // Commit statuses (older CI integrations) when there are no check runs.
    if (total == 0) {
        const sres = try ghGet(a, acct, try std.fmt.allocPrint(a, "{s}/commits/{s}/status", .{ base, sha }), true);
        if (sres.status == 200) {
            const v = try std.json.parseFromSliceLeaky(Value, a, sres.body, .{});
            for (util.arr(v, "statuses") orelse &.{}) |s| {
                total += 1;
                const st = util.str(s, "state") orelse "";
                if (eq(st, "pending")) pending += 1 else if (eq(st, "success")) passed += 1 else {
                    failed += 1;
                    if (failing.items.len < 5) try failing.append(a, util.str(s, "context") orelse "status");
                    if (url == null) url = util.str(s, "target_url");
                }
            }
        }
    }
    try jw.obj();
    try jw.kStr("sha", sha);
    try jw.kStr("state", if (failed > 0) "failure" else if (pending > 0) "pending" else if (total == 0) "none" else "success");
    try jw.kInt("total", total);
    try jw.kInt("passed", passed);
    try jw.kInt("failed", failed);
    try jw.kInt("pending", pending);
    try jw.key("failing");
    try jw.arr();
    for (failing.items) |x| try jw.str(x);
    try jw.endArr();
    try jw.kOptStr("url", url);
    try jw.end();
}

// ---------------------------------------------------------------- accounts

fn buildAccountsJson(a: Allocator) ![]const u8 {
    const accounts = try f().store.listGithubAccounts(a);
    var jw: Jw = undefined;
    jw.init(a);
    try jw.arr();
    gh_mu.lockUncancelable(util.io);
    defer gh_mu.unlock(util.io);
    for (accounts) |acct| {
        const rt: Rate = rates.get(acct.id) orelse .{};
        try jw.obj();
        try jw.kStr("id", acct.id);
        try jw.kStr("login", acct.login);
        try jw.kOptStr("source", acct.source);
        try jw.kOptStr("scopes", rt.scopes orelse acct.scopes);
        try jw.key("owners");
        try jw.arr();
        if (acct.owners) |o| {
            var it = std.mem.splitScalar(u8, o, ',');
            while (it.next()) |x| if (x.len > 0) try jw.str(x);
        }
        try jw.endArr();
        try jw.kInt("createdAt", acct.created_at);
        try jw.kOptInt("rateRemaining", rt.remaining);
        try jw.kOptInt("rateLimit", rt.limit);
        try jw.kOptInt("rateReset", rt.reset);
        try jw.kInt("repoCount", rt.repos);
        try jw.kOptStr("lastError", rt.last_error);
        try jw.kStr("tokenHint", hint(a, acct.token));
        try jw.end();
    }
    try jw.endArr();
    return jw.written();
}

fn hint(a: Allocator, tok: []const u8) []const u8 {
    const pre = if (std.mem.findScalar(u8, tok, '_')) |i| tok[0..@min(i + 1, 12)] else "";
    return std.fmt.allocPrint(a, "{s}…{s}", .{ pre, tok[tok.len - @min(tok.len, 4) ..] }) catch "…";
}

/// Rebuild the public accounts list and push it (after an account change).
fn publishAccounts() void {
    var arena: std.heap.ArenaAllocator = .init(util.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const accts = buildAccountsJson(a) catch return;
    const g = util.gpa;
    f().lock();
    if (f().github_accounts_raw) |x| g.free(x);
    f().github_accounts_raw = g.dupe(u8, accts) catch null;
    const msg = std.fmt.allocPrint(a, "{{\"t\":\"github\",\"repos\":{s},\"checkedAt\":{d},\"accounts\":{s}}}", .{ f().github_raw orelse "{}", f().github_checked_at, accts }) catch null;
    f().unlock();
    if (msg) |m| f().broadcast(m);
}

const Linked = struct { login: []const u8, scopes: ?[]const u8 };

/// Validate a token against GET /user and store it. Returns the GitHub login.
fn linkToken(a: Allocator, token: []const u8, source: []const u8) !Linked {
    if (!validToken(token)) return error.BadToken;
    const probe: Account = .{ .id = @constCast("probe"), .login = @constCast(""), .token = @constCast(token), .scopes = null, .owners = null, .source = null, .created_at = 0 };
    const res = try ghGet(a, probe, "/user", false);
    if (res.status == 401) return error.Rejected;
    if (res.status != 200) return error.Unreachable;
    const v = try std.json.parseFromSliceLeaky(Value, a, res.body, .{});
    const login = util.str(v, "login") orelse return error.Unreachable;
    const id = try std.fmt.allocPrint(a, "gh_{s}", .{try util.randomHex(a, 5)});
    try f().store.upsertGithubAccount(id, login, token, res.scopes, source, util.nowMs());
    return .{ .login = login, .scopes = res.scopes };
}

fn reqBody(req: *Request) ?Value {
    if (req.body.len == 0) return null;
    return std.json.parseFromSliceLeaky(Value, req.a, req.body, .{}) catch null;
}

fn accountIdOk(s: []const u8) bool {
    if (s.len == 0 or s.len > 40) return false;
    for (s) |ch| if (!(std.ascii.isAlphanumeric(ch) or ch == '_')) return false;
    return true;
}

fn resolveAccountForRepo(a: Allocator, owner: []const u8, name: []const u8) !?Account {
    const accounts = try f().store.listGithubAccounts(a);
    if (accounts.len == 0) return null;
    for (accounts) |x| if (ownersMatch(x, owner)) return x;
    const key = try std.fmt.allocPrint(a, "{s}/{s}", .{ lowerDup(a, owner), lowerDup(a, name) });
    gh_mu.lockUncancelable(util.io);
    const pid = if (preferred.get(key)) |p| a.dupe(u8, p) catch null else null;
    gh_mu.unlock(util.io);
    if (pid) |p| for (accounts) |x| if (eq(x.id, p)) return x;
    return accounts[0];
}

fn ghPost(a: Allocator, acct: Account, path: []const u8, body_json: []const u8) !net.Resp {
    if (!validToken(acct.token)) return error.BadToken;
    const url = try std.fmt.allocPrint(a, "https://api.github.com{s}", .{path});
    const auth = try std.fmt.allocPrint(a, "Bearer {s}", .{acct.token});
    const extra = [_]std.http.Header{
        .{ .name = "accept", .value = "application/vnd.github+json" },
        .{ .name = "x-github-api-version", .value = "2022-11-28" },
    };
    return net.request(a, .POST, url, auth, "application/json", &extra, body_json);
}

fn createPull(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const owner = util.str(v, "owner") orelse return server.respondError(req, .bad_request, "bad-request", "owner required");
    const name = util.str(v, "name") orelse return server.respondError(req, .bad_request, "bad-request", "name required");
    const title = std.mem.trim(u8, util.str(v, "title") orelse "", " \r\n\t");
    const head = std.mem.trim(u8, util.str(v, "head") orelse "", " \r\n\t");
    const base = std.mem.trim(u8, util.str(v, "base") orelse "", " \r\n\t");
    if (!safeName(owner) or !safeName(name)) return server.respondError(req, .bad_request, "bad-request", "invalid owner/name");
    if (title.len == 0 or head.len == 0 or base.len == 0) return server.respondError(req, .bad_request, "bad-request", "title, head and base are required");
    const acct = (try resolveAccountForRepo(a, owner, name)) orelse return server.respondError(req, .precondition_failed, "github/no-account", "link a GitHub account in Settings first");
    const body_txt = util.str(v, "body") orelse "";
    const draft = util.boolean(v, "draft") orelse false;

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("title", title);
    try jw.kStr("head", head);
    try jw.kStr("base", base);
    try jw.kStr("body", body_txt);
    try jw.kBool("draft", draft);
    try jw.end();

    const ep = try std.fmt.allocPrint(a, "/repos/{s}/{s}/pulls", .{ owner, name });
    const res = ghPost(a, acct, ep, jw.written()) catch return server.respondError(req, .bad_gateway, "github/unreachable", "could not reach GitHub API");
    const pv = std.json.parseFromSliceLeaky(Value, a, res.body, .{}) catch null;
    if (res.status < 200 or res.status >= 300) {
        const msg = util.str(pv, "message") orelse "GitHub rejected PR creation";
        return server.respondError(req, .bad_request, "github/pr-failed", msg);
    }
    const num = util.int(pv, "number") orelse 0;
    const html_url = util.str(pv, "html_url") orelse "";
    const detail = try std.fmt.allocPrint(a, "{s}/{s} #{d} ({s} -> {s})", .{ owner, name, num, head, base });
    f().store.audit(actor, "github.pr.create", null, null, detail, util.nowMs());
    pokeGithub();

    var out: Jw = undefined;
    out.init(a);
    try out.obj();
    try out.kBool("ok", true);
    try out.kInt("number", num);
    try out.kStr("title", util.str(pv, "title") orelse title);
    try out.kBool("draft", util.boolean(pv, "draft") orelse draft);
    try out.kStr("htmlUrl", html_url);
    try out.end();
    return server.respondJson(req, .ok, out.written());
}

fn reviewPull(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const owner = util.str(v, "owner") orelse return server.respondError(req, .bad_request, "bad-request", "owner required");
    const name = util.str(v, "name") orelse return server.respondError(req, .bad_request, "bad-request", "name required");
    const number = util.int(v, "number") orelse return server.respondError(req, .bad_request, "bad-request", "number required");
    const event = util.str(v, "event") orelse "COMMENT";
    if (!safeName(owner) or !safeName(name) or number < 1) return server.respondError(req, .bad_request, "bad-request", "invalid pull request reference");
    if (!eq(event, "APPROVE") and !eq(event, "COMMENT") and !eq(event, "REQUEST_CHANGES")) return server.respondError(req, .bad_request, "bad-request", "event must be APPROVE, COMMENT or REQUEST_CHANGES");
    const body_txt = util.str(v, "body") orelse "";
    if (!eq(event, "APPROVE") and std.mem.trim(u8, body_txt, " \r\n\t").len == 0) return server.respondError(req, .bad_request, "bad-request", "review comment body required");
    const acct = (try resolveAccountForRepo(a, owner, name)) orelse return server.respondError(req, .precondition_failed, "github/no-account", "link a GitHub account in Settings first");

    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("event", event);
    if (body_txt.len > 0) try jw.kStr("body", body_txt);
    try jw.end();

    const ep = try std.fmt.allocPrint(a, "/repos/{s}/{s}/pulls/{d}/reviews", .{ owner, name, number });
    const res = ghPost(a, acct, ep, jw.written()) catch return server.respondError(req, .bad_gateway, "github/unreachable", "could not reach GitHub API");
    const pv = std.json.parseFromSliceLeaky(Value, a, res.body, .{}) catch null;
    if (res.status < 200 or res.status >= 300) {
        const msg = util.str(pv, "message") orelse "GitHub rejected PR review";
        return server.respondError(req, .bad_request, "github/review-failed", msg);
    }
    const detail = try std.fmt.allocPrint(a, "{s}/{s} #{d} {s}", .{ owner, name, number, event });
    f().store.audit(actor, "github.pr.review", null, null, detail, util.nowMs());
    pokeGithub();

    var out: Jw = undefined;
    out.init(a);
    try out.obj();
    try out.kBool("ok", true);
    try out.kOptInt("id", util.int(pv, "id"));
    try out.kOptStr("state", util.str(pv, "state"));
    try out.kOptStr("htmlUrl", util.str(pv, "html_url"));
    try out.end();
    return server.respondJson(req, .ok, out.written());
}

/// /api/v1/github/...
pub fn githubApi(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    const m = req.method;
    if (s.len == 1 and eq(s[0], "pulls") and m == .POST) return createPull(req, actor);
    if (s.len == 2 and eq(s[0], "pulls") and eq(s[1], "review") and m == .POST) return reviewPull(req, actor);
    if (s.len == 0 or !eq(s[0], "accounts")) return server.respondError(req, .not_found, "not-found", "unknown endpoint");
    if (s.len == 1 and m == .GET) return server.respondJson(req, .ok, try buildAccountsJson(a));
    if (s.len == 1 and m == .POST) {
        const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        const token = std.mem.trim(u8, util.str(v, "token") orelse "", " \r\n\t");
        const linked = linkToken(a, token, "token") catch |e| return switch (e) {
            error.BadToken => server.respondError(req, .bad_request, "github/bad-token", "that does not look like a GitHub token"),
            error.Rejected => server.respondError(req, .bad_request, "github/rejected", "GitHub rejected this token (401)"),
            else => server.respondError(req, .bad_gateway, "github/unreachable", "could not verify the token with GitHub"),
        };
        f().store.audit(actor, "github.account.link", null, null, linked.login, util.nowMs());
        publishAccounts();
        pokeGithub();
        return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"login\":{f},\"scopes\":{f}}}", .{ std.json.fmt(linked.login, .{}), std.json.fmt(linked.scopes, .{}) }));
    }
    if (s.len == 2 and eq(s[1], "import") and m == .POST) return importGh(req, actor);
    if (s.len == 2 and eq(s[1], "order") and (m == .PUT or m == .POST)) {
        const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
        var ids: std.ArrayList([]const u8) = .empty;
        for (util.arr(v, "ids") orelse &.{}) |x| switch (x) {
            .string => |id| if (accountIdOk(id)) try ids.append(a, id),
            else => {},
        };
        try f().store.setGithubOrder(ids.items);
        publishAccounts();
        pokeGithub();
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    if (s.len == 2 and accountIdOk(s[1])) {
        const id = s[1];
        if (m == .DELETE) {
            try f().store.deleteGithubAccount(id);
            f().store.audit(actor, "github.account.unlink", null, null, id, util.nowMs());
            publishAccounts();
            pokeGithub();
            return server.respondJson(req, .ok, "{\"ok\":true}");
        }
        if (m == .PATCH) {
            const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
            var out: std.ArrayList(u8) = .empty;
            for (util.arr(v, "owners") orelse &.{}) |x| switch (x) {
                .string => |o| {
                    const t = std.mem.trim(u8, o, " ");
                    if (!safeName(t)) continue;
                    if (out.items.len > 0) try out.append(a, ',');
                    for (t) |ch| try out.append(a, std.ascii.toLower(ch));
                },
                else => {},
            };
            try f().store.setGithubOwners(id, if (out.items.len > 0) out.items else null);
            f().store.audit(actor, "github.account.owners", null, null, out.items, util.nowMs());
            publishAccounts();
            pokeGithub();
            return server.respondJson(req, .ok, "{\"ok\":true}");
        }
    }
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

/// Link every account the GitHub CLI on the hub host is logged into (gh auth token -u).
fn importGh(req: *Request, actor: []const u8) !void {
    const a = req.a;
    const st = std.process.run(a, util.io, .{ .argv = &.{ "gh", "auth", "status", "--json", "hosts" }, .stdout_limit = .limited(1 << 20), .stderr_limit = .limited(64 << 10) }) catch
        return server.respondError(req, .precondition_failed, "github/no-gh", "the GitHub CLI (gh) is not available on the hub host");
    const v = std.json.parseFromSliceLeaky(Value, a, st.stdout, .{}) catch
        return server.respondError(req, .precondition_failed, "github/no-gh", "gh auth status gave no account list (is gh >= 2.60 installed and logged in?)");
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("imported");
    try jw.arr();
    var errs: Jw = undefined;
    errs.init(a);
    try errs.arr();
    for (util.arr(util.field(v, "hosts"), "github.com") orelse &.{}) |h| {
        const login = util.str(h, "login") orelse continue;
        if (!safeName(login)) continue;
        const tr = std.process.run(a, util.io, .{ .argv = &.{ "gh", "auth", "token", "--hostname", "github.com", "--user", login }, .stdout_limit = .limited(4096), .stderr_limit = .limited(4096) }) catch {
            try errs.str(login);
            continue;
        };
        if (!tr.term.success()) {
            try errs.str(login);
            continue;
        }
        const linked = linkToken(a, std.mem.trim(u8, tr.stdout, " \r\n\t"), "gh") catch {
            try errs.str(login);
            continue;
        };
        try jw.str(linked.login);
        f().store.audit(actor, "github.account.import", null, null, linked.login, util.nowMs());
    }
    try jw.endArr();
    try errs.endArr();
    try jw.kRaw("failed", errs.written());
    try jw.end();
    publishAccounts();
    pokeGithub();
    return server.respondJson(req, .ok, jw.written());
}

/// /api/v1/repos[...]
pub fn reposApi(req: *Request, s: []const []const u8) !void {
    const a = req.a;
    if (s.len == 0 and req.method == .GET) {
        var jw: Jw = undefined;
        jw.init(a);
        f().lock();
        defer f().unlock();
        try jw.obj();
        try jw.key("machines");
        try jw.obj();
        for (f().repos.keys(), f().repos.values()) |mid, raw| try jw.kRaw(mid, raw);
        try jw.end();
        try jw.kRaw("github", f().github_raw orelse "{}");
        try jw.kInt("checkedAt", f().github_checked_at);
        try jw.end();
        return server.respondJson(req, .ok, jw.written());
    }
    if (s.len == 1 and eq(s[0], "refresh") and req.method == .POST) {
        pokeScan();
        pokeGithub();
        return server.respondJson(req, .ok, "{\"ok\":true}");
    }
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

/// POST /api/v1/machines/{m}/git/worktree {path, branch, base?, pr?, dir?}:
/// create a fresh worktree on that machine (a new branch, or a pull request's head).
pub fn worktreeOn(req: *Request, mid: []const u8, actor: []const u8) !void {
    const a = req.a;
    const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const path = util.str(v, "path") orelse return server.respondError(req, .bad_request, "bad-request", "path required");
    if (path.len == 0 or path.len > 4096) return server.respondError(req, .bad_request, "bad-request", "bad path");
    const branch = util.str(v, "branch") orelse return server.respondError(req, .bad_request, "bad-request", "branch required");
    if (branch.len == 0 or branch.len > 200) return server.respondError(req, .bad_request, "bad-request", "bad branch name");
    const base = util.str(v, "base");
    const dir = util.str(v, "dir");
    if (dir) |d| if (d.len == 0 or d.len > 4096) return server.respondError(req, .bad_request, "bad-request", "bad worktree folder");
    const pr = util.int(v, "pr");
    if (pr) |n| if (n < 1 or n > 99_999_999) return server.respondError(req, .bad_request, "bad-request", "bad pull request number");
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.kStr("path", path);
    try jw.kStr("branch", branch);
    if (base) |b| try jw.kStr("base", b);
    if (dir) |d| try jw.kStr("dir", d);
    if (pr) |n| try jw.kInt("pr", n);
    try jw.end();
    const r = f().call(a, mid, "git/worktree", jw.written(), 120_000) catch |e2| return switch (e2) {
        error.Offline => server.respondError(req, .bad_gateway, "fleet/offline", "machine is offline"),
        error.Timeout => server.respondError(req, .gateway_timeout, "fleet/timeout", "git worktree did not finish in time"),
        else => e2,
    };
    const detail = try std.fmt.allocPrint(a, "{s} -> {s}{s}", .{ path, branch, if (pr) |n| try std.fmt.allocPrint(a, " (PR #{d})", .{n}) else "" });
    f().store.audit(actor, "git.worktree", mid, null, detail, util.nowMs());
    if (!r.ok) return server.respondJson(req, if (r.status == 403) .forbidden else .ok, try std.fmt.allocPrint(a, "{{\"ok\":false,\"error\":{s}}}", .{r.body}));
    pokeScan();
    pokeGithub();
    return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"value\":{s}}}", .{r.body}));
}

/// POST /api/v1/machines/{m}/git/fetch {path}: git fetch on that machine, then refresh.
pub fn fetchOn(req: *Request, mid: []const u8, actor: []const u8) !void {
    const a = req.a;
    const v = reqBody(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
    const path = util.str(v, "path") orelse return server.respondError(req, .bad_request, "bad-request", "path required");
    const args = try std.fmt.allocPrint(a, "{{\"path\":{f}}}", .{std.json.fmt(path, .{})});
    const r = f().call(a, mid, "git/fetch", args, 120_000) catch |e| return switch (e) {
        error.Offline => server.respondError(req, .bad_gateway, "fleet/offline", "machine is offline"),
        error.Timeout => server.respondError(req, .gateway_timeout, "fleet/timeout", "git fetch did not finish in time"),
        else => e,
    };
    f().store.audit(actor, "git.fetch", mid, null, path[0..@min(path.len, 500)], util.nowMs());
    if (!r.ok) return server.respondJson(req, if (r.status == 403) .forbidden else .ok, try std.fmt.allocPrint(a, "{{\"ok\":false,\"error\":{s}}}", .{r.body}));
    pokeScan();
    pokeGithub();
    return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"ok\":true,\"value\":{s}}}", .{r.body}));
}