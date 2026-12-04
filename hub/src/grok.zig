//! Grok Bot bridge: dispatch tasks to a Bot's routine webhook, accept result
//! callbacks, and optionally relay results into the originating DSH session.
const std = @import("std");
const Allocator = std.mem.Allocator;
const util = @import("util.zig");
const server = @import("server.zig");
const net = @import("net.zig");
const settings = @import("settings.zig");
const api_mod = @import("api.zig");
const Fleet = @import("fleet.zig").Fleet;
const Request = server.Request;
const Jw = util.Jw;
const Value = util.Value;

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

fn publishBots(a: Allocator) void {
    var jw: Jw = undefined;
    jw.init(a);
    jw.obj() catch return;
    jw.kStr("t", "grok-bots") catch return;
    jw.key("bots") catch return;
    f().store.botsJson(&jw) catch return;
    jw.end() catch return;
    f().broadcast(jw.written());
}

pub fn publishTask(a: Allocator, id: []const u8) void {
    var jw: Jw = undefined;
    jw.init(a);
    jw.obj() catch return;
    jw.kStr("t", "grok-task") catch return;
    jw.key("task") catch return;
    _ = f().store.taskJson(&jw, id) catch return;
    jw.end() catch return;
    f().broadcast(jw.written());
}

fn validWebhook(u: []const u8) bool {
    return std.mem.startsWith(u8, u, "https://") and u.len < 2048 and std.mem.findScalar(u8, u, ' ') == null;
}

pub fn api(req: *Request, s: []const []const u8, actor: []const u8) !void {
    const a = req.a;
    const m = req.method;
    if (s.len >= 1 and eq(s[0], "bots")) {
        if (s.len == 1 and m == .GET) {
            var jw: Jw = undefined;
            jw.init(a);
            try f().store.botsJson(&jw);
            return server.respondJson(req, .ok, jw.written());
        }
        if (s.len == 1 and m == .POST) {
            const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
            const name = util.str(v, "name") orelse return server.respondError(req, .bad_request, "bad-request", "name required");
            const url = util.str(v, "webhookUrl") orelse return server.respondError(req, .bad_request, "bad-request", "webhookUrl required");
            const key = util.str(v, "webhookKey") orelse return server.respondError(req, .bad_request, "bad-request", "webhookKey required");
            if (!validWebhook(url)) return server.respondError(req, .bad_request, "bad-request", "webhookUrl must be https");
            const id = try std.fmt.allocPrint(a, "g_{s}", .{try util.randomHex(a, 5)});
            try f().store.createBot(id, name[0..@min(name.len, 80)], url, key, util.str(v, "description"), util.nowMs());
            f().store.audit(actor, "grok.bot.create", null, null, name, util.nowMs());
            publishBots(a);
            return server.respondJson(req, .ok, try std.fmt.allocPrint(a, "{{\"id\":{f}}}", .{std.json.fmt(id, .{})}));
        }
        if (s.len == 2 and (m == .PATCH or m == .DELETE)) {
            if (m == .DELETE) {
                try f().store.deleteBot(s[1]);
                f().store.audit(actor, "grok.bot.delete", null, null, s[1], util.nowMs());
            } else {
                const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
                const url = util.str(v, "webhookUrl");
                if (url) |u| if (!validWebhook(u)) return server.respondError(req, .bad_request, "bad-request", "webhookUrl must be https");
                const key = util.str(v, "webhookKey");
                try f().store.updateBot(s[1], util.str(v, "name"), url, if (key) |k| (if (k.len == 0) null else k) else null, util.str(v, "description"));
                f().store.audit(actor, "grok.bot.update", null, null, s[1], util.nowMs());
            }
            publishBots(a);
            return server.respondJson(req, .ok, "{\"ok\":true}");
        }
    }
    if (s.len >= 1 and eq(s[0], "tasks")) {
        if (s.len == 1 and m == .GET) {
            var jw: Jw = undefined;
            jw.init(a);
            try f().store.tasksJson(&jw, 200);
            return server.respondJson(req, .ok, jw.written());
        }
        if (s.len == 1 and m == .POST) {
            const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
            const bot_id = util.str(v, "botId") orelse return server.respondError(req, .bad_request, "bad-request", "botId required");
            const prompt = util.str(v, "prompt") orelse return server.respondError(req, .bad_request, "bad-request", "prompt required");
            const origin = if (util.field(v, "origin")) |o| switch (o) {
                .object => try util.stringify(a, o),
                else => null,
            } else null;
            const payload = if (util.field(v, "payload")) |p| switch (p) {
                .null => null,
                else => try util.stringify(a, p),
            } else null;
            const id = dispatch(a, bot_id, prompt, payload, origin, util.boolean(v, "relay") orelse false, actor) catch |e| switch (e) {
                error.UnknownBot => return server.respondError(req, .not_found, "not-found", "unknown bot"),
                else => return e,
            };
            var jw: Jw = undefined;
            jw.init(a);
            _ = try f().store.taskJson(&jw, id);
            return server.respondJson(req, .ok, jw.written());
        }
        if (s.len == 2 and m == .POST) {
            const v = body(req) orelse return server.respondError(req, .bad_request, "bad-request", "JSON body required");
            const status = util.str(v, "status") orelse "done";
            if (!(eq(status, "done") or eq(status, "failed") or eq(status, "dispatched") or eq(status, "pending"))) return server.respondError(req, .bad_request, "bad-request", "bad status");
            const result = util.str(v, "result");
            try f().store.updateTask(s[1], status, null, result, null, util.boolean(v, "relay"), util.nowMs());
            f().store.audit(actor, "grok.task.complete", null, null, s[1], util.nowMs());
            publishTask(a, s[1]);
            if (util.boolean(v, "relay") orelse false) relay(a, s[1]);
            return server.respondJson(req, .ok, "{\"ok\":true}");
        }
    }
    return server.respondError(req, .not_found, "not-found", "unknown endpoint");
}

