import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { bench, type Bench } from "../../testing/admin.ts";
import { createSetupToken, signIn } from "../admin/browser-auth.ts";
import { adminAPI, adminAPIAt } from "../adminapi/handler.ts";
import { answer } from "../token/http.ts";
import { textLogger } from "../token/log.ts";
import { parseOrigin } from "./origin.ts";
import { Dashboard } from "./uiapi.ts";

const origin = "http://kman.localhost:8081";
const password = "correct-horse-battery";
const [minute, hour] = [60_000, 3_600_000];

type Reply = { status: number; headers: http.IncomingHttpHeaders; json: () => unknown };
type Call = (method: string, path: string, body?: string, headers?: http.OutgoingHttpHeaders) => Promise<Reply>;
type Install = Bench & { call: Call; logged: string[] };

async function install(t: TestContext, at = origin): Promise<Install> {
  const b = await bench(t, { passwordCost: { passes: 1, memory: 8 } });
  const logged: string[] = [];
  const log = textLogger((line) => logged.push(line), () => 0);
  const dashboard = new Dashboard({ origin: parseOrigin(at, false), admin: b.admin, log, clientIP: (req) => String(req.headers["x-test-ip"] ?? "192.0.2.7") });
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
  return { ...b, call, logged };
}

const passwordBody = (password: string, more = {}) => JSON.stringify({ password, ...more });
const setupPath = async ({ admin }: Bench) => `/ui/api/auth/setup/${(await createSetupToken(admin, { actor: "system:setup", clientIP: "" }, "setup")).token}`;
const cookieOf = ({ headers }: Reply) => headers["set-cookie"]![0].split(";")[0];
const problem = (reply: Reply) => {
  const { code, message } = (reply.json() as { error: { code: string; message: string } }).error;
  return [reply.status, code, message];
};

async function signedIn(t: TestContext, at = origin): Promise<Install & { cookie: string; use: Call }> {
  const i = await install(t, at);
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
  assert.equal((await call("GET", "/ui/apis")).status, 404);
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
