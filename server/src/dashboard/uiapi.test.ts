import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mock, test, type TestContext } from "node:test";
import { bench, start, type Bench } from "../../testing/admin.ts";
import { anEvent } from "../../testing/events.ts";
import { follow as followStream, type Followed } from "../../testing/streams.ts";
import { completeSetup, createSetupToken, signIn } from "../admin/browser-auth.ts";
import type { Options } from "../admin/service.ts";
import { adminAPI, adminAPIAt } from "../adminapi/handler.ts";
import { Bus } from "../events/bus.ts";
import { answer } from "../token/http.ts";
import { textLogger } from "../token/log.ts";
import { parseOrigin } from "./origin.ts";
import { Dashboard } from "./uiapi.ts";

const origin = "http://kman.localhost:8081";
const password = "correct-horse-battery";
const [minute, hour] = [60_000, 3_600_000];

type Reply = { status: number; headers: http.IncomingHttpHeaders; json: () => unknown };
type Call = (method: string, path: string, body?: string, headers?: http.OutgoingHttpHeaders) => Promise<Reply>;
type Install = Bench & { call: Call; logged: string[]; dashboard: Dashboard; port: number };

async function install(t: TestContext, at = origin, change: Partial<Options> = {}): Promise<Install> {
  const b = await bench(t, { passwordCost: { passes: 1, memory: 8 }, ...change });
  const logged: string[] = [];
  const log = textLogger((line) => logged.push(line), () => 0);
  const dashboard = new Dashboard({ origin: parseOrigin(at, false), admin: b.admin, log, clientIP: (req) => String(req.headers["x-test-ip"] ?? "192.0.2.7"), file: () => undefined });
  dashboard.mount("/ui/api/v1", adminAPIAt("/ui/api/v1", b.admin, log, dashboard.authorize));
  const api = adminAPI(b.admin, log);
  const handler = dashboard.wrap((req, res) => (req.url!.startsWith("/admin/v1/") ? api(req, res) : answer(req, res, 404, "other", {})));
  const server = http.createServer((req, res) => void handler(req, res)).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const call: Call = async (method, path, body, headers = {}) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers: { Host: new URL(at).host, ...headers }, agent: false });
    req.end(body);
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    let text = "";
    for await (const chunk of res.setEncoding("utf8")) text += chunk;
    return { status: res.statusCode!, headers: res.headers, json: () => JSON.parse(text) as unknown };
  };
  return { ...b, call, logged, dashboard, port };
}

const passwordBody = (password: string, more = {}) => JSON.stringify({ password, ...more });
const setupPath = async ({ admin }: Bench) => `/ui/api/auth/setup/${(await createSetupToken(admin, { actor: "system:setup", clientIP: "" }, "setup")).token}`;
const cookieOf = ({ headers }: Reply) => headers["set-cookie"]![0].split(";")[0];
const problem = (reply: Reply) => {
  const { code, message } = (reply.json() as { error: { code: string; message: string } }).error;
  return [reply.status, code, message];
};

async function signedIn(t: TestContext, at = origin, change: Partial<Options> = {}): Promise<Install & { cookie: string; use: Call }> {
  const i = await install(t, at, change);
  const same = { Origin: at, "Sec-Fetch-Site": "same-origin" };
  const reply = await i.call("POST", await setupPath(i), passwordBody(password), same);
  assert.equal(reply.status, 200);
  const cookie = cookieOf(reply);
  return { ...i, cookie, use: (method, path, body, headers) => i.call(method, path, body, { ...same, Cookie: cookie, ...headers }) };
}