/// Create and dispatch a task. Returns its id.
pub fn dispatch(a: Allocator, bot_id: []const u8, prompt: []const u8, payload: ?[]const u8, origin: ?[]const u8, relay_flag: bool, actor: []const u8) ![]const u8 {
    const bot = (try f().store.getBot(a, bot_id)) orelse return error.UnknownBot;
    const id = try std.fmt.allocPrint(a, "t_{s}", .{try util.randomHex(a, 8)});
    const cb_token = try util.randomToken(a, "grokcb");
    try f().store.createTask(id, bot_id, prompt, payload, cb_token, actor, origin, relay_flag, util.nowMs());
    f().store.audit(actor, "grok.task.dispatch", null, null, prompt[0..@min(prompt.len, 1000)], util.nowMs());
    const s = settings.load(f().store, a);
    var jw: Jw = undefined;
    jw.init(a);
    try jw.obj();
    try jw.key("fleetTask");
    try jw.obj();
    try jw.kStr("id", id);
    try jw.kStr("prompt", prompt);
    try jw.kRaw("payload", payload);
    if (s.grok_callback_base) |base| {
        const b = std.mem.trimEnd(u8, base, "/");
        try jw.kStr("callbackUrl", try std.fmt.allocPrint(a, "{s}/hooks/grok/{s}", .{ b, id }));
        try jw.kStr("callbackToken", cb_token);
    } else {
        try jw.kRaw("callbackUrl", null);
        try jw.kRaw("callbackToken", null);
    }
    try jw.kRaw("origin", origin);
    try jw.end();
    try jw.end();
    const job = try util.gpa.create(Job);
    job.* = .{
        .id = try util.gpa.dupe(u8, id),
        .url = try util.gpa.dupe(u8, bot.webhook_url),
        .auth = try std.fmt.allocPrint(util.gpa, "Bearer {s}", .{bot.webhook_key}),
        .body = try util.gpa.dupe(u8, jw.written()),
    };
    const t = try std.Thread.spawn(.{}, sendJob, .{job});
    t.detach();
    publishTask(a, id);
    return id;
}

const Job = struct { id: []u8, url: []u8, auth: []u8, body: []u8 };

fn sendJob(job: *Job) void {
    const g = util.gpa;
    defer {
        g.free(job.id);
        g.free(job.url);
        g.free(job.auth);
        g.free(job.body);
        g.destroy(job);
    }
    var arena: std.heap.ArenaAllocator = .init(g);
    defer arena.deinit();
    const a = arena.allocator();
    const res = net.request(a, .POST, job.url, job.auth, "application/json", &.{}, job.body) catch |e| {
        f().store.updateTask(job.id, "failed", null, null, @errorName(e), null, util.nowMs()) catch {};
        publishTask(a, job.id);
        return;
    };
    const ok = res.status >= 200 and res.status < 300;
    const err: ?[]const u8 = if (ok) null else res.body[0..@min(res.body.len, 500)];
    f().store.updateTask(job.id, if (ok) "dispatched" else "failed", res.status, null, err, null, util.nowMs()) catch {};
    publishTask(a, job.id);
}

/// POST /hooks/grok/{taskId} from the Bot.
pub fn callback(req: *Request) !void {
    const a = req.a;
    if (req.method != .POST) return server.respond(req, .method_not_allowed, "text/plain", "POST only");
    const id = req.path["/hooks/grok/".len..];
    if (id.len == 0 or id.len > 64) return server.respond(req, .not_found, "text/plain", "not found");
    const auth = req.header("authorization") orelse return server.respond(req, .unauthorized, "text/plain", "unauthorized");
    if (!std.mem.startsWith(u8, auth, "Bearer ")) return server.respond(req, .unauthorized, "text/plain", "unauthorized");
    if (!(f().store.taskCallbackOk(id, std.mem.trim(u8, auth[7..], " ")) catch false)) return server.respond(req, .unauthorized, "text/plain", "unauthorized");
    const v = body(req) orelse return server.respond(req, .bad_request, "text/plain", "json required");
    const st_in = util.str(v, "status") orelse "done";
    const st: []const u8 = if (eq(st_in, "failed")) "failed" else "done";
    const result: ?[]const u8 = if (util.field(v, "result")) |r| switch (r) {
        .string => |x| x[0..@min(x.len, 200_000)],
        else => try util.stringify(a, r),
    } else null;
    try f().store.updateTask(id, st, null, result, null, null, util.nowMs());
    f().store.audit("grok-bot", "grok.task.callback", null, null, id, util.nowMs());
    publishTask(a, id);
    f().toast("info", "Grok Bot finished a fleet task");
    if (try f().store.taskInfo(a, id)) |ti| if (ti.relay) relay(a, id);
    return server.respondJson(req, .ok, "{\"ok\":true}");
}

/// Prompt the task's origin DSH session with the result.
fn relay(a: Allocator, id: []const u8) void {
    const ti = (f().store.taskInfo(a, id) catch return) orelse return;
    const origin = ti.origin orelse return;
    const ov = std.json.parseFromSliceLeaky(Value, a, origin, .{}) catch return;
    const mid = util.str(ov, "machineId") orelse return;
    const sid = util.str(ov, "sessionId") orelse return;
    const text = std.fmt.allocPrint(a, "Result from Grok Bot (fleet task {s}, status {s}):\n\n{s}", .{ id, ti.status, ti.result orelse "(no result)" }) catch return;
    _ = api_mod.sendPrompt(a, mid, sid, text, "queue", "grok-relay") catch {};
}