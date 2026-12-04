//! Hub persistence. The hub stores only what it OWNS: machines, enroll codes, Grok
//! bots and tasks, MCP tokens, hub settings, and the audit log. Conversation state
//! always stays on the owning DSH host.
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;
const sqlite = @import("sqlite.zig");
const util = @import("util.zig");
const Jw = util.Jw;

const schema =
    \\CREATE TABLE IF NOT EXISTS machines (
    \\  id TEXT PRIMARY KEY, label TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    \\  created_at INTEGER NOT NULL, last_seen_at INTEGER, info TEXT,
    \\  read_only INTEGER NOT NULL DEFAULT 0, color TEXT, hub_url TEXT);
    \\CREATE TABLE IF NOT EXISTS enroll_codes (
    \\  code TEXT PRIMARY KEY, machine_id TEXT NOT NULL, token TEXT NOT NULL, expires_at INTEGER NOT NULL);
    \\CREATE TABLE IF NOT EXISTS audit (
    \\  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
    \\  action TEXT NOT NULL, machine_id TEXT, session_id TEXT, detail TEXT);
    \\CREATE TABLE IF NOT EXISTS grok_bots (
    \\  id TEXT PRIMARY KEY, name TEXT NOT NULL, webhook_url TEXT NOT NULL,
    \\  webhook_key TEXT NOT NULL, description TEXT, created_at INTEGER NOT NULL);
    \\CREATE TABLE IF NOT EXISTS grok_tasks (
    \\  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, prompt TEXT NOT NULL, payload TEXT,
    \\  status TEXT NOT NULL, http_status INTEGER, callback_hash TEXT NOT NULL,
    \\  result TEXT, error TEXT, actor TEXT, origin TEXT, relay INTEGER NOT NULL DEFAULT 0,
    \\  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    \\CREATE INDEX IF NOT EXISTS grok_tasks_created ON grok_tasks(created_at DESC);
    \\CREATE TABLE IF NOT EXISTS mcp_tokens (
    \\  id TEXT PRIMARY KEY, label TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
    \\  scope TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER);
    \\CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
;

pub const Store = struct {
    db: sqlite.Db,
    io: Io,

    pub fn open(io: Io, path: [:0]const u8) !Store {
        var s: Store = .{ .db = try sqlite.Db.open(path), .io = io };
        try s.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
        try s.db.exec(schema);
        // Migrations (idempotent). Probe before ALTER: a failing exec logs an error, which
        // made every boot report "duplicate column name: sort".
        if (!try s.db.hasColumn("machines", "sort")) try s.db.exec("ALTER TABLE machines ADD COLUMN sort INTEGER");
        if (!try s.db.hasColumn("mcp_tokens", "public_allowed")) try s.db.exec("ALTER TABLE mcp_tokens ADD COLUMN public_allowed INTEGER NOT NULL DEFAULT 0");
        if (!try s.db.hasColumn("mcp_tokens", "allowed_tools")) try s.db.exec("ALTER TABLE mcp_tokens ADD COLUMN allowed_tools TEXT");
        s.db.exec("CREATE TABLE IF NOT EXISTS github_accounts (id TEXT PRIMARY KEY, login TEXT NOT NULL, token TEXT NOT NULL, scopes TEXT, owners TEXT, source TEXT, created_at INTEGER NOT NULL, sort INTEGER)") catch {};
        s.db.exec("CREATE TABLE IF NOT EXISTS session_seen (login TEXT NOT NULL, machine_id TEXT NOT NULL, session_id TEXT NOT NULL, seen_at INTEGER NOT NULL, PRIMARY KEY (login, machine_id, session_id))") catch {};
        s.db.exec("CREATE TABLE IF NOT EXISTS session_marks (machine_id TEXT NOT NULL, session_id TEXT NOT NULL, finished_at INTEGER NOT NULL, PRIMARY KEY (machine_id, session_id))") catch {};
        s.db.exec("CREATE TABLE IF NOT EXISTS delegations (id TEXT PRIMARY KEY, parent_machine TEXT NOT NULL, parent_session TEXT NOT NULL, child_machine TEXT NOT NULL, child_driver TEXT NOT NULL, child_instance TEXT, child_session TEXT, cwd TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, result TEXT, err TEXT, wake_parent INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, completed_at INTEGER)") catch {};
        s.db.exec("CREATE INDEX IF NOT EXISTS delegations_parent ON delegations(parent_machine, parent_session, created_at DESC)") catch {};
        s.db.exec("CREATE TABLE IF NOT EXISTS harness_meta (machine_id TEXT NOT NULL, instance_id TEXT NOT NULL, thread_id TEXT NOT NULL, driver TEXT NOT NULL, cwd TEXT, title TEXT, model TEXT, status TEXT NOT NULL DEFAULT 'idle', limited_until INTEGER, limited_reason TEXT, auto_resume INTEGER NOT NULL DEFAULT 0, handoff_from TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (machine_id, instance_id, thread_id))") catch {};
        s.db.exec("CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL, spec TEXT NOT NULL, target_machine TEXT NOT NULL, target_driver TEXT NOT NULL DEFAULT 'dsh', target_instance TEXT, cwd TEXT NOT NULL, worktree_base TEXT, model TEXT, prompt TEXT NOT NULL, last_run_at INTEGER, next_run_at INTEGER, last_status TEXT, last_session TEXT, created_at INTEGER NOT NULL)") catch {};
        s.db.exec("CREATE TABLE IF NOT EXISTS mcp_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, machine_id TEXT, session_id TEXT, payload TEXT)") catch {};
        s.db.exec("CREATE TABLE IF NOT EXISTS grok_messages (agent_id TEXT NOT NULL, entry_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, ts_ms INTEGER NOT NULL, PRIMARY KEY (agent_id, entry_id))") catch {};
        s.db.exec("CREATE INDEX IF NOT EXISTS grok_messages_ts ON grok_messages(agent_id, ts_ms DESC)") catch {};
        s.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS grok_messages_fts USING fts5(agent_id UNINDEXED, entry_id UNINDEXED, text, tokenize='unicode61')") catch {};
        return s;
    }

    fn lock(s: *Store) void {
        s.db.mu.lockUncancelable(s.io);
    }
    fn unlock(s: *Store) void {
        s.db.mu.unlock(s.io);
    }

    fn dupOpt(a: Allocator, v: ?[]const u8) !?[]u8 {
        return if (v) |x| try a.dupe(u8, x) else null;
    }

    // ------------------------------------------------------------ machines

    pub const MachineRow = struct {
        id: []u8,
        label: []u8,
        created_at: i64,
        last_seen_at: ?i64,
        info: ?[]u8,
        read_only: bool,
        color: ?[]u8,
        hub_url: ?[]u8,
        sort: ?i64 = null,
    };

    /// Persist a full machine order (ids in display order).
    pub fn setMachineOrder(s: *Store, ids: []const []const u8) !void {
        s.lock();
        defer s.unlock();
        for (ids, 0..) |id, i| try s.db.run("UPDATE machines SET sort = ? WHERE id = ?", .{ @as(i64, @intCast(i)), id });
    }

    // ------------------------------------------------------------ session finish marks

    pub fn markFinished(s: *Store, machine_id: []const u8, session_id: []const u8, at: i64) void {
        s.lock();
        defer s.unlock();
        s.db.run("INSERT INTO session_marks (machine_id, session_id, finished_at) VALUES (?, ?, ?) ON CONFLICT(machine_id, session_id) DO UPDATE SET finished_at = excluded.finished_at", .{ machine_id, session_id, at }) catch {};
    }

    /// All finish marks for one machine: session id -> finished_at.
    pub fn finishMarks(s: *Store, a: Allocator, machine_id: []const u8) !std.StringHashMapUnmanaged(i64) {
        s.lock();
        defer s.unlock();
        var out: std.StringHashMapUnmanaged(i64) = .empty;
        var st = try s.db.query("SELECT session_id, finished_at FROM session_marks WHERE machine_id = ?", .{machine_id});
        defer st.deinit();
        while (try st.step()) try out.put(a, try a.dupe(u8, st.text(0).?), st.int(1));
        return out;
    }

    pub fn listMachines(s: *Store, a: Allocator) ![]MachineRow {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id, label, created_at, last_seen_at, info, read_only, color, hub_url, sort FROM machines ORDER BY sort IS NULL, sort, created_at", .{});
        defer st.deinit();
        var out: std.ArrayList(MachineRow) = .empty;
        while (try st.step()) {
            try out.append(a, .{
                .id = try a.dupe(u8, st.text(0).?),
                .label = try a.dupe(u8, st.text(1).?),
                .created_at = st.int(2),
                .last_seen_at = st.optInt(3),
                .info = try dupOpt(a, st.text(4)),
                .read_only = st.int(5) != 0,
                .color = try dupOpt(a, st.text(6)),
                .hub_url = try dupOpt(a, st.text(7)),
                .sort = st.optInt(8),
            });
        }
        return out.toOwnedSlice(a);
    }

    pub fn machineIdByToken(s: *Store, a: Allocator, token: []const u8) !?[]u8 {
        const h = util.sha256Hex(token);
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id FROM machines WHERE token_hash = ?", .{@as([]const u8, &h)});
        defer st.deinit();
        if (!try st.step()) return null;
        return try a.dupe(u8, st.text(0).?);
    }

    pub fn createMachine(s: *Store, id: []const u8, label: []const u8, token: []const u8, read_only: bool, color: ?[]const u8, now: i64) !void {
        const h = util.sha256Hex(token);
        s.lock();
        defer s.unlock();
        try s.db.run("INSERT INTO machines (id, label, token_hash, created_at, read_only, color) VALUES (?, ?, ?, ?, ?, ?)", .{ id, label, @as([]const u8, &h), now, read_only, color });
    }

    pub fn rotateMachineToken(s: *Store, id: []const u8, token: []const u8) !void {
        const h = util.sha256Hex(token);
        s.lock();
        defer s.unlock();
        try s.db.run("UPDATE machines SET token_hash = ? WHERE id = ?", .{ @as([]const u8, &h), id });
    }

    pub fn updateMachine(s: *Store, id: []const u8, label: []const u8, color: ?[]const u8, read_only: bool) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("UPDATE machines SET label = ?, color = ?, read_only = ? WHERE id = ?", .{ label, color, read_only, id });
    }

    pub fn touchMachine(s: *Store, id: []const u8, info: ?[]const u8, now: i64) void {
        s.lock();
        defer s.unlock();
        s.db.run("UPDATE machines SET last_seen_at = ?, info = COALESCE(?, info) WHERE id = ?", .{ now, info, id }) catch {};
    }

    pub fn deleteMachine(s: *Store, id: []const u8) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("DELETE FROM machines WHERE id = ?", .{id});
        try s.db.run("DELETE FROM enroll_codes WHERE machine_id = ?", .{id});
    }

    // ------------------------------------------------------------ enroll codes

    pub fn createEnrollCode(s: *Store, code: []const u8, machine_id: []const u8, token: []const u8, expires_at: i64, now: i64) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("DELETE FROM enroll_codes WHERE expires_at < ? OR machine_id = ?", .{ now, machine_id });
        try s.db.run("INSERT INTO enroll_codes (code, machine_id, token, expires_at) VALUES (?, ?, ?, ?)", .{ code, machine_id, token, expires_at });
    }

    pub const Enroll = struct { machine_id: []u8, token: []u8, expires_at: i64 };

    pub fn peekEnrollCode(s: *Store, a: Allocator, code: []const u8, now: i64) !?Enroll {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT machine_id, token, expires_at FROM enroll_codes WHERE code = ? AND expires_at > ?", .{ code, now });
        defer st.deinit();
        if (!try st.step()) return null;
        return .{ .machine_id = try a.dupe(u8, st.text(0).?), .token = try a.dupe(u8, st.text(1).?), .expires_at = st.int(2) };
    }

    // ------------------------------------------------------------ audit

    pub fn audit(s: *Store, actor: []const u8, action: []const u8, machine_id: ?[]const u8, session_id: ?[]const u8, detail: ?[]const u8, now: i64) void {
        s.lock();
        defer s.unlock();
        const d: ?[]const u8 = if (detail) |x| x[0..@min(x.len, 4000)] else null;
        s.db.run("INSERT INTO audit (at, actor, action, machine_id, session_id, detail) VALUES (?, ?, ?, ?, ?, ?)", .{ now, actor, action, machine_id, session_id, d }) catch {};
    }

    pub fn auditJson(s: *Store, jw: *Jw, limit: i64) !void {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id, at, actor, action, machine_id, session_id, detail FROM audit ORDER BY id DESC LIMIT ?", .{limit});
        defer st.deinit();
        try jw.arr();
        while (try st.step()) {
            try jw.obj();
            try jw.kInt("id", st.int(0));
            try jw.kInt("at", st.int(1));
            try jw.kStr("actor", st.text(2) orelse "");
            try jw.kStr("action", st.text(3) orelse "");
            try jw.kOptStr("machineId", st.text(4));
            try jw.kOptStr("sessionId", st.text(5));
            try jw.kOptStr("detail", st.text(6));
            try jw.end();
        }
        try jw.endArr();
    }

    // ------------------------------------------------------------ grok bots

    pub fn botsJson(s: *Store, jw: *Jw) !void {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id, name, webhook_url, webhook_key, description, created_at FROM grok_bots ORDER BY created_at", .{});
        defer st.deinit();
        try jw.arr();
        while (try st.step()) {
            try jw.obj();
            try jw.kStr("id", st.text(0).?);
            try jw.kStr("name", st.text(1).?);
            try jw.kStr("webhookUrl", st.text(2).?);
            const key = st.text(3) orelse "";
            var hint_buf: [16]u8 = undefined;
            const hint = std.fmt.bufPrint(&hint_buf, "...{s}", .{key[key.len - @min(key.len, 4) ..]}) catch "...";
            try jw.kStr("keyHint", hint);
            try jw.kOptStr("description", st.text(4));
            try jw.kInt("createdAt", st.int(5));
            try jw.end();
        }
        try jw.endArr();
    }

    pub const Bot = struct { id: []u8, name: []u8, webhook_url: []u8, webhook_key: []u8 };

    pub fn getBot(s: *Store, a: Allocator, id: []const u8) !?Bot {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id, name, webhook_url, webhook_key FROM grok_bots WHERE id = ?", .{id});
        defer st.deinit();
        if (!try st.step()) return null;
        return .{ .id = try a.dupe(u8, st.text(0).?), .name = try a.dupe(u8, st.text(1).?), .webhook_url = try a.dupe(u8, st.text(2).?), .webhook_key = try a.dupe(u8, st.text(3).?) };
    }

    pub fn createBot(s: *Store, id: []const u8, name: []const u8, url: []const u8, key: []const u8, desc: ?[]const u8, now: i64) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("INSERT INTO grok_bots (id, name, webhook_url, webhook_key, description, created_at) VALUES (?, ?, ?, ?, ?, ?)", .{ id, name, url, key, desc, now });
    }

    pub fn updateBot(s: *Store, id: []const u8, name: ?[]const u8, url: ?[]const u8, key: ?[]const u8, desc: ?[]const u8) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("UPDATE grok_bots SET name = COALESCE(?, name), webhook_url = COALESCE(?, webhook_url), webhook_key = COALESCE(?, webhook_key), description = COALESCE(?, description) WHERE id = ?", .{ name, url, key, desc, id });
    }

    pub fn deleteBot(s: *Store, id: []const u8) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("DELETE FROM grok_bots WHERE id = ?", .{id});
    }

    // ------------------------------------------------------------ grok tasks

    pub fn createTask(s: *Store, id: []const u8, bot_id: []const u8, prompt: []const u8, payload: ?[]const u8, callback_token: []const u8, actor: []const u8, origin: ?[]const u8, relay: bool, now: i64) !void {
        const h = util.sha256Hex(callback_token);
        s.lock();
        defer s.unlock();
        try s.db.run("INSERT INTO grok_tasks (id, bot_id, prompt, payload, status, callback_hash, actor, origin, relay, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)", .{ id, bot_id, prompt, payload, @as([]const u8, &h), actor, origin, relay, now, now });
    }

    pub fn updateTask(s: *Store, id: []const u8, status: ?[]const u8, http_status: ?i64, result: ?[]const u8, err: ?[]const u8, relay: ?bool, now: i64) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("UPDATE grok_tasks SET status = COALESCE(?, status), http_status = COALESCE(?, http_status), result = COALESCE(?, result), error = COALESCE(?, error), relay = COALESCE(?, relay), updated_at = ? WHERE id = ?", .{ status, http_status, result, err, relay, now, id });
    }

    pub fn taskCallbackOk(s: *Store, id: []const u8, token: []const u8) !bool {
        const h = util.sha256Hex(token);
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT 1 FROM grok_tasks WHERE id = ? AND callback_hash = ?", .{ id, @as([]const u8, &h) });
        defer st.deinit();
        return try st.step();
    }

    pub const TaskInfo = struct { origin: ?[]u8, relay: bool, prompt: []u8, bot_id: []u8, status: []u8, result: ?[]u8 };

    pub fn taskInfo(s: *Store, a: Allocator, id: []const u8) !?TaskInfo {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT origin, relay, prompt, bot_id, status, result FROM grok_tasks WHERE id = ?", .{id});
        defer st.deinit();
        if (!try st.step()) return null;
        return .{ .origin = try dupOpt(a, st.text(0)), .relay = st.int(1) != 0, .prompt = try a.dupe(u8, st.text(2).?), .bot_id = try a.dupe(u8, st.text(3).?), .status = try a.dupe(u8, st.text(4).?), .result = try dupOpt(a, st.text(5)) };
    }

    fn writeTaskRow(jw: *Jw, st: *sqlite.Stmt) !void {
        try jw.obj();
        try jw.kStr("id", st.text(0).?);
        try jw.kStr("botId", st.text(1).?);
        try jw.kStr("prompt", st.text(2).?);
        try jw.kRaw("payload", st.text(3));
        try jw.kStr("status", st.text(4).?);
        try jw.kOptInt("httpStatus", st.optInt(5));
        try jw.kOptStr("result", st.text(6));
        try jw.kOptStr("error", st.text(7));
        try jw.kOptStr("actor", st.text(8));
        try jw.kRaw("origin", st.text(9));
        try jw.kBool("relay", st.int(10) != 0);
        try jw.kInt("createdAt", st.int(11));
        try jw.kInt("updatedAt", st.int(12));
        try jw.end();
    }

    const task_cols = "id, bot_id, prompt, payload, status, http_status, result, error, actor, origin, relay, created_at, updated_at";

    pub fn tasksJson(s: *Store, jw: *Jw, limit: i64) !void {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT " ++ task_cols ++ " FROM grok_tasks ORDER BY created_at DESC LIMIT ?", .{limit});
        defer st.deinit();
        try jw.arr();
        while (try st.step()) try writeTaskRow(jw, &st);
        try jw.endArr();
    }

    pub fn taskJson(s: *Store, jw: *Jw, id: []const u8) !bool {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT " ++ task_cols ++ " FROM grok_tasks WHERE id = ?", .{id});
        defer st.deinit();
        if (!try st.step()) {
            try jw.nul();
            return false;
        }
        try writeTaskRow(jw, &st);
        return true;
    }

    // ------------------------------------------------------------ mcp tokens

    pub fn mcpTokensJson(s: *Store, jw: *Jw) !void {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id, label, scope, created_at, last_used_at, public_allowed, allowed_tools FROM mcp_tokens ORDER BY created_at", .{});
        defer st.deinit();
        try jw.arr();
        while (try st.step()) {
            try jw.obj();
            try jw.kStr("id", st.text(0).?);
            try jw.kStr("label", st.text(1).?);
            try jw.kStr("scope", st.text(2).?);
            try jw.kInt("createdAt", st.int(3));
            try jw.kOptInt("lastUsedAt", st.optInt(4));
            try jw.kBool("publicAllowed", st.int(5) != 0);
            try jw.kOptStr("allowedTools", st.text(6));
            try jw.end();
        }
        try jw.endArr();
    }

    pub fn createMcpToken(s: *Store, id: []const u8, label: []const u8, token: []const u8, scope: []const u8, public_allowed: bool, allowed_tools: ?[]const u8, now: i64) !void {
        const h = util.sha256Hex(token);
        const pub_i: i64 = if (public_allowed) 1 else 0;
        const tools_val: ?[]const u8 = if (allowed_tools) |t| (if (t.len > 0) t else null) else null;
        s.lock();
        defer s.unlock();
        try s.db.run("INSERT INTO mcp_tokens (id, label, token_hash, scope, public_allowed, allowed_tools, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", .{ id, label, @as([]const u8, &h), scope, pub_i, tools_val, now });
    }

    pub fn updateMcpToken(s: *Store, id: []const u8, public_allowed: ?bool, allowed_tools: ?[]const u8, clear_tools: bool) !void {
        s.lock();
        defer s.unlock();
        if (public_allowed) |p| {
            try s.db.run("UPDATE mcp_tokens SET public_allowed = ? WHERE id = ?", .{ @as(i64, if (p) 1 else 0), id });
        }
        if (clear_tools) {
            try s.db.run("UPDATE mcp_tokens SET allowed_tools = NULL WHERE id = ?", .{id});
        } else if (allowed_tools) |t| {
            const v: ?[]const u8 = if (t.len > 0) t else null;
            try s.db.run("UPDATE mcp_tokens SET allowed_tools = ? WHERE id = ?", .{ v, id });
        }
    }

    pub const McpToken = struct { id: []u8, label: []u8, scope: []u8, public_allowed: bool, allowed_tools: ?[]u8 };

    pub fn mcpTokenByValue(s: *Store, a: Allocator, token: []const u8, now: i64) !?McpToken {
        const h = util.sha256Hex(token);
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id, label, scope, public_allowed, allowed_tools FROM mcp_tokens WHERE token_hash = ?", .{@as([]const u8, &h)});
        defer st.deinit();
        if (!try st.step()) return null;
        const t: McpToken = .{
            .id = try a.dupe(u8, st.text(0).?),
            .label = try a.dupe(u8, st.text(1).?),
            .scope = try a.dupe(u8, st.text(2).?),
            .public_allowed = st.int(3) != 0,
            .allowed_tools = try dupOpt(a, st.text(4)),
        };
        s.db.run("UPDATE mcp_tokens SET last_used_at = ? WHERE id = ?", .{ now, t.id }) catch {};
        return t;
    }

    pub fn deleteMcpToken(s: *Store, id: []const u8) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("DELETE FROM mcp_tokens WHERE id = ?", .{id});
    }

    // ------------------------------------------------------------ read state (per login, shared by every device)

    pub const SeenItem = struct { machine_id: []const u8, session_id: []const u8, at: i64 };

    /// Keep the latest seen time per (login, session).
    pub fn markSeen(s: *Store, login: []const u8, items: []const SeenItem) !void {
        s.lock();
        defer s.unlock();
        try s.db.exec("BEGIN");
        errdefer s.db.exec("ROLLBACK") catch {};
        for (items) |it| try s.db.run("INSERT INTO session_seen (login, machine_id, session_id, seen_at) VALUES (?, ?, ?, ?) ON CONFLICT(login, machine_id, session_id) DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at)", .{ login, it.machine_id, it.session_id, it.at });
        try s.db.exec("COMMIT");
    }

    /// {"<machineId>|<sessionId>": ms, ...} for one login (most recent 6000).
    pub fn seenJson(s: *Store, jw: *Jw, login: []const u8) !void {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT machine_id, session_id, seen_at FROM session_seen WHERE login = ? ORDER BY seen_at DESC LIMIT 6000", .{login});
        defer st.deinit();
        try jw.obj();
        var kb: [400]u8 = undefined;
        while (try st.step()) {
            const k = std.fmt.bufPrint(&kb, "{s}|{s}", .{ st.text(0).?, st.text(1).? }) catch continue;
            try jw.kInt(k, st.int(2));
        }
        try jw.end();
    }

    /// Earliest time any device of this login started tracking reads (min-merged).
    pub fn seenEpoch(s: *Store, a: Allocator, login: []const u8, offer: ?i64) i64 {
        const key = std.fmt.allocPrint(a, "seen.epoch:{s}", .{login}) catch return util.nowMs();
        const cur: ?i64 = if (s.kvGet(a, key) catch null) |v| std.fmt.parseInt(i64, v, 10) catch null else null;
        // Only devices report an epoch (their first use); reading never invents one, so a
        // snapshot served before any device reports cannot pin a too-late epoch.
        var want = cur orelse (offer orelse return 0);
        if (offer) |o| if (o > 0 and o < want) {
            want = o;
        };
        if (cur == null or cur.? != want) {
            const txt = std.fmt.allocPrint(a, "{d}", .{want}) catch return want;
            s.kvSet(key, txt) catch {};
        }
        return want;
    }

    // ------------------------------------------------------------ github accounts

    pub const GithubAccount = struct { id: []u8, login: []u8, token: []u8, scopes: ?[]u8, owners: ?[]u8, source: ?[]u8, created_at: i64 };

    /// Accounts in preference order. Tokens are secrets: never serialize them.
    pub fn listGithubAccounts(s: *Store, a: Allocator) ![]GithubAccount {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id, login, token, scopes, owners, source, created_at FROM github_accounts ORDER BY sort IS NULL, sort, created_at", .{});
        defer st.deinit();
        var out: std.ArrayList(GithubAccount) = .empty;
        while (try st.step()) try out.append(a, .{
            .id = try a.dupe(u8, st.text(0).?),
            .login = try a.dupe(u8, st.text(1).?),
            .token = try a.dupe(u8, st.text(2).?),
            .scopes = try dupOpt(a, st.text(3)),
            .owners = try dupOpt(a, st.text(4)),
            .source = try dupOpt(a, st.text(5)),
            .created_at = st.int(6),
        });
        return out.toOwnedSlice(a);
    }

    /// Insert or (same login) replace an account's token.
    pub fn upsertGithubAccount(s: *Store, id: []const u8, login: []const u8, token: []const u8, scopes: ?[]const u8, source: []const u8, now: i64) !void {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id FROM github_accounts WHERE lower(login) = lower(?)", .{login});
        const existing = try st.step();
        st.deinit();
        if (existing) {
            try s.db.run("UPDATE github_accounts SET token = ?, scopes = ?, source = ? WHERE lower(login) = lower(?)", .{ token, scopes, source, login });
        } else {
            try s.db.run("INSERT INTO github_accounts (id, login, token, scopes, source, created_at) VALUES (?, ?, ?, ?, ?, ?)", .{ id, login, token, scopes, source, now });
        }
    }

    pub fn setGithubOwners(s: *Store, id: []const u8, owners: ?[]const u8) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("UPDATE github_accounts SET owners = ? WHERE id = ?", .{ owners, id });
    }

    pub fn setGithubOrder(s: *Store, ids: []const []const u8) !void {
        s.lock();
        defer s.unlock();
        for (ids, 0..) |id, i| try s.db.run("UPDATE github_accounts SET sort = ? WHERE id = ?", .{ @as(i64, @intCast(i)), id });
    }

    pub fn deleteGithubAccount(s: *Store, id: []const u8) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("DELETE FROM github_accounts WHERE id = ?", .{id});
    }

    // ------------------------------------------------------------ kv

    pub fn kvGet(s: *Store, a: Allocator, k: []const u8) !?[]u8 {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT v FROM kv WHERE k = ?", .{k});
        defer st.deinit();
        if (!try st.step()) return null;
        return try a.dupe(u8, st.text(0).?);
    }

    pub fn kvSet(s: *Store, k: []const u8, v: []const u8) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", .{ k, v });
    }

    // ------------------------------------------------------------ delegations

    pub const DelegationRow = struct {
        id: []u8,
        parent_machine: []u8,
        parent_session: []u8,
        child_machine: []u8,
        child_driver: []u8,
        child_instance: ?[]u8,
        child_session: ?[]u8,
        cwd: []u8,
        prompt: []u8,
        status: []u8,
        result: ?[]u8,
        err: ?[]u8,
        wake_parent: bool,
        created_at: i64,
        updated_at: i64,
        completed_at: ?i64,
    };

    pub fn insertDelegation(s: *Store, id: []const u8, pm: []const u8, ps: []const u8, cm: []const u8, driver: []const u8, inst: ?[]const u8, cs: ?[]const u8, cwd: []const u8, prompt: []const u8, wake: bool, now: i64) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("INSERT INTO delegations (id, parent_machine, parent_session, child_machine, child_driver, child_instance, child_session, cwd, prompt, status, wake_parent, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)", .{ id, pm, ps, cm, driver, inst, cs, cwd, prompt, wake, now, now });
    }

    pub fn setDelegationChild(s: *Store, id: []const u8, child_session: []const u8, now: i64) void {
        s.lock();
        defer s.unlock();
        s.db.run("UPDATE delegations SET child_session = ?, updated_at = ? WHERE id = ?", .{ child_session, now, id }) catch {};
    }

    pub fn finishDelegation(s: *Store, id: []const u8, status: []const u8, result: ?[]const u8, err: ?[]const u8, now: i64) void {
        s.lock();
        defer s.unlock();
        s.db.run("UPDATE delegations SET status = ?, result = COALESCE(?, result), err = COALESCE(?, err), updated_at = ?, completed_at = ? WHERE id = ?", .{ status, result, err, now, now, id }) catch {};
    }

    pub fn listDelegations(s: *Store, a: Allocator, limit: i64) ![]DelegationRow {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id, parent_machine, parent_session, child_machine, child_driver, child_instance, child_session, cwd, prompt, status, result, err, wake_parent, created_at, updated_at, completed_at FROM delegations ORDER BY created_at DESC LIMIT ?", .{limit});
        defer st.deinit();
        var out: std.ArrayList(DelegationRow) = .empty;
        while (try st.step()) {
            try out.append(a, .{
                .id = try a.dupe(u8, st.text(0).?),
                .parent_machine = try a.dupe(u8, st.text(1).?),
                .parent_session = try a.dupe(u8, st.text(2).?),
                .child_machine = try a.dupe(u8, st.text(3).?),
                .child_driver = try a.dupe(u8, st.text(4).?),
                .child_instance = try dupOpt(a, st.text(5)),
                .child_session = try dupOpt(a, st.text(6)),
                .cwd = try a.dupe(u8, st.text(7).?),
                .prompt = try a.dupe(u8, st.text(8).?),
                .status = try a.dupe(u8, st.text(9).?),
                .result = try dupOpt(a, st.text(10)),
                .err = try dupOpt(a, st.text(11)),
                .wake_parent = st.int(12) != 0,
                .created_at = st.int(13),
                .updated_at = st.int(14),
                .completed_at = st.optInt(15),
            });
        }
        return out.toOwnedSlice(a);
    }

    pub fn delegationsJson(s: *Store, a: Allocator, jw: *Jw, limit: i64) !void {
        const rows = try s.listDelegations(a, limit);
        try jw.arr();
        for (rows) |r| {
            try jw.obj();
            try jw.kStr("id", r.id);
            try jw.kStr("parentMachine", r.parent_machine);
            try jw.kStr("parentSession", r.parent_session);
            try jw.kStr("childMachine", r.child_machine);
            try jw.kStr("childDriver", r.child_driver);
            try jw.kOptStr("childInstance", r.child_instance);
            try jw.kOptStr("childSession", r.child_session);
            try jw.kStr("cwd", r.cwd);
            try jw.kStr("prompt", r.prompt[0..@min(r.prompt.len, 600)]);
            try jw.kStr("status", r.status);
            try jw.kOptStr("result", if (r.result) |x| x[0..@min(x.len, 2000)] else null);
            try jw.kOptStr("error", r.err);
            try jw.kBool("wakeParent", r.wake_parent);
            try jw.kInt("createdAt", r.created_at);
            try jw.kInt("updatedAt", r.updated_at);
            try jw.kOptInt("completedAt", r.completed_at);
            try jw.end();
        }
        try jw.endArr();
    }

    // ------------------------------------------------------------ harness thread metadata (limits, auto-resume, handoffs)

    pub fn upsertHarnessMeta(s: *Store, mid: []const u8, inst: []const u8, tid: []const u8, driver: []const u8, cwd: ?[]const u8, title: ?[]const u8, model: ?[]const u8, status: []const u8, limited_until: ?i64, limited_reason: ?[]const u8, handoff_from: ?[]const u8, now: i64) void {
        s.lock();
        defer s.unlock();
        s.db.run("INSERT INTO harness_meta (machine_id, instance_id, thread_id, driver, cwd, title, model, status, limited_until, limited_reason, handoff_from, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(machine_id, instance_id, thread_id) DO UPDATE SET cwd = COALESCE(excluded.cwd, harness_meta.cwd), title = COALESCE(excluded.title, harness_meta.title), model = COALESCE(excluded.model, harness_meta.model), status = excluded.status, limited_until = excluded.limited_until, limited_reason = excluded.limited_reason, handoff_from = COALESCE(excluded.handoff_from, harness_meta.handoff_from), updated_at = excluded.updated_at", .{ mid, inst, tid, driver, cwd, title, model, status, limited_until, limited_reason, handoff_from, now }) catch {};
    }

    pub fn setHarnessAutoResume(s: *Store, mid: []const u8, inst: []const u8, tid: []const u8, enable: bool) void {
        s.lock();
        defer s.unlock();
        s.db.run("UPDATE harness_meta SET auto_resume = ? WHERE machine_id = ? AND instance_id = ? AND thread_id = ?", .{ enable, mid, inst, tid }) catch {};
    }

    pub const HarnessMetaRow = struct {
        machine_id: []u8,
        instance_id: []u8,
        thread_id: []u8,
        driver: []u8,
        cwd: ?[]u8,
        title: ?[]u8,
        model: ?[]u8,
        status: []u8,
        limited_until: ?i64,
        limited_reason: ?[]u8,
        auto_resume: bool,
        handoff_from: ?[]u8,
        updated_at: i64,
    };

    pub fn listHarnessMeta(s: *Store, a: Allocator) ![]HarnessMetaRow {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT machine_id, instance_id, thread_id, driver, cwd, title, model, status, limited_until, limited_reason, auto_resume, handoff_from, updated_at FROM harness_meta ORDER BY updated_at DESC LIMIT 300", .{});
        defer st.deinit();
        var out: std.ArrayList(HarnessMetaRow) = .empty;
        while (try st.step()) {
            try out.append(a, .{
                .machine_id = try a.dupe(u8, st.text(0).?),
                .instance_id = try a.dupe(u8, st.text(1).?),
                .thread_id = try a.dupe(u8, st.text(2).?),
                .driver = try a.dupe(u8, st.text(3).?),
                .cwd = try dupOpt(a, st.text(4)),
                .title = try dupOpt(a, st.text(5)),
                .model = try dupOpt(a, st.text(6)),
                .status = try a.dupe(u8, st.text(7).?),
                .limited_until = st.optInt(8),
                .limited_reason = try dupOpt(a, st.text(9)),
                .auto_resume = st.int(10) != 0,
                .handoff_from = try dupOpt(a, st.text(11)),
                .updated_at = st.int(12),
            });
        }
        return out.toOwnedSlice(a);
    }

    pub fn harnessMetaJson(s: *Store, a: Allocator, jw: *Jw) !void {
        const rows = try s.listHarnessMeta(a);
        try jw.arr();
        for (rows) |r| {
            try jw.obj();
            try jw.kStr("machineId", r.machine_id);
            try jw.kStr("instanceId", r.instance_id);
            try jw.kStr("threadId", r.thread_id);
            try jw.kStr("driver", r.driver);
            try jw.kOptStr("cwd", r.cwd);
            try jw.kOptStr("title", r.title);
            try jw.kOptStr("model", r.model);
            try jw.kStr("status", r.status);
            try jw.kOptInt("limitedUntil", r.limited_until);
            try jw.kOptStr("limitedReason", r.limited_reason);
            try jw.kBool("autoResume", r.auto_resume);
            try jw.kOptStr("handoffFrom", r.handoff_from);
            try jw.kInt("updatedAt", r.updated_at);
            try jw.end();
        }
        try jw.endArr();
    }

    // ------------------------------------------------------------ schedules (Phase 5 automations)

    pub const ScheduleRow = struct {
        id: []u8,
        name: []u8,
        enabled: bool,
        kind: []u8,
        spec: []u8,
        target_machine: []u8,
        target_driver: []u8,
        target_instance: ?[]u8,
        cwd: []u8,
        worktree_base: ?[]u8,
        model: ?[]u8,
        prompt: []u8,
        last_run_at: ?i64,
        next_run_at: ?i64,
        last_status: ?[]u8,
        last_session: ?[]u8,
        created_at: i64,
    };

    pub fn upsertSchedule(s: *Store, id: []const u8, name: []const u8, enabled: bool, kind: []const u8, spec: []const u8, mid: []const u8, driver: []const u8, inst: ?[]const u8, cwd: []const u8, wt_base: ?[]const u8, model: ?[]const u8, prompt: []const u8, next_run_at: ?i64, now: i64) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("INSERT INTO schedules (id, name, enabled, kind, spec, target_machine, target_driver, target_instance, cwd, worktree_base, model, prompt, next_run_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, enabled = excluded.enabled, kind = excluded.kind, spec = excluded.spec, target_machine = excluded.target_machine, target_driver = excluded.target_driver, target_instance = excluded.target_instance, cwd = excluded.cwd, worktree_base = excluded.worktree_base, model = excluded.model, prompt = excluded.prompt, next_run_at = excluded.next_run_at", .{ id, name, enabled, kind, spec, mid, driver, inst, cwd, wt_base, model, prompt, next_run_at, now });
    }

    pub fn markScheduleRun(s: *Store, id: []const u8, now: i64, next_run_at: ?i64, status: []const u8, last_session: ?[]const u8, disable_after: bool) void {
        s.lock();
        defer s.unlock();
        if (disable_after) {
            s.db.run("UPDATE schedules SET last_run_at = ?, next_run_at = ?, last_status = ?, last_session = ?, enabled = 0 WHERE id = ?", .{ now, next_run_at, status, last_session, id }) catch {};
        } else {
            s.db.run("UPDATE schedules SET last_run_at = ?, next_run_at = ?, last_status = ?, last_session = ? WHERE id = ?", .{ now, next_run_at, status, last_session, id }) catch {};
        }
    }

    pub fn deleteSchedule(s: *Store, id: []const u8) !void {
        s.lock();
        defer s.unlock();
        try s.db.run("DELETE FROM schedules WHERE id = ?", .{id});
    }

    pub fn listSchedules(s: *Store, a: Allocator) ![]ScheduleRow {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT id, name, enabled, kind, spec, target_machine, target_driver, target_instance, cwd, worktree_base, model, prompt, last_run_at, next_run_at, last_status, last_session, created_at FROM schedules ORDER BY created_at DESC", .{});
        defer st.deinit();
        var out: std.ArrayList(ScheduleRow) = .empty;
        while (try st.step()) {
            try out.append(a, .{
                .id = try a.dupe(u8, st.text(0).?),
                .name = try a.dupe(u8, st.text(1).?),
                .enabled = st.int(2) != 0,
                .kind = try a.dupe(u8, st.text(3).?),
                .spec = try a.dupe(u8, st.text(4).?),
                .target_machine = try a.dupe(u8, st.text(5).?),
                .target_driver = try a.dupe(u8, st.text(6).?),
                .target_instance = try dupOpt(a, st.text(7)),
                .cwd = try a.dupe(u8, st.text(8).?),
                .worktree_base = try dupOpt(a, st.text(9)),
                .model = try dupOpt(a, st.text(10)),
                .prompt = try a.dupe(u8, st.text(11).?),
                .last_run_at = st.optInt(12),
                .next_run_at = st.optInt(13),
                .last_status = try dupOpt(a, st.text(14)),
                .last_session = try dupOpt(a, st.text(15)),
                .created_at = st.int(16),
            });
        }
        return out.toOwnedSlice(a);
    }

    pub fn schedulesJson(s: *Store, a: Allocator, jw: *Jw) !void {
        const rows = try s.listSchedules(a);
        try jw.arr();
        for (rows) |r| {
            try jw.obj();
            try jw.kStr("id", r.id);
            try jw.kStr("name", r.name);
            try jw.kBool("enabled", r.enabled);
            try jw.kStr("kind", r.kind);
            try jw.kStr("spec", r.spec);
            try jw.kStr("targetMachine", r.target_machine);
            try jw.kStr("targetDriver", r.target_driver);
            try jw.kOptStr("targetInstance", r.target_instance);
            try jw.kStr("cwd", r.cwd);
            try jw.kOptStr("worktreeBase", r.worktree_base);
            try jw.kOptStr("model", r.model);
            try jw.kStr("prompt", r.prompt);
            try jw.kOptInt("lastRunAt", r.last_run_at);
            try jw.kOptInt("nextRunAt", r.next_run_at);
            try jw.kOptStr("lastStatus", r.last_status);
            try jw.kOptStr("lastSession", r.last_session);
            try jw.kInt("createdAt", r.created_at);
            try jw.end();
        }
        try jw.endArr();
    }

    // ------------------------------------------------------------ MCP Events log

    pub fn appendEvent(s: *Store, kind: []const u8, mid: ?[]const u8, sid: ?[]const u8, payload: ?[]const u8, now: i64) void {
        s.lock();
        defer s.unlock();
        s.db.run("INSERT INTO mcp_events (at, kind, machine_id, session_id, payload) VALUES (?, ?, ?, ?, ?)", .{ now, kind, mid, sid, payload }) catch {};
        s.db.run("DELETE FROM mcp_events WHERE seq <= (SELECT COALESCE(MAX(seq), 0) - 1000 FROM mcp_events)", .{}) catch {};
    }

    pub fn eventsSinceJson(s: *Store, jw: *Jw, since: i64, limit: i64) !void {
        s.lock();
        defer s.unlock();
        var st = try s.db.query("SELECT seq, at, kind, machine_id, session_id, payload FROM mcp_events WHERE seq > ? ORDER BY seq ASC LIMIT ?", .{ since, limit });
        defer st.deinit();
        try jw.arr();
        while (try st.step()) {
            try jw.obj();
            try jw.kInt("seq", st.int(0));
            try jw.kInt("at", st.int(1));
            try jw.kStr("kind", st.text(2).?);
            try jw.kOptStr("machineId", st.text(3));
            try jw.kOptStr("sessionId", st.text(4));
            try jw.kOptStr("payload", st.text(5));
            try jw.end();
        }
        try jw.endArr();
    }

    // ------------------------------------------------------------ Grok Bot FTS5 search index

    pub fn upsertGrokMessage(s: *Store, agent_id: []const u8, entry_id: []const u8, seq: i64, role: []const u8, text: []const u8, ts_ms: i64) void {
        if (text.len == 0) return;
        s.lock();
        defer s.unlock();
        s.db.run("INSERT INTO grok_messages (agent_id, entry_id, seq, role, text, ts_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(agent_id, entry_id) DO UPDATE SET seq = excluded.seq, role = excluded.role, text = excluded.text, ts_ms = excluded.ts_ms", .{ agent_id, entry_id, seq, role, text, ts_ms }) catch return;
        s.db.run("DELETE FROM grok_messages_fts WHERE agent_id = ? AND entry_id = ?", .{ agent_id, entry_id }) catch {};
        s.db.run("INSERT INTO grok_messages_fts (agent_id, entry_id, text) VALUES (?, ?, ?)", .{ agent_id, entry_id, text }) catch {};
    }

    pub fn deleteGrokMessage(s: *Store, agent_id: []const u8, entry_id: []const u8) void {
        s.lock();
        defer s.unlock();
        s.db.run("DELETE FROM grok_messages WHERE agent_id = ? AND entry_id = ?", .{ agent_id, entry_id }) catch {};
        s.db.run("DELETE FROM grok_messages_fts WHERE agent_id = ? AND entry_id = ?", .{ agent_id, entry_id }) catch {};
    }

    pub fn clearGrokMessages(s: *Store, agent_id: []const u8) void {
        s.lock();
        defer s.unlock();
        s.db.run("DELETE FROM grok_messages WHERE agent_id = ?", .{agent_id}) catch {};
        s.db.run("DELETE FROM grok_messages_fts WHERE agent_id = ?", .{agent_id}) catch {};
    }

    pub fn grokMessageCount(s: *Store, agent_id: ?[]const u8) i64 {
        s.lock();
        defer s.unlock();
        if (agent_id) |aid| {
            var st = s.db.query("SELECT COUNT(*) FROM grok_messages WHERE agent_id = ?", .{aid}) catch return 0;
            defer st.deinit();
            return if (st.step() catch false) st.int(0) else 0;
        }
        var st = s.db.query("SELECT COUNT(*) FROM grok_messages", .{}) catch return 0;
        defer st.deinit();
        return if (st.step() catch false) st.int(0) else 0;
    }

    fn buildFtsQuery(a: Allocator, raw: []const u8) ![]u8 {
        var out: std.ArrayList(u8) = .empty;
        var it = std.mem.tokenizeAny(u8, raw, " \t\r\n");
        var count: usize = 0;
        while (it.next()) |tok| {
            var clean: std.ArrayList(u8) = .empty;
            for (tok) |ch| {
                if (ch == '"' or ch == '\'' or ch == '*' or ch == '(' or ch == ')' or ch == ':' or ch == '^') continue;
                try clean.append(a, ch);
            }
            if (clean.items.len == 0) continue;
            if (count > 0) try out.append(a, ' ');
            try out.append(a, '"');
            try out.appendSlice(a, clean.items);
            try out.appendSlice(a, "\"*");
            count += 1;
            if (count >= 12) break;
        }
        return out.toOwnedSlice(a);
    }

    pub fn searchGrokMessagesJson(s: *Store, a: Allocator, jw: *Jw, raw_query: []const u8, agent_id: ?[]const u8, limit: i64) !void {
        const fts_q = try buildFtsQuery(a, raw_query);
        if (fts_q.len == 0) {
            try jw.arr();
            try jw.endArr();
            return;
        }
        s.lock();
        defer s.unlock();
        const lim = @max(@as(i64, 1), @min(limit, 50));
        try jw.arr();
        if (agent_id) |aid| {
            var st = try s.db.query("SELECT f.agent_id, f.entry_id, m.seq, m.role, m.ts_ms, snippet(grok_messages_fts, 2, '', '', '…', 24) FROM grok_messages_fts f JOIN grok_messages m ON m.agent_id = f.agent_id AND m.entry_id = f.entry_id WHERE grok_messages_fts MATCH ? AND f.agent_id = ? ORDER BY bm25(grok_messages_fts), m.ts_ms DESC LIMIT ?", .{ fts_q, aid, lim });
            defer st.deinit();
            while (try st.step()) {
                try jw.obj();
                try jw.kStr("agentId", st.text(0) orelse "");
                try jw.kStr("entryId", st.text(1) orelse "");
                try jw.kInt("seq", st.int(2));
                try jw.kStr("role", st.text(3) orelse "");
                try jw.kInt("timestampMs", st.int(4));
                try jw.kStr("snippet", st.text(5) orelse "");
                try jw.end();
            }
        } else {
            var st = try s.db.query("SELECT f.agent_id, f.entry_id, m.seq, m.role, m.ts_ms, snippet(grok_messages_fts, 2, '', '', '…', 24) FROM grok_messages_fts f JOIN grok_messages m ON m.agent_id = f.agent_id AND m.entry_id = f.entry_id WHERE grok_messages_fts MATCH ? ORDER BY bm25(grok_messages_fts), m.ts_ms DESC LIMIT ?", .{ fts_q, lim });
            defer st.deinit();
            while (try st.step()) {
                try jw.obj();
                try jw.kStr("agentId", st.text(0) orelse "");
                try jw.kStr("entryId", st.text(1) orelse "");
                try jw.kInt("seq", st.int(2));
                try jw.kStr("role", st.text(3) orelse "");
                try jw.kInt("timestampMs", st.int(4));
                try jw.kStr("snippet", st.text(5) orelse "");
                try jw.end();
            }
        }
        try jw.endArr();
    }
};

test "store smoke" {
    var threaded: Io.Threaded = .init(std.testing.allocator, .{});
    defer threaded.deinit();
    var s = try Store.open(threaded.io(), ":memory:");
    try s.createMachine("m_1", "box", "tok", false, null, 1);
    const id = (try s.machineIdByToken(std.testing.allocator, "tok")).?;
    defer std.testing.allocator.free(id);
    try std.testing.expectEqualStrings("m_1", id);
    try s.kvSet("a", "1");
    const v = (try s.kvGet(std.testing.allocator, "a")).?;
    defer std.testing.allocator.free(v);
    try std.testing.expectEqualStrings("1", v);
}