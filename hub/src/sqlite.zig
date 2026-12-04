//! Minimal hand-written SQLite3 C ABI bindings (Zig 0.17 moved @cImport into the
//! build system; this surface is small enough to declare directly).
const std = @import("std");
const Io = std.Io;

pub const sqlite3 = opaque {};
pub const sqlite3_stmt = opaque {};

const SQLITE_OK = 0;
const SQLITE_ROW = 100;
const SQLITE_DONE = 101;
const SQLITE_NULL = 5;
const OPEN_READWRITE = 0x2;
const OPEN_CREATE = 0x4;
const OPEN_FULLMUTEX = 0x10000;
/// SQLITE_TRANSIENT: sqlite copies bound text before returning.
const TRANSIENT: isize = -1;

extern "c" fn sqlite3_open_v2(filename: [*:0]const u8, db: *?*sqlite3, flags: c_int, vfs: ?[*:0]const u8) c_int;
extern "c" fn sqlite3_close_v2(db: ?*sqlite3) c_int;
extern "c" fn sqlite3_exec(db: ?*sqlite3, sql: [*:0]const u8, cb: ?*const anyopaque, arg: ?*anyopaque, err: ?*?[*:0]u8) c_int;
extern "c" fn sqlite3_prepare_v2(db: ?*sqlite3, sql: [*]const u8, n: c_int, stmt: *?*sqlite3_stmt, tail: ?*?[*]const u8) c_int;
extern "c" fn sqlite3_bind_text(s: ?*sqlite3_stmt, i: c_int, text: [*]const u8, n: c_int, destructor: isize) c_int;
extern "c" fn sqlite3_bind_int64(s: ?*sqlite3_stmt, i: c_int, v: i64) c_int;
extern "c" fn sqlite3_bind_null(s: ?*sqlite3_stmt, i: c_int) c_int;
extern "c" fn sqlite3_step(s: ?*sqlite3_stmt) c_int;
extern "c" fn sqlite3_column_text(s: ?*sqlite3_stmt, i: c_int) ?[*]const u8;
extern "c" fn sqlite3_column_bytes(s: ?*sqlite3_stmt, i: c_int) c_int;
extern "c" fn sqlite3_column_int64(s: ?*sqlite3_stmt, i: c_int) i64;
extern "c" fn sqlite3_column_type(s: ?*sqlite3_stmt, i: c_int) c_int;
extern "c" fn sqlite3_finalize(s: ?*sqlite3_stmt) c_int;
extern "c" fn sqlite3_errmsg(db: ?*sqlite3) [*:0]const u8;
extern "c" fn sqlite3_changes(db: ?*sqlite3) c_int;
extern "c" fn sqlite3_busy_timeout(db: ?*sqlite3, ms: c_int) c_int;

pub const Error = error{Sqlite};

pub const Db = struct {
    h: *sqlite3,
    /// Serializes statement use across hub threads (FULLMUTEX also protects the handle).
    mu: Io.Mutex = .init,

    pub fn open(path: [:0]const u8) !Db {
        var h: ?*sqlite3 = null;
        if (sqlite3_open_v2(path.ptr, &h, OPEN_READWRITE | OPEN_CREATE | OPEN_FULLMUTEX, null) != SQLITE_OK) {
            if (h) |x| {
                std.log.err("sqlite open {s}: {s}", .{ path, sqlite3_errmsg(x) });
                _ = sqlite3_close_v2(x);
            }
            return error.Sqlite;
        }
        _ = sqlite3_busy_timeout(h, 5000);
        return .{ .h = h.? };
    }

    pub fn close(db: *Db) void {
        _ = sqlite3_close_v2(db.h);
    }

    pub fn exec(db: *Db, sql: [:0]const u8) !void {
        var err: ?[*:0]u8 = null;
        if (sqlite3_exec(db.h, sql.ptr, null, null, &err) != SQLITE_OK) {
            std.log.err("sqlite exec: {s}", .{sqlite3_errmsg(db.h)});
            return error.Sqlite;
        }
    }

    pub fn prepare(db: *Db, sql: []const u8) !Stmt {
        var s: ?*sqlite3_stmt = null;
        if (sqlite3_prepare_v2(db.h, sql.ptr, @intCast(sql.len), &s, null) != SQLITE_OK) {
            std.log.err("sqlite prepare: {s} in: {s}", .{ sqlite3_errmsg(db.h), sql });
            return error.Sqlite;
        }
        return .{ .h = s.?, .db = db.h };
    }

    /// Prepare, bind a tuple of arguments, and return the statement ready to step.
    pub fn query(db: *Db, sql: []const u8, args: anytype) !Stmt {
        var s = try db.prepare(sql);
        errdefer s.deinit();
        inline for (args, 0..) |v, i| try s.bindAny(@intCast(i + 1), v);
        return s;
    }

    /// Run a statement that returns no rows.
    pub fn run(db: *Db, sql: []const u8, args: anytype) !void {
        var s = try db.query(sql, args);
        defer s.deinit();
        _ = try s.step();
    }

    /// Whether table has a column named col (PRAGMA table_info; names are trusted literals).
    pub fn hasColumn(db: *Db, table: []const u8, col: []const u8) !bool {
        var buf: [128]u8 = undefined;
        const sql = try std.fmt.bufPrint(&buf, "SELECT 1 FROM pragma_table_info('{s}') WHERE name = ?", .{table});
        var s = try db.query(sql, .{col});
        defer s.deinit();
        return try s.step();
    }

    pub fn changes(db: *Db) i64 {
        return sqlite3_changes(db.h);
    }
};