test("the setup link sets the password, signs in, and works once", async (t) => {
  const i = await install(t);
  const { call } = i;
  const status = async (cookie = "") => (await call("GET", "/ui/api/auth/status", undefined, { Cookie: cookie })).json();
  assert.deepEqual(await status(), { needs_setup: true, authenticated: false });
  const path = await setupPath(i);
  const checked = (await call("GET", path)).json() as object;
  assert.deepEqual(Object.keys(checked), ["id", "purpose", "created_at", "expires_at"]);
  const bad = await call("GET", "/ui/api/auth/setup/nope");
  assert.deepEqual(problem(bad), [401, "unauthorized", "setup token is invalid, expired, or already used"]);
  assert.equal(bad.headers["kman-session"], undefined);
  assert.deepEqual(problem(await call("POST", path, passwordBody("short"))), [400, "invalid", "password must be at least 12 characters"]);
  const done = await call("POST", path, passwordBody(password));
  assert.match(done.headers["set-cookie"]![0], /^kman_session_8081=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict$/);
  assert.equal(done.headers["clear-site-data"], '"cache", "storage"');
  const { session } = done.json() as { session: { current: boolean } };
  assert.equal(session.current, true);
  assert.deepEqual(await status(cookieOf(done)), { needs_setup: false, authenticated: true, session });
  assert.deepEqual(await status("kman_session_8081=nope"), { needs_setup: false, authenticated: false });
  assert.equal((await call("POST", path, passwordBody(password))).status, 401);
});

test("only requests to the dashboard's host and from its own page are taken, and a refused one clears and sets nothing", async (t) => {
  const i = await install(t);
  const path = await setupPath(i);
  const refused: [status: number, code: string, headers: http.OutgoingHttpHeaders][] = [
    [421, "misdirected", { Host: "127.0.0.1:8081" }],
    [421, "misdirected", { Host: "evil.example:8081" }],
    [403, "forbidden", { "Sec-Fetch-Site": "cross-site" }],
    [403, "forbidden", { "Sec-Fetch-Site": "same-site" }],
    [403, "forbidden", { "Sec-Fetch-Site": "unexpected" }],
    [403, "forbidden", { Origin: "http://kman.localhost:8082" }],
    [403, "forbidden", { Origin: "null", "Sec-Fetch-Site": "same-origin" }],
  ];
  const targets: [method: string, path: string][] = [
    ["GET", "/ui/api/auth/status"], ["POST", path], ["POST", "/ui/api/auth/login"], ["POST", "/ui/api/auth/logout"], ["DELETE", "/ui/api/v1/upstreams/openai"],
  ];
  for (const [status, code, headers] of refused) {
    for (const [method, target] of targets) {
      const reply = await i.call(method, target, method === "POST" ? passwordBody(password) : undefined, headers);
      assert.deepEqual(problem(reply).slice(0, 2), [status, code], `${method} ${target} ${JSON.stringify(headers)}`);
      assert.deepEqual([reply.headers["set-cookie"], reply.headers["clear-site-data"]], [undefined, undefined]);
      assert.match(String(reply.headers["content-security-policy"]), /^default-src 'none'; /);
      assert.deepEqual([reply.headers["cache-control"], reply.headers["x-frame-options"]], ["no-store", "DENY"]);
    }
  }
  assert.equal((await i.call("POST", path, passwordBody(password), { "Sec-Fetch-Site": "none" })).status, 200);
});

