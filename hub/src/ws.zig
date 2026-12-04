//! RFC 6455 WebSocket framing over std.Io Reader/Writer, with large and
//! fragmented message support (std.http.Server.WebSocket only reads messages that
//! fit its input buffer).
const std = @import("std");
const Io = std.Io;
const Allocator = std.mem.Allocator;

pub const Opcode = enum(u4) { continuation = 0, text = 1, binary = 2, close = 8, ping = 9, pong = 10, _ };

pub const Msg = struct {
    op: Opcode,
    data: []u8,
};

pub const ReadError = error{ Closed, Protocol, TooLarge, OutOfMemory, ReadFailed, EndOfStream, WriteFailed };

pub const Conn = struct {
    in: *Io.Reader,
    out: *Io.Writer,
    io: Io,
    wmu: Io.Mutex = .init,
    max_len: usize = 96 << 20,
    closed: std.atomic.Value(bool) = .init(false),

    fn readFrame(c: *Conn, a: Allocator, fin: *bool, op: *Opcode) ReadError![]u8 {
        const h0 = try c.in.takeByte();
        const h1 = try c.in.takeByte();
        fin.* = (h0 & 0x80) != 0;
        if ((h0 & 0x70) != 0) return error.Protocol;
        op.* = @fromBackingInt(@as(u4, @truncate(h0 & 0x0f)));
        const masked = (h1 & 0x80) != 0;
        var len: u64 = h1 & 0x7f;
        if (len == 126) len = try c.in.takeInt(u16, .big) else if (len == 127) len = try c.in.takeInt(u64, .big);
        if (len > c.max_len) return error.TooLarge;
        var mask: [4]u8 = .{ 0, 0, 0, 0 };
        if (masked) mask = (try c.in.takeArray(4)).*;
        const n: usize = @intCast(len);
        const buf = try a.alloc(u8, n);
        errdefer a.free(buf);
        try c.in.readSliceAll(buf);
        if (masked) for (buf, 0..) |*b, i| {
            b.* ^= mask[i & 3];
        };
        return buf;
    }

    /// Read one complete data message (text/binary). Pings are answered, pongs
    /// skipped, close returns error.Closed. Caller frees msg.data with a.
    pub fn read(c: *Conn, a: Allocator) ReadError!Msg {
        var acc: std.ArrayList(u8) = .empty;
        defer acc.deinit(a);
        var msg_op: ?Opcode = null;
        while (true) {
            var fin: bool = false;
            var op: Opcode = .text;
            const payload = try c.readFrame(a, &fin, &op);
            switch (op) {
                .ping => {
                    defer a.free(payload);
                    c.write(payload, .pong) catch return error.WriteFailed;
                    continue;
                },
                .pong => {
                    a.free(payload);
                    continue;
                },
                .close => {
                    a.free(payload);
                    c.write("", .close) catch {};
                    return error.Closed;
                },
                .text, .binary => {
                    if (msg_op != null) {
                        a.free(payload);
                        return error.Protocol;
                    }
                    if (fin) return .{ .op = op, .data = payload };
                    msg_op = op;
                    acc.appendSlice(a, payload) catch {
                        a.free(payload);
                        return error.OutOfMemory;
                    };
                    a.free(payload);
                },
                .continuation => {
                    defer a.free(payload);
                    if (msg_op == null) return error.Protocol;
                    if (acc.items.len + payload.len > c.max_len) return error.TooLarge;
                    try acc.appendSlice(a, payload);
                    if (fin) return .{ .op = msg_op.?, .data = try acc.toOwnedSlice(a) };
                },
                else => {
                    a.free(payload);
                    return error.Protocol;
                },
            }
        }
    }

    /// Write one unfragmented, unmasked frame from several parts (thread-safe).
    pub fn writeParts(c: *Conn, parts: []const []const u8, op: Opcode) !void {
        var total: u64 = 0;
        for (parts) |p| total += p.len;
        var hdr: [10]u8 = undefined;
        var hl: usize = 2;
        hdr[0] = 0x80 | @as(u8, @backingInt(op));
        if (total < 126) {
            hdr[1] = @intCast(total);
        } else if (total <= 0xffff) {
            hdr[1] = 126;
            std.mem.writeInt(u16, hdr[2..4], @intCast(total), .big);
            hl = 4;
        } else {
            hdr[1] = 127;
            std.mem.writeInt(u64, hdr[2..10], total, .big);
            hl = 10;
        }
        c.wmu.lockUncancelable(c.io);
        defer c.wmu.unlock(c.io);
        // Checked under the write lock: markClosed() takes the same lock, so no
        // writer can touch the (stack-owned) stream buffers after the owner exits.
        if (c.closed.load(.acquire)) return error.WriteFailed;
        errdefer c.closed.store(true, .release);
        try c.out.writeAll(hdr[0..hl]);
        for (parts) |p| try c.out.writeAll(p);
        try c.out.flush();
    }

    /// Called by the owning connection thread before its buffers go out of scope.
    pub fn markClosed(c: *Conn) void {
        c.wmu.lockUncancelable(c.io);
        defer c.wmu.unlock(c.io);
        c.closed.store(true, .release);
    }

    pub fn isClosed(c: *Conn) bool {
        return c.closed.load(.acquire);
    }

    pub fn write(c: *Conn, data: []const u8, op: Opcode) !void {
        return c.writeParts(&.{data}, op);
    }
};