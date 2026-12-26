import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { bench, owner, type Bench } from "../../testing/admin.ts";
import { boolean, int64, object, string, time } from "../admin/schema.ts";
import type { Options } from "../admin/service.ts";
import { createAdminToken, revokeAdminToken } from "../admin/tokens.ts";
import { answer } from "../token/http.ts";
import { textLogger, type Logger } from "../token/log.ts";
import { adminAPI, adminAPIAt, type Handler } from "./handler.ts";
import { route } from "./route.ts";
import { routes } from "./routes.ts";

type Reply = { status: number; headers: http.IncomingHttpHeaders; text: string; json: () => unknown };

async function served(t: TestContext, handler: Handler): Promise<(method: string, path: string, body?: string, headers?: http.OutgoingHttpHeaders) => Promise<Reply>> {
  const server = http.createServer((req, res) => void handler(req, res)).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  return async (method, path, body, headers = {}) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, agent: false });
    req.end(body);
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    let text = "";
    for await (const chunk of res.setEncoding("utf8")) text += chunk;
    return { status: res.statusCode!, headers: res.headers, text, json: () => JSON.parse(text) as unknown };
  };
}

type Served = Bench & { call: Awaited<ReturnType<typeof served>>; secret: string; bearer: http.OutgoingHttpHeaders; logged: string[]; log: Logger };

async function api(t: TestContext, options?: Partial<Options>): Promise<Served> {
  const b = await bench(t, options);
  const { secret } = await createAdminToken(b.admin, owner, { name: "owner" });
  const logged: string[] = [];
  const log = textLogger((line) => logged.push(line), () => 0);
  return { ...b, secret, bearer: { Authorization: `Bearer ${secret}` }, logged, log, call: await served(t, adminAPI(b.admin, log)) };
}

const error = (code: string, message: string) => ({ error: { code, message } });

test("an upstream, a credential and a key are made over HTTP, and each secret is answered once", async (t) => {
  const { call, bearer, audit } = await api(t);
  const added = await call("POST", "/admin/v1/upstreams", `{"preset":"openai"}`, bearer);
  assert.deepEqual([added.status, added.headers["content-type"], added.headers["cache-control"]], [201, "application/json", "no-store"]);
  assert.ok(added.text.endsWith("}\n"));
  const credential = await call("POST", "/admin/v1/credentials", `{"name":"main","upstream":"openai","secret":"sk-real-secret-12345"}`, bearer);
  assert.equal(credential.status, 201);
  assert.ok(!credential.text.includes("sk-real"));
  const created = await call("POST", "/admin/v1/keys", `{"upstream":"openai","name":"app"}`, bearer);
  const { key, secret } = created.json() as { key: { id: string }; secret: string };
  assert.match(secret, new RegExp(`^kmn_${key.id}_`));
  for (const path of ["/upstreams", "/upstreams/openai", "/keys", `/keys/${key.id}`, "/audit"]) {
    const read = await call("GET", `/admin/v1${path}`, undefined, bearer);
    assert.equal(read.status, 200, path);
    assert.ok(!read.text.includes(secret) && !read.text.includes("sk-real"), path);
  }
  assert.deepEqual([audit().at(-1)!.actor, audit().at(-1)!.clientIP], ["owner", "127.0.0.1"]);
});

test("only a live admin token as a bearer token is let in, on every route", async (t) => {
  const { admin, call, secret, bearer } = await api(t);
  const cookie = `kman_session_8081=${secret}; __Host-kman_session_443=${secret}`;
  for (const { method, path } of routes) {
    const target = `/admin/v1${path.replace(/\{\w+\}/, "owner")}`;
    const reply = await call(method, target, undefined, { Cookie: cookie });
    assert.deepEqual([reply.status, reply.json()], [401, error("unauthorized", "send an admin token as Authorization: Bearer kma_...")], target);
    assert.equal(reply.headers["www-authenticate"], 'Bearer realm="kman admin"');
  }
  const unknown = [401, error("unauthorized", "the admin token is unknown or revoked")];
  const whoami = async (headers: http.OutgoingHttpHeaders) => {
    const reply = await call("GET", "/admin/v1/whoami", undefined, headers);
    return [reply.status, reply.json()];
  };
  assert.deepEqual(await whoami({ Authorization: "Bearer nope" }), unknown);
  assert.deepEqual(await whoami(bearer), [200, { actor: "owner" }]);
  await createAdminToken(admin, owner, { name: "spare" });
  await revokeAdminToken(admin, owner, { name: "owner" });
  assert.deepEqual(await whoami(bearer), unknown);
});

