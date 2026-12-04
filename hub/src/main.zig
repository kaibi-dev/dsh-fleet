//! dsh-fleet hub: tailnet control plane for DeepSeek Harness hosts, Cursor, and Grok Bot.
const std = @import("std");
const Io = std.Io;
const util = @import("util.zig");
const net = @import("net.zig");
const server = @import("server.zig");
const agents = @import("agents.zig");
const settings = @import("settings.zig");
const notify = @import("notify.zig");
const cloud = @import("cursor_cloud.zig");
const grokbot = @import("grokbot.zig");
const spotify = @import("spotify.zig");
const youtube = @import("youtube.zig");
const twitter = @import("twitter.zig");
const api = @import("api.zig");
const update = @import("update.zig");
const repos = @import("repos.zig");
const clickup = @import("clickup.zig");
const pricing = @import("pricing.zig");
const orchestrate = @import("orchestrate.zig");
const Store = @import("store.zig").Store;
const Fleet = @import("fleet.zig").Fleet;

pub const std_options: std.Options = .{ .log_level = .info };

const usage =
    \\usage: dsh-fleet [options]
    \\  --state <dir>       state directory (default ~/.dsh-fleet)
    \\  --root <dir>        repo root holding ui/, install/, agent/ (default: exe dir/../..)
    \\  --port <n>          loopback TCP port (default 8460)
    \\  --callback-port <n>    loopback port serving only /hooks/grok/* (default 8462, 0 = off)
    \\  --public-mcp-port <n>  loopback port serving only /mcp for Funnel/Cloudflare tunnels (default 8464, 0 = off)
    \\  --public-url <url>     tailnet base URL (default https://<tailscale dns name>:8460)
    \\  --owner <login>     Tailscale login allowed by default (default: discovered)
    \\
;

pub fn main(init: std.process.Init) !void {
    const gpa = std.heap.smp_allocator;
    util.gpa = gpa;
    util.io = init.io;
    const arena = init.arena.allocator();
    const env = init.environ_map;

    var state_dir: []const u8 = "";
    var root: []const u8 = "";
    var port: u16 = 8460;
    var cb_port: u16 = 8462;
    var ts_port: u16 = 8463;
    var public_mcp_port: u16 = 8464;
    var public_url: []const u8 = "";
    var owner: []const u8 = "";
    var argv = try init.minimal.args.iterateAllocator(arena);
    _ = argv.skip();
    while (argv.next()) |arg| {
        if (std.mem.eql(u8, arg, "--state")) state_dir = argv.next() orelse return fail(usage)
        else if (std.mem.eql(u8, arg, "--root")) root = argv.next() orelse return fail(usage)
        else if (std.mem.eql(u8, arg, "--port")) port = try std.fmt.parseInt(u16, argv.next() orelse return fail(usage), 10)
        else if (std.mem.eql(u8, arg, "--tsproxy-port")) ts_port = try std.fmt.parseInt(u16, argv.next() orelse return fail(usage), 10)
        else if (std.mem.eql(u8, arg, "--callback-port")) cb_port = try std.fmt.parseInt(u16, argv.next() orelse return fail(usage), 10)
        else if (std.mem.eql(u8, arg, "--public-mcp-port")) public_mcp_port = try std.fmt.parseInt(u16, argv.next() orelse return fail(usage), 10)
        else if (std.mem.eql(u8, arg, "--public-url")) public_url = argv.next() orelse return fail(usage)
        else if (std.mem.eql(u8, arg, "--owner")) owner = argv.next() orelse return fail(usage)
        else if (std.mem.eql(u8, arg, "-h") or std.mem.eql(u8, arg, "--help")) return fail(usage)
        else {
            std.log.err("unknown argument {s}", .{arg});
            return fail(usage);
        }
    }
    const home = env.get("HOME") orelse "/tmp";
    util.home = home;
    if (state_dir.len == 0) state_dir = try std.fs.path.join(arena, &.{ home, ".dsh-fleet" });
    if (root.len == 0) {
        // zig-out/bin/dsh-fleet -> repo root is three levels up (hub/zig-out/bin).
        const exe = try std.process.executableDirPathAlloc(init.io, arena);
        root = try std.fs.path.resolve(arena, &.{ exe, "..", "..", ".." });
    }
    try Io.Dir.cwd().createDirPath(init.io, state_dir);
    const run_dir = try std.fs.path.join(arena, &.{ state_dir, "run" });
    try Io.Dir.cwd().createDirPath(init.io, run_dir);

    // Tailscale facts.
    var ts_name: []const u8 = "";
    if (std.process.run(arena, init.io, .{ .argv = &.{ "tailscale", "status", "--json" }, .stdout_limit = .limited(16 << 20) })) |res| {
        if (std.json.parseFromSliceLeaky(util.Value, arena, res.stdout, .{ .ignore_unknown_fields = true })) |v| {
            const self = util.field(v, "Self");
            if (util.str(self, "DNSName")) |d| ts_name = std.mem.trimEnd(u8, d, ".");
            // A tagged node (e.g. tag:server) has no human owner; fall back to the
            // tailnet's only human login when there is exactly one, else require --owner.
            if (owner.len == 0) owner = discoverOwner(arena, v);
        } else |_| {}
    } else |e| std.log.warn("tailscale status failed: {t}", .{e});
    if (public_url.len == 0) public_url = if (ts_name.len > 0) try std.fmt.allocPrint(arena, "https://{s}:{d}", .{ ts_name, port }) else try std.fmt.allocPrint(arena, "http://127.0.0.1:{d}", .{port});
    settings.default_owner = owner;
    notify.public_url = public_url;

    // Admin token (0600).
    const tok_path = try std.fs.path.join(arena, &.{ state_dir, "admin.token" });
    const admin_token = Io.Dir.cwd().readFileAlloc(init.io, tok_path, arena, .limited(256)) catch blk: {
        const t = try util.randomToken(arena, "dshfleetadmin");
        try Io.Dir.cwd().writeFile(init.io, .{ .sub_path = tok_path, .data = t, .flags = .{ .permissions = .fromMode(0o600) } });
        break :blk t;
    };

    const db_path = try std.fmt.allocPrintSentinel(arena, "{s}/fleet.db", .{state_dir}, 0);
    const store = try arena.create(Store);
    store.* = try Store.open(init.io, db_path);
    Io.Dir.cwd().setFilePermissions(init.io, db_path, .fromMode(0o600), .{}) catch {};

    net.init();
    const fleet = try arena.create(Fleet);
    fleet.* = .{ .gpa = gpa, .io = init.io, .store = store };
    fleet.agent_dir = try std.fs.path.join(arena, &.{ root, "agent" });
    // The agent version this hub ships (what /install/<code>/agent.tgz and the
    // hot-update channel contain).
    const agent_version = update.shippedVersion(fleet, arena) catch "unknown";
    fleet.hub_info = try std.fmt.allocPrint(arena, "{{\"version\":\"{s}\",\"agentVersion\":{f},\"publicUrl\":{f},\"tailnetName\":{f},\"owner\":{f},\"localPort\":{d},\"publicMcpPort\":{d},\"startedAt\":{d}}}", .{ api.version, std.json.fmt(agent_version, .{}), std.json.fmt(public_url, .{}), std.json.fmt(ts_name, .{}), std.json.fmt(owner, .{}), port, public_mcp_port, util.nowMs() });

    server.cfg = .{
        .ui_dir = try std.fs.path.join(arena, &.{ root, "ui" }),
        .install_dir = try std.fs.path.join(arena, &.{ root, "install" }),
        .agent_dir = try std.fs.path.join(arena, &.{ root, "agent" }),
        .state_dir = state_dir,
        .public_url = public_url,
        .ts_name = ts_name,
        .local_port = port,
        .public_mcp_port = public_mcp_port,
        .local_ws_url = try std.fmt.allocPrint(arena, "ws://127.0.0.1:{d}", .{port}),
        .admin_token = std.mem.trim(u8, admin_token, " \r\n\t"),
        .hostname_short = "",
    };
    server.fleet = fleet;
    clickup.publish();

    const sock_path = try std.fs.path.join(arena, &.{ run_dir, "hub.sock" });
    _ = try server.listenTcp("127.0.0.1", port, .tcp);
    _ = try server.listenUnix(sock_path);
    if (cb_port != 0) _ = try server.listenTcp("127.0.0.1", cb_port, .callback);
    if (public_mcp_port != 0) _ = try server.listenTcp("127.0.0.1", public_mcp_port, .public_mcp);
    if (ts_port != 0) {
        server.tsproxy_port = ts_port;
        _ = try server.listenTcp("127.0.0.1", ts_port, .tsproxy);
    }

    (try std.Thread.spawn(.{}, agents.flusher, .{fleet})).detach();
    (try std.Thread.spawn(.{}, agents.pinger, .{fleet})).detach();
    (try std.Thread.spawn(.{}, cloud.poller, .{})).detach();
    (try std.Thread.spawn(.{}, grokbot.poller, .{})).detach();
    (try std.Thread.spawn(.{}, server.janitor, .{})).detach();
    (try std.Thread.spawn(.{}, repos.scanner, .{})).detach();
    (try std.Thread.spawn(.{}, repos.githubPoller, .{})).detach();
    (try std.Thread.spawn(.{}, clickup.poller, .{})).detach();
    pricing.init(store);
    (try std.Thread.spawn(.{}, pricing.fetcher, .{})).detach();
    spotify.init();
    (try std.Thread.spawn(.{}, spotify.poller, .{})).detach();
    youtube.init();
    twitter.init();
    (try std.Thread.spawn(.{}, orchestrate.poller, .{})).detach();

    std.log.info("dsh-fleet {s} listening: tcp 127.0.0.1:{d}, unix {s}, callback 127.0.0.1:{d}, public_mcp 127.0.0.1:{d}, tsproxy 127.0.0.1:{d}", .{ api.version, port, sock_path, cb_port, public_mcp_port, ts_port });
    std.log.info("public url {s}; owner {s}; root {s}; state {s}", .{ public_url, if (owner.len > 0) owner else "(none: set --owner or settings.allowedLogins)", root, state_dir });
    while (true) util.sleepMs(60_000);
}

fn discoverOwner(a: std.mem.Allocator, v: util.Value) []const u8 {
    const self = util.field(v, "Self");
    const tagged = if (util.field(self, "Tags")) |t| switch (t) {
        .array => |x| x.items.len > 0,
        else => false,
    } else false;
    const users = util.obj(util.field(v, "User")) orelse return "";
    if (!tagged) if (util.int(self, "UserID")) |uid| {
        var buf: [32]u8 = undefined;
        const key = std.fmt.bufPrint(&buf, "{d}", .{uid}) catch "";
        if (users.get(key)) |u| if (util.str(u, "LoginName")) |l| if (std.mem.findScalar(u8, l, '@') != null) return l;
    };
    // Tagged: the login owning the most peers that share this node's tailnet user is unknowable;
    // use the owner of the node named in DSH_FLEET_OWNER_HOST, else leave unset.
    _ = a;
    return "";
}

fn fail(msg: []const u8) !void {
    std.debug.print("{s}", .{msg});
    std.process.exit(2);
}