test("behind a proxy that ends TLS, a change must name the origin it comes from", async (t) => {
  const at = "https://kman.example.com";
  const i = await install(t, at);
  const path = await setupPath(i);
  assert.deepEqual(problem(await i.call("POST", path, passwordBody(password))), [403, "forbidden", "cross-origin request refused"]);
  assert.equal((await i.call("GET", "/ui/api/auth/status")).status, 200);
  const done = await i.call("POST", path, passwordBody(password), { Origin: at });
  assert.match(done.headers["set-cookie"]![0], /^__Host-kman_session_443=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
});

test("the password signs in, for 30 days when asked, and signing out ends the session", async (t) => {
  const { call, use, cookie } = await signedIn(t);
  const wrong = await call("POST", "/ui/api/auth/login", passwordBody("wrong-password-1"));
  assert.deepEqual(problem(wrong), [401, "unauthorized", "invalid password"]);
  assert.equal(wrong.headers["clear-site-data"], undefined);
  const long = await call("POST", "/ui/api/auth/login", passwordBody(password, { remember: true }));
  assert.match(long.headers["set-cookie"]![0], /; Path=\/; Max-Age=2592000; HttpOnly; SameSite=Strict$/);
  const out = await use("POST", "/ui/api/auth/logout");
  assert.deepEqual([out.status, out.json(), out.headers["set-cookie"]], [200, { ok: true }, ["kman_session_8081=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict"]]);
  const gone = await use("GET", "/ui/api/v1/keys");
  assert.deepEqual([...problem(gone), gone.headers["kman-session"]], [401, "unauthorized", "dashboard session ended or invalid", "ended"]);
  assert.equal((await use("GET", "/ui/api/v1/keys", undefined, { Cookie: `other=1; ${cookie}; ${cookieOf(long)}` })).status, 200); // one of the two is live
});

test("too many wrong passwords are told when to try again", async (t) => {
  const { call } = await signedIn(t);
  for (let i = 0; i < 4; i++) await call("POST", "/ui/api/auth/login", passwordBody("wrong-password-1"));
  const reply = await call("POST", "/ui/api/auth/login", passwordBody(password));
  assert.deepEqual([...problem(reply), reply.headers["retry-after"]], [429, "rate_limited", "too many failed login attempts; retry after 1s", "1"]);
});

test("the admin API is served to a session and not to an admin token, and the other way round", async (t) => {
  const { call, use, cookie, audit } = await signedIn(t);
  assert.equal((await use("POST", "/ui/api/v1/upstreams", `{"preset":"openai"}`, { "X-Test-IP": "198.51.100.9" })).status, 201);
  assert.deepEqual([audit().at(-1)!.actor, audit().at(-1)!.clientIP], ["operator", "198.51.100.9"]);
  await use("POST", "/ui/api/auth/step-up", passwordBody(password));
  const { secret } = (await use("POST", "/ui/api/v1/admin-tokens", `{"name":"ci"}`)).json() as { secret: string };
  const bearer = { Authorization: `Bearer ${secret}` };
  assert.equal((await call("GET", "/admin/v1/keys", undefined, bearer)).status, 200);
  assert.equal((await call("GET", "/admin/v1/keys", undefined, { Cookie: cookie })).status, 401);
  for (const path of ["/ui/api/v1/keys", "/ui/api/v1/nope", "/ui/api/v1/openapi.json", "/ui/api/nope", "/ui/api"]) {
    const reply = await call("GET", path, undefined, bearer);
    assert.deepEqual([reply.status, reply.headers["kman-session"]], [401, "ended"], path);
  }
  assert.deepEqual(problem(await use("DELETE", "/ui/api/auth/status")), [404, "not_found", "no such UI API route: DELETE /ui/api/auth/status"]);
  assert.equal((await call("GET", "/uix")).status, 404);
});

test("a change that could lock the operator out asks for the password again", async (t) => {
  const { use, clock, admin } = await signedIn(t);
  await use("POST", "/ui/api/v1/upstreams", `{"preset":"openai"}`);
  const again = [403, "step_up_required", "step-up password confirmation is required for this action"];
  for (const [method, path] of [
    ["POST", "/admin-tokens"], ["POST", "/admin-tokens/ci/rotate"], ["POST", "/admin-tokens/ci/revoke"], ["PATCH", "/upstreams/openai"],
    ["POST", "/upstreams/openai/sync"], ["DELETE", "/upstreams/openai"], ["PATCH", "/credentials/main"], ["DELETE", "/credentials/main"],
  ] as const) assert.deepEqual(problem(await use(method, `/ui/api/v1${path}`, "{}")), again, path);
  const wrong = await use("POST", "/ui/api/auth/step-up", passwordBody("wrong-password-1"));
  assert.deepEqual([wrong.status, wrong.headers["kman-session"]], [401, undefined]);
  const { session } = (await use("POST", "/ui/api/auth/step-up", passwordBody(password))).json() as { session: { elevated_until: string; current: boolean } };
  assert.deepEqual([session.elevated_until, session.current], ["2026-11-24T09:35:00Z", true]);
  assert.equal((await use("DELETE", "/ui/api/v1/upstreams/openai")).status, 200);
  clock.now += 5 * minute;
  assert.deepEqual(problem(await use("POST", "/ui/api/v1/admin-tokens", `{"name":"ci"}`)), again);
  const other = await signIn(admin, password, false, { userAgent: "", clientIP: "" });
  assert.equal((await use("POST", "/ui/api/v1/admin-tokens", `{"name":"ci"}`, { Cookie: `kman_session_8081=${other.cookie}` })).status, 403);
  clock.now += 12 * hour;
  assert.equal((await use("GET", "/ui/api/v1/keys")).status, 401);
});

test("the sessions are listed, and ended one by one or all at once", async (t) => {
  const { call, use, cookie } = await signedIn(t);
  const other = cookieOf(await call("POST", "/ui/api/auth/login", passwordBody(password), { "User-Agent": "curl/8.5.0" }));
  type Sessions = { sessions: { id: string; client: string; current?: boolean }[] };
  const list = async (headers = {}) => ((await use("GET", "/ui/api/auth/sessions", undefined, headers)).json() as Sessions).sessions;
  const sessions = await list();
  assert.deepEqual(new Set(sessions.map(({ client, current }) => `${client} ${current}`)), new Set(["curl/8 undefined", "none true"]));
  const curl = sessions.find(({ client }) => client === "curl/8")!;
  const revoked = await use("DELETE", `/ui/api/auth/sessions/${curl.id}`);
  assert.deepEqual([revoked.status, (revoked.json() as { id: string }).id, revoked.headers["set-cookie"]], [200, curl.id, undefined]);
  assert.equal((await use("GET", "/ui/api/auth/sessions", undefined, { Cookie: other })).status, 401);
  assert.deepEqual(problem(await use("DELETE", `/ui/api/auth/sessions/${curl.id}`)), [404, "not_found", `dashboard session ${curl.id} does not exist`]);

  const cleared = ["kman_session_8081=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict"];
  const mine = await use("DELETE", `/ui/api/auth/sessions/${sessions.find(({ current }) => current)!.id}`);
  assert.deepEqual([mine.headers["set-cookie"], mine.headers["clear-site-data"]], [cleared, '"cache", "storage"']);
  assert.equal((await use("GET", "/ui/api/auth/sessions")).headers["kman-session"], "ended");
  const [again] = [cookieOf(await call("POST", "/ui/api/auth/login", passwordBody(password))), await call("POST", "/ui/api/auth/login", passwordBody(password))];
  const all = await call("POST", "/ui/api/auth/sessions/revoke-all", undefined, { Cookie: again });
  assert.deepEqual([all.status, all.json(), all.headers["set-cookie"], all.headers["clear-site-data"]], [200, { revoked: 2 }, cleared, '"cache", "storage"']);
  assert.equal((await call("GET", "/ui/api/auth/sessions", undefined, { Cookie: cookie })).status, 401);
});

test("the password is changed in a session that has just confirmed it", async (t) => {
  const { use, call } = await signedIn(t);
  const change = (current_password: string, new_password: string) => use("POST", "/ui/api/auth/password", JSON.stringify({ current_password, new_password }));
  assert.deepEqual(problem(await change(password, "a-new-password")).slice(0, 2), [403, "step_up_required"]);
  await use("POST", "/ui/api/auth/step-up", passwordBody(password));
  const wrong = await change("not-the-password", "a-new-password");
  assert.deepEqual([...problem(wrong), wrong.headers["kman-session"]], [401, "unauthorized", "current password is incorrect", undefined]);
  const changed = await change(password, "a-new-password");
  assert.deepEqual([changed.status, changed.json(), changed.headers["clear-site-data"]], [200, { ok: true }, undefined]);
  assert.equal((await call("POST", "/ui/api/auth/login", passwordBody("a-new-password"))).status, 200);
});

test("a demo's dashboard signs in without a password, and says that it is one", async (t) => {
  const real = await install(t);
  assert.deepEqual(problem(await real.call("POST", "/ui/api/auth/demo")), [404, "not_found", "demo mode is not enabled"]);
  const { call } = await install(t, origin, { demo: true });
  assert.deepEqual((await call("GET", "/ui/api/auth/status")).json(), { needs_setup: true, authenticated: false, demo: true });
  const cookie = cookieOf(await call("POST", "/ui/api/auth/demo"));
  const { authenticated, demo } = (await call("GET", "/ui/api/auth/status", undefined, { Cookie: cookie })).json() as { authenticated: boolean; demo: boolean };
  assert.deepEqual([authenticated, demo], [true, true]);
});

// Follows the dashboard's stream.
const follow = (port: number, cookie: string, query = "") => followStream({ port, path: `/ui/api/stream${query}`, headers: { Host: new URL(origin).host, Cookie: cookie } });

const [opened, changed, revoked, expired] = [": kman stream\n\n", "event: invalidate\ndata: {}\n\n", ...["revoked", "expired"].map((reason) => `event: session_ended\ndata: {"reason":"${reason}"}\n\n`)];

function timers(t: TestContext): (ms: number) => void {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  t.after(() => mock.timers.reset());
  return (ms) => mock.timers.tick(ms);
}

test("the stream says when something changed, and nothing for a page that only reads", async (t) => {
  const pass = timers(t);
  const { port, cookie, use, call } = await signedIn(t);
  const refused = await call("GET", "/ui/api/stream");
  assert.deepEqual([refused.status, refused.headers["kman-session"]], [401, "ended"]);
  assert.equal((await use("GET", "/ui/api/stream", undefined, { "Sec-Fetch-Site": "cross-site" })).status, 403);

  const stream = await follow(port, cookie);
  await stream.until(opened);
  assert.deepEqual([stream.status, stream.headers["content-type"], stream.headers["x-accel-buffering"], stream.headers["cache-control"]], [200, "text/event-stream", "no", "no-store"]);
  await use("GET", "/ui/api/v1/keys");
  pass(15_000);
  await stream.until(": keepalive\n\n");
  assert.equal(stream.text(), `${opened}: keepalive\n\n`);
  assert.equal((await use("POST", "/ui/api/v1/upstreams", `{"preset":"openai"}`)).status, 201);
  await stream.until(changed);
  assert.equal(stream.text(), `${opened}: keepalive\n\n${changed}`);
  stream.leave();
});

test("the stream ends with its session, whatever ends that", async (t) => {
  const { port, cookie, use, call, admin } = await signedIn(t);
  const login = async (with_ = password) => cookieOf(await call("POST", "/ui/api/auth/login", passwordBody(with_)));
  const one = await login();
  const [mine, signedOut, revokedOne, other] = [await follow(port, cookie), await follow(port, one), await follow(port, await login()), await follow(port, await login())];
  const isOver = async (stream: Followed) => {
    assert.equal(await stream.ended, "ended");
    assert.ok(stream.text().endsWith(revoked), stream.text());
  };
  await call("POST", "/ui/api/auth/logout", undefined, { Cookie: one });
  await isOver(signedOut);
  const { sessions } = (await use("GET", "/ui/api/auth/sessions")).json() as { sessions: { id: string; current?: boolean }[] };
  await use("DELETE", `/ui/api/auth/sessions/${sessions.find(({ current }) => !current)!.id}`);
  await isOver(await Promise.race([revokedOne, other].map((stream) => stream.ended.then(() => stream))));
  await use("POST", "/ui/api/auth/step-up", passwordBody(password));
  await use("POST", "/ui/api/auth/password", JSON.stringify({ current_password: password, new_password: "a-new-password" }));
  await Promise.all([isOver(revokedOne), isOver(other)]);
  assert.ok(!mine.text().includes("session_ended"));
  const { token } = await createSetupToken(admin, { actor: "system:reset", clientIP: "" }, "reset");
  await isOver(mine);
  await completeSetup(admin, token, password, { userAgent: "", clientIP: "" });
  const [a, b] = [await follow(port, await login()), await follow(port, await login())];
  await call("POST", "/ui/api/auth/sessions/revoke-all", undefined, { Cookie: await login() });
  await Promise.all([isOver(a), isOver(b)]);
});

test("the stream is no use of its session, and ends within 15 seconds of its expiry", async (t) => {
  const pass = timers(t);
  const { port, cookie, clock } = await signedIn(t);
  const stream = await follow(port, cookie);
  clock.now += 12 * hour - 1;
  pass(15_000);
  await stream.until(": keepalive");
  clock.now += 1;
  pass(15_000);
  assert.equal(await stream.ended, "ended");
  assert.ok(stream.text().endsWith(expired) && !stream.text().includes(revoked), stream.text());
});

test("a session has four streams and the dashboard 64, and none is left when kman stops", async (t) => {
  const { port, cookie, admin, call, dashboard } = await signedIn(t);
  const session = async () => `kman_session_8081=${(await signIn(admin, password, false, { userAgent: "", clientIP: "" })).cookie}`;
  const tooMany = async (cookie: string) => assert.deepEqual(problem(await call("GET", "/ui/api/stream", undefined, { Cookie: cookie })), [429, "rate_limited", "too many active streams"]);
  const four = (cookie: string) => Promise.all(Array.from({ length: 4 }, () => follow(port, cookie)));
  const streams = await four(cookie);
  await tooMany(cookie);
  for (let i = 0; i < 15; i++) streams.push(...(await four(await session())));
  assert.ok(streams.every(({ status }) => status === 200));
  const next = await session();
  await tooMany(next);
  streams[0].leave();
  await streams[0].ended;
  let freed: Followed;
  while ((freed = await follow(port, next)).status !== 200); // once kman has seen it leave
  dashboard.stopStreams();
  assert.deepEqual(new Set(await Promise.all([...streams.slice(1), freed].map(({ ended }) => ended))), new Set(["ended"]));
  assert.ok(!freed.text().includes("session_ended"));
  await tooMany(next);
});

test("a browser that stops reading holds one message, and is cut off after 15 seconds", async (t) => {
  const pass = timers(t);
  const { dashboard, cookie, store } = await signedIn(t);
  const held: string[] = [];
  const handler = dashboard.wrap(() => assert.fail());
  // As when the connection takes no more: what is written stays, and its callback waits.
  const server = http.createServer((req, res) => {
    const write = res.write.bind(res) as (chunk: string, done: () => void) => boolean;
    res.write = ((chunk: string, done: () => void) => (chunk === opened ? write(chunk, done) : held.push(chunk) < 0)) as typeof res.write;
    void handler(req, res);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const stalled = async () => {
    const stream = await follow((server.address() as AddressInfo).port, cookie);
    await stream.until(opened);
    await new Promise(setImmediate); // the first message's callback
    for (let i = 0; i < 100; i++) store.do((tx) => tx.run("change", "UPDATE operator_auth SET updated_at = updated_at + 1"));
    assert.deepEqual(held.splice(0), [changed]);
    return stream;
  };
  const stream = await stalled();
  pass(14_999);
  assert.equal(stream.text(), opened);
  pass(1);
  assert.equal(await stream.ended, "cut off");
  assert.deepEqual(held, []);
  const another = await stalled();
  dashboard.stopStreams();
  assert.equal(await another.ended, "cut off");
});

test("a page that asks for them gets the requests as they happen, along with what changed", async (t) => {
  const bus = new Bus(textLogger(() => {}, () => 0));
  const { port, cookie, use } = await signedIn(t, origin, { events: bus });
  const [plain, feed, refusals] = [await follow(port, cookie), await follow(port, cookie, "?feed=1"), await follow(port, cookie, "?kind=refused&key=")];
  for (const [query, status, message] of [["?feed=1&kind=blocked", 400, `kind "blocked" is not one of forwarded or refused`], ["?key_id=nope", 404, "key nope does not exist"]] as const) {
    assert.deepEqual(problem(await use("GET", `/ui/api/stream${query}`)), [status, status === 400 ? "invalid" : "not_found", message]);
  }
  bus.emit([anEvent({ time: start, clientIP: "192.0.2.1", operation: "GET /v1/models" }), anEvent({ time: start, kind: "blocked", status: 401, blockedCode: "invalid_key" })]);
  const forwarded = `event: request\ndata: {"time":"2026-11-24T09:30:00Z","kind":"forwarded","unidentified_key":true,"client_address_withheld":true,"operation":"GET /v1/models","status":200}\n\n`;
  const refused = `event: request\ndata: {"time":"2026-11-24T09:30:00Z","kind":"refused","unidentified_key":true,"status":401,"refusal_code":"invalid_key"}\n\n`;
  await Promise.all([feed.until(refused), refusals.until(refused)]);
  assert.equal((await use("POST", "/ui/api/v1/upstreams", `{"preset":"openai"}`)).status, 201);
  await Promise.all([plain, feed, refusals].map((stream) => stream.until(changed)));
  assert.deepEqual([plain, feed, refusals].map(({ text }) => text()), [`${opened}${changed}`, `${opened}${forwarded}${refused}${changed}`, `${opened}${refused}${changed}`]);
  for (const stream of [plain, feed, refusals]) stream.leave();
});

test("a page that reads slowly is told how many requests it missed, and still what changed", async (t) => {
  const bus = new Bus(textLogger(() => {}, () => 0));
  const { dashboard, cookie, use } = await signedIn(t, origin, { events: bus });
  let held: (() => void) | undefined;
  let released = false;
  const handler = dashboard.wrap(() => assert.fail());
  const server = http.createServer((req, res) => {
    const write = res.write.bind(res) as (chunk: string, done: () => void) => boolean;
    res.write = ((chunk: string, done: () => void) => {
      if (chunk === opened || released) return write(chunk, done);
      held = () => {
        released = true;
        write(chunk, done);
      };
      return false;
    }) as typeof res.write;
    void handler(req, res);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const stream = await follow((server.address() as AddressInfo).port, cookie, "?feed=1");
  await stream.until(opened);
  await new Promise(setImmediate); // the first message's callback
  const event = anEvent({ time: start, model: "m".repeat(4000) });
  // 1 enters the held write, 256 fill the subscription buffer, and 10 drop immediately.
  bus.emit([event]);
  bus.emit(Array.from({ length: 256 + 10 }, () => event));
  assert.equal(bus.dropped.get("event-stream"), 10);
  assert.equal((await use("POST", "/ui/api/v1/upstreams", `{"preset":"openai"}`)).status, 201);
  assert.ok(held);
  held();
  await Promise.all([stream.until(changed), stream.until("event: dropped\n")]);
  assert.match(stream.text(), /event: dropped\ndata: \{"missed":\d+\}\n\n/);
  stream.leave();
});

test("a body is one JSON object with the fields the route has", async (t) => {
  const { call } = await install(t);
  const cases: [string, RegExp][] = [
    ["", /^request body is required$/],
    [" \n", /^request body is required$/],
    [`{"pass":"x"}`, /^invalid request body: json: unknown field "pass"$/],
    [`{"password":1}`, /^invalid request body: password: it is not a string$/],
    [`{"password":"x"}{}`, /^request body holds more than one JSON value$/],
    [`{"password":"${"x".repeat(1 << 20)}"}`, /^request body is over 1048576 bytes$/],
  ];
  for (const [body, message] of cases) {
    const [status, code, said] = problem(await call("POST", "/ui/api/auth/login", body));
    assert.deepEqual([status, code], [400, "invalid"]);
    assert.match(String(said), message);
  }
});

test("what goes wrong inside kman is logged and not told, and no secret of a request is", async (t) => {
  const { use, call, store, logged, cookie } = await signedIn(t);
  store.do((tx) => tx.exec("DROP TABLE operator_auth"));
  assert.deepEqual(problem(await call("POST", "/ui/api/auth/login", passwordBody(password))), [500, "internal", "internal error"]);
  assert.match(logged.join(""), /level=ERROR msg="ui api request failed" route=\/ui\/api\/auth\/login err="store: read operator auth: /);
  store.do((tx) => tx.exec("DROP TABLE dashboard_sessions"));
  assert.equal((await use("GET", "/ui/api/v1/keys")).status, 500);
  for (const secret of [password, cookie.split("=")[1]]) assert.ok(!logged.join("").includes(secret));
});

test("HEAD on /ui/api/stream returns 200 immediately without consuming any stream slots", async (t) => {
  const { port, cookie, use, dashboard } = await signedIn(t);
  for (let i = 0; i < 10; i++) {
    const reply = await use("HEAD", "/ui/api/stream");
    assert.equal(reply.status, 200);
    assert.equal(reply.headers["content-type"], "text/event-stream");
  }
  const streams = await Promise.all(Array.from({ length: 4 }, () => follow(port, cookie)));
  assert.ok(streams.every(({ status }) => status === 200));
  dashboard.stopStreams();
  await Promise.all(streams.map(({ ended }) => ended));
});