test("each refusal of a command has its status", async (t) => {
  const { call, bearer } = await api(t);
  const cases: [method: string, path: string, body: string, status: number, code: string, message: string][] = [
    ["POST", "/admin-tokens", `{"name":"A"}`, 400, "invalid", `admin token name "A": use 1 to 63 of a-z, 0-9, '.', '_' and '-', starting with a letter or digit`],
    ["GET", "/keys/00000000", "", 404, "not_found", "key 00000000 does not exist"],
    ["POST", "/admin-tokens/owner/revoke", "", 409, "conflict", "owner is the last live admin token: create another before revoking it"],
  ];
  for (const [method, path, body, status, code, message] of cases) {
    const reply = await call(method, `/admin/v1${path}`, body, bearer);
    assert.deepEqual([reply.status, reply.json()], [status, error(code, message)]);
  }
});

test("a body must be one JSON object of the fields the route has", async (t) => {
  const { call, bearer } = await api(t);
  const cases: [string, RegExp][] = [
    [`{"nam":"x"}`, /^the request body: json: unknown field "nam"$/],
    [`{"name":1}`, /^the request body: name: it is not a string$/],
    [`{"name":`, /^the request body: the JSON ends too soon$/],
    [`[]`, /^the request body: it is not an object$/],
    [`{"name":"x"} {}`, /^the request body holds more than one JSON value$/],
    [`{"name":"${"x".repeat(1 << 20)}"}`, /^the request body is over 1048576 bytes$/],
    ["", /^admin token name ""/],
    [" \n", /^admin token name ""/],
  ];
  for (const [body, message] of cases) {
    const reply = await call("POST", "/admin/v1/admin-tokens", body, bearer);
    assert.equal(reply.status, 400);
    assert.match((reply.json() as { error: { message: string } }).error.message, message);
  }
});