pub const Stmt = struct {
    h: *sqlite3_stmt,
    db: *sqlite3,

    pub fn deinit(s: *Stmt) void {
        _ = sqlite3_finalize(s.h);
    }

    pub fn bindText(s: *Stmt, i: c_int, v: []const u8) !void {
        if (sqlite3_bind_text(s.h, i, v.ptr, @intCast(v.len), TRANSIENT) != SQLITE_OK) return error.Sqlite;
    }
    pub fn bindInt(s: *Stmt, i: c_int, v: i64) !void {
        if (sqlite3_bind_int64(s.h, i, v) != SQLITE_OK) return error.Sqlite;
    }
    pub fn bindNull(s: *Stmt, i: c_int) !void {
        if (sqlite3_bind_null(s.h, i) != SQLITE_OK) return error.Sqlite;
    }

    pub fn bindAny(s: *Stmt, i: c_int, v: anytype) !void {
        const T = @TypeOf(v);
        switch (@typeInfo(T)) {
            .null => try s.bindNull(i),
            .optional => if (v) |x| try s.bindAny(i, x) else try s.bindNull(i),
            .bool => try s.bindInt(i, if (v) 1 else 0),
            .int, .comptime_int => try s.bindInt(i, @intCast(v)),
            .pointer => try s.bindText(i, v),
            else => @compileError("unsupported sqlite bind type " ++ @typeName(T)),
        }
    }

    /// Returns true when a row is available.
    pub fn step(s: *Stmt) !bool {
        const rc = sqlite3_step(s.h);
        if (rc == SQLITE_ROW) return true;
        if (rc == SQLITE_DONE) return false;
        std.log.err("sqlite step: {s}", .{sqlite3_errmsg(s.db)});
        return error.Sqlite;
    }

    pub fn isNull(s: *Stmt, i: c_int) bool {
        return sqlite3_column_type(s.h, i) == SQLITE_NULL;
    }
    /// Column text; valid until the next step/finalize.
    pub fn text(s: *Stmt, i: c_int) ?[]const u8 {
        if (s.isNull(i)) return null;
        const p = sqlite3_column_text(s.h, i) orelse return null;
        const n: usize = @intCast(sqlite3_column_bytes(s.h, i));
        return p[0..n];
    }
    pub fn int(s: *Stmt, i: c_int) i64 {
        return sqlite3_column_int64(s.h, i);
    }
    pub fn optInt(s: *Stmt, i: c_int) ?i64 {
        if (s.isNull(i)) return null;
        return sqlite3_column_int64(s.h, i);
    }
};

test "hasColumn" {
    var db = try Db.open(":memory:");
    defer db.close();
    try db.exec("CREATE TABLE m (id TEXT)");
    try std.testing.expect(try db.hasColumn("m", "id"));
    try std.testing.expect(!try db.hasColumn("m", "sort"));
    try db.exec("ALTER TABLE m ADD COLUMN sort INTEGER");
    try std.testing.expect(try db.hasColumn("m", "sort"));
}

test "sqlite roundtrip" {
    var db = try Db.open(":memory:");
    defer db.close();
    try db.exec("CREATE TABLE t (a TEXT, b INTEGER)");
    try db.run("INSERT INTO t VALUES (?, ?)", .{ "hi", 3 });
    try db.run("INSERT INTO t VALUES (?, ?)", .{ @as(?[]const u8, null), true });
    var s = try db.query("SELECT a, b FROM t ORDER BY rowid", .{});
    defer s.deinit();
    try std.testing.expect(try s.step());
    try std.testing.expectEqualStrings("hi", s.text(0).?);
    try std.testing.expectEqual(@as(i64, 3), s.int(1));
    try std.testing.expect(try s.step());
    try std.testing.expect(s.text(0) == null);
    try std.testing.expect(!(try s.step()));
}