test("a path parameter is decoded, and a query parameter is read by its type", async (t) => {
  const { admin, bearer, log } = await api(t);
  const seen: unknown[] = [];
  const Nothing = object("Nothing", {});
  const probe = route({
    method: "GET",
    path: "/things/{ref}/parts",
    id: "probe",
    summary: "",
    params: object("Ref", { ref: string }),
    query: object("Query", { text: string, n: int64, on: boolean, since: time.optional }),
    response: Nothing,
    run: (_admin, _caller, { params, query }) => {
      seen.push({ ...params, ...query });
      return {};
    },
  });
  const call = await served(t, adminAPIAt("/admin/v1", admin, log, () => owner, [probe]));
  const get = async (path: string) => {
    const reply = await call("GET", `/admin/v1/things/${path}`, undefined, bearer);
    return reply.status === 200 ? seen.pop() : (reply.json() as { error: { message: string } }).error.message;
  };
  assert.deepEqual(await get("a%2Fb/parts"), { ref: "a/b", text: "", n: 0, on: false });
  assert.deepEqual(await get("a/parts?text=x+y&text=z&n=-5&on=T&since=2026-11-24T09:30:00Z&else=1"), { ref: "a", text: "x y", n: -5, on: true, since: Date.UTC(2026, 10, 24, 9, 30) });
  assert.equal(await get("a/parts?n=x"), 'query parameter n: "x" is not an integer');
  assert.equal(await get("a/parts?on=yes"), 'query parameter on: "yes" is not true or false');
  assert.equal(await get("a/parts?since=now"), 'query parameter since: "now" is not a time in RFC 3339 form, such as 2026-11-24T09:30:00Z');
  for (const path of ["a", "/parts", "%zz/parts", "a/parts/"]) assert.match(String(await get(path)), /^no such admin API route: GET \/admin\/v1\/things\//, path);
});

test("a route that is not there is told without a token, by its method and path", async (t) => {
  const { call } = await api(t);
  for (const [method, path] of [["GET", "/admin/v1/nope"], ["PUT", "/admin/v1/keys"], ["GET", "/admin/v1/"], ["GET", "/admin/v1/keys/a/b/c"]]) {
    const reply = await call(method, path);
    assert.deepEqual([reply.status, reply.json()], [404, error("not_found", `no such admin API route: ${method} ${path}`)]);
  }
});

test("the document needs no token, and a HEAD is a GET without its body", async (t) => {
  const { call, bearer } = await api(t);
  const document = await call("GET", "/admin/v1/openapi.json");
  assert.deepEqual([document.status, document.headers["cache-control"], (document.json() as { openapi: string }).openapi], [200, "no-store", "3.1.0"]);
  const head = await call("HEAD", "/admin/v1/whoami", undefined, bearer);
  assert.deepEqual([head.status, head.headers["content-length"], head.text], [200, String(`{"actor":"owner"}\n`.length), ""]);
});

test("what goes wrong inside kman is logged and not told, and never with a secret", async (t) => {
  const { call, bearer, logged, store } = await api(t);
  const refused = await call("POST", "/admin/v1/credentials", `{"name":"m","upstream":"nope","secret":"sk-real-secret-12345"}`, bearer);
  assert.equal(refused.status, 404);
  assert.ok(!refused.text.includes("sk-real"));
  assert.deepEqual(logged, []);
  store.do((tx) => tx.exec(`INSERT INTO settings VALUES ('retention', '7', 1, 1)`));
  const failed = await call("GET", "/admin/v1/settings", undefined, bearer);
  assert.deepEqual([failed.status, failed.json()], [500, error("internal", "internal error: see the kman serve log")]);
  assert.match(logged.join(""), /level=ERROR msg="admin API" err="admin: setting retention holds 7: it is not a string"/);
});

test("the routes can be served under another prefix, to callers of another kind", async (t) => {
  const { admin, audit, log } = await api(t);
  const asked: unknown[] = [];
  const call = await served(
    t,
    adminAPIAt("/ui/api/v1", admin, log, (req, res, { id, method, path }) => {
      asked.push({ id, method, path });
      if (req.headers["x-in"]) return { actor: "operator", clientIP: "198.51.100.10" };
      answer(req, res, 403, "no", {});
      return undefined;
    }),
  );
  const create = (headers: http.OutgoingHttpHeaders) => call("POST", "/ui/api/v1/admin-tokens", `{"name":"from-ui"}`, headers);
  assert.deepEqual([(await create({})).text, audit().length], ["no", 1]);
  assert.equal((await create({ "X-In": "yes" })).status, 201);
  assert.deepEqual([audit().at(-1)!.actor, audit().at(-1)!.clientIP], ["operator", "198.51.100.10"]);
  await call("POST", "/ui/api/v1/admin-tokens/from-ui/rotate", undefined, { "X-In": "yes" });
  assert.deepEqual(asked.at(-1), { id: "rotateAdminToken", method: "POST", path: "/admin-tokens/{name}/rotate" });
  assert.equal((await call("GET", "/admin/v1/whoami")).status, 404);
});

test("a client that leaves in the middle of its body changes nothing and is not an error", async (t) => {
  const { admin, log, logged, bearer, audit } = await api(t);
  const done = Promise.withResolvers<void>();
  const handler = adminAPI(admin, log);
  const server = http.createServer((req, res) => void handler(req, res).then(done.resolve, done.reject)).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const req = http.request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, method: "POST", path: "/admin/v1/admin-tokens", headers: { ...bearer, "Content-Length": 100 } });
  req.on("error", () => {});
  req.write(`{"name":`);
  server.once("request", () => req.destroy());
  await done.promise;
  assert.deepEqual([logged, audit().length], [[], 1]);
});
