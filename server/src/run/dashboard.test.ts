// The dashboard of the built executable, from outside.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { selfSigned } from "../../testing/cert.ts";
import { Browser, password, request, type Reply } from "../../testing/dashboard.ts";
import { adoptOpenAI, install, serve, type Install } from "../../testing/install.ts";
import { exe, type Serving } from "../../testing/kman.ts";

const [go, lastRelease] = [process.env["KMAN_GO_BIN"], process.env["KMAN_LAST_RELEASE_BIN"]];
const spadist = path.join(import.meta.dirname, "..", "..", "..", "internal", "dashboard", "spadist");
const origin = "http://kman.localhost:9"; // set, so that it stays when the port changes

function configure({ config }: Install, more: string): void {
  fs.appendFileSync(path.join(config, "kman.yaml"), more);
}

function atOrigin(t: TestContext): Install {
  const home = install(t, "v0.4.0.db");
  configure(home, `dashboard:\n  url: ${origin}\n`);
  return home;
}

async function setUp(kman: Serving, address: string, at = origin): Promise<Browser> {
  const [, token] = await kman.logged(/msg="dashboard setup required" url=\S+\/ui\/setup\/(\S+)\n/);
  const browser = new Browser(address, at);
  assert.equal((await browser.ask("POST", `/ui/api/auth/setup/${token}`, { password })).status, 200);
  return browser;
}

test("the executable has the files of the React build, and serves them on both loopback addresses", async (t) => {
  const files = fs.readdirSync(spadist, { recursive: true, encoding: "utf8" }).map((name) => name.replaceAll("\\", "/")).filter((name) => /(^|\/)[^./][^/]*\.\w+$/.test(name));
  const home = install(t, "v0.4.0.db");
  const kman = serve(t, home);
  const address = await kman.address("admin");
  const port = address.split(":")[1];
  const host = { Host: `kman.localhost:${port}` };
  const hosts = kman.log.includes(`msg="admin listening" addr=[::1]:${port}`) ? ["127.0.0.1", "::1"] : ["127.0.0.1"];
  for (const place of hosts) {
    const page = await request(`${place}:${port}`, "/ui/", { headers: host });
    if (files.length === 0) assert.deepEqual([page.status, page.body.includes("Dashboard assets are not built")], [503, true]);
    else assert.deepEqual([page.status, page.body], [200, fs.readFileSync(path.join(spadist, "index.html"), "utf8")]);
    for (const name of files) {
      const { status, headers, body } = await request(`${place}:${port}`, `/ui/${name}`, { headers: host });
      assert.deepEqual([status, body === fs.readFileSync(path.join(spadist, name), "utf8"), headers["cache-control"]?.includes("immutable")], [200, true, name.startsWith("assets/")], name);
    }
    assert.equal((await request(`${place}:${port}`, "/ui/api/auth/status", { headers: host })).body, `{"needs_setup":true,"authenticated":false}\n`);
  }

  const told = path.join(home.data, ".kman-serve-addr");
  assert.equal(fs.readFileSync(told, "utf8"), `false\t127.0.0.1:${port}\thttp://kman.localhost:${port}\n`);
  if (process.platform === "win32") return; // which can only kill it
  assert.equal(fs.statSync(told).mode & 0o777, 0o600);
  assert.equal(await kman.stop(), 0);
  assert.ok(!fs.existsSync(told));
});

test("over TLS the dashboard is served on HTTP/2, with a cookie that is bound to its host", async (t) => {
  const home = install(t, "v0.4.0.db");
  const { cert_file, key_file } = selfSigned(home.dir);
  configure(home, `dashboard:\n  url: https://localhost:8443\ntls:\n  admin:\n    cert_file: ${cert_file}\n    key_file: ${key_file}\n`);
  const kman = serve(t, home);
  const address = await kman.address("admin");
  const [, token] = await kman.logged(/url=https:\/\/localhost:8443\/ui\/setup\/(\S+)\n/);
  const session = http2.connect(`https://${address}`, { ca: fs.readFileSync(cert_file), servername: "localhost" });
  t.after(() => session.destroy());
  const ask = async (method: string, path: string, headers: http.OutgoingHttpHeaders = {}, body?: string) => {
    const stream = session.request({ ":method": method, ":path": path, ":authority": "localhost:8443", ...headers }).end(body);
    const [head] = (await once(stream, "response")) as [http.IncomingHttpHeaders];
    let text = "";
    for await (const chunk of stream.setEncoding("utf8")) text += chunk;
    return { status: Number(head[":status"]), head, text };
  };
  const page = await ask("GET", "/ui/");
  assert.ok([200, 503].includes(page.status) && page.text.startsWith("<!doctype html>"), page.text);
  assert.match(String(page.head["content-security-policy"]), /^default-src 'none'/);
  const change = { "origin": "https://localhost:8443", "content-type": "application/json" };
  const done = await ask("POST", `/ui/api/auth/setup/${token}`, change, JSON.stringify({ password }));
  const cookie = done.head["set-cookie"]![0];
  assert.match(cookie, /^__Host-kman_session_8443=[\w-]+; Path=\/; HttpOnly; Secure; SameSite=Strict$/);
  assert.equal((await ask("GET", "/ui/api/auth/sessions", { cookie: cookie.split(";")[0] })).status, 200);
  assert.equal((await ask("GET", "/ui/api/v1/events/stream", { cookie: cookie.split(";")[0] })).status, 404);
  assert.equal((await ask("GET", "/ui/", { ":authority": "evil.example" })).status, 421);

  if (process.platform === "win32") {
    session.destroy(); // before kman is killed, which is all Windows can do
    return;
  }
  // An open stream ends at once when kman is asked to stop, which waits for what is not finished.
  const stream = session.request({ ":path": "/ui/api/stream", ":authority": "localhost:8443", cookie: cookie.split(";")[0] });
  await once(stream, "data");
  const ended = once(stream.resume(), "end");
  const asked = performance.now();
  assert.equal(await kman.stop(), 0);
  await ended;
  assert.ok(performance.now() - asked < 5000, kman.log);
});

for (const [name, file] of [["this Go kman", go], ["the last Go release", lastRelease]] as const) {
  test(`a password and a session of ${name} still work after the upgrade`, { skip: !file && "set KMAN_GO_BIN and KMAN_LAST_RELEASE_BIN" }, async (t) => {
    const home = atOrigin(t);
    const before = serve(t, home, [], file);
    const { cookie } = await setUp(before, await before.address("admin"));
    await before.stop();
    const after = serve(t, home);
    const browser = new Browser(await after.address("admin"), origin);
    await after.logged(/msg="dashboard ready" url=http:\/\/kman\.localhost:9\/ui\/\n/);
    assert.equal((await browser.ask("GET", "/ui/api/v1/keys")).status, 401);
    browser.cookie = cookie;
    const { sessions } = JSON.parse((await browser.ask("GET", "/ui/api/auth/sessions")).body) as { sessions: { current: boolean }[] };
    assert.deepEqual(sessions.map(({ current }) => current), [true]);
    assert.equal((await browser.ask("POST", "/ui/api/auth/step-up", { password })).status, 200);
    browser.cookie = "";
    assert.equal((await browser.ask("POST", "/ui/api/auth/login", { password: "not-the-password" })).status, 401);
    assert.equal((await browser.ask("POST", "/ui/api/auth/login", { password })).status, 200);
    assert.equal((await browser.ask("GET", "/ui/api/v1/keys")).status, 200);
  });
}

test("proxied requests go on while passwords are hashed, also those that need a name looked up", async (t) => {
  const upstream = http.createServer((_, res) => res.setHeader("Connection", "close").end("ok"));
  await once(upstream.listen(0, "localhost"), "listening");
  t.after(() => upstream.close().closeAllConnections());
  const home = atOrigin(t);
  const [secret] = adoptOpenAI(home, { host: "localhost", port: (upstream.address() as AddressInfo).port, tls: false }, "{}");
  const kman = serve(t, home);
  const [proxy, address] = [await kman.address("proxy"), await kman.address("admin")];
  await setUp(kman, address);
  // More at once than Node has threads for hashes and look-ups.
  const signIns = Array.from({ length: 12 }, () => new Browser(address, origin).ask("POST", "/ui/api/auth/login", { password }));
  let [hashing, forwarded] = [true, 0];
  const all = Promise.all(signIns).finally(() => (hashing = false));
  while (hashing) {
    assert.equal((await request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${secret}` } })).body, "ok");
    forwarded++;
  }
  assert.deepEqual((await all).map(({ status }) => status), signIns.map(() => 200));
  assert.ok(forwarded >= 2 * signIns.length, `${forwarded} requests while ${signIns.length} passwords were hashed`);
});

type Step = [method: string, path: string, body?: unknown, headers?: http.OutgoingHttpHeaders];

test("the Go kman answers a browser the same", { skip: !go && "set KMAN_GO_BIN to kman built from cmd/kman" }, async (t) => {
  const [login, wrong] = [{ password }, { password: "not-the-password" }];
  const [navigate, foreign] = [{ "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" }, { "Sec-Fetch-Site": "cross-site" }];
  const steps: Step[] = [
    ["GET", "/ui"], ["GET", "/ui/"], ["HEAD", "/ui/"], ["GET", "/ui/keys?x=1"], ["GET", "/ui/login"], ["GET", "/ui/login/x"], ["GET", "/ui/loginx"], ["GET", "/ui/setup"], ["GET", "/ui/setup/abc"], ["POST", "/ui/login"], ["DELETE", "/ui/"],
    ["GET", "/ui/icon.svg"], ["GET", "/ui/assets/gone.js"], ["GET", "/ui/assets"], ["GET", "/ui/assets/"], ["GET", "/ui/.keep"], ["GET", "/ui/a/.b"], ["GET", "/ui/a%5Cb"], ["GET", "/ui/assets/..%2findex.html"], ["GET", "/uix"],
    ["GET", "/ui/login", undefined, { Host: "evil.example" }], ["GET", "/ui/login", undefined, { Host: "127.0.0.1:9" }], ["GET", "/ui/", undefined, { Host: "[::1]:9" }], ["GET", "/ui/", undefined, { Host: "kman.localhost" }], ["POST", "/ui/", undefined, { Host: "localhost" }],
    ["GET", "/ui/login", undefined, foreign], ["GET", "/ui/login", undefined, { ...foreign, ...navigate }], ["GET", "/ui/login", undefined, { "Sec-Fetch-Site": "none", ...navigate }],
    ["GET", "/sw.js", undefined, { "Service-Worker": "script" }], ["GET", "/ui/", undefined, { "Service-Worker": "script", Host: "evil.example" }],
    ["GET", "/ui/api/auth/status"], ["GET", "/ui/api/auth/status", undefined, { Host: "evil.example" }], ["GET", "/ui/api/auth/status", undefined, foreign], ["GET", "/ui/api/auth/sessions", undefined, { Cookie: "" }], ["GET", "/ui/api/nope", undefined, { Cookie: "" }],
    ["GET", "/ui/api/nope"], ["PUT", "/ui/api/auth/login"], ["POST", "/ui/api/auth/setup/abc", login], ["POST", "/ui/api/auth/login", login, { Origin: "http://evil.example" }], ["POST", "/ui/api/auth/login", login, foreign], ["POST", "/ui/api/auth/login", "password=x", { "Content-Type": "text/plain" }],
    ["POST", "/ui/api/auth/login", "{"], ["POST", "/ui/api/auth/login", {}], ["POST", "/ui/api/auth/login", { ...login, more: 1 }],
    ["GET", "/ui/api/auth/sessions"], ["DELETE", "/ui/api/auth/sessions/ds_nope"], ["POST", "/ui/api/auth/password", { current_password: password, new_password: "another-good-password" }], ["POST", "/ui/api/v1/admin-tokens", { name: "early" }],
    // None of what stops a leak asks for the password again, as nothing may slow it down.
    ["POST", "/ui/api/v1/keys/YTdcQ8Sv/disable"], ["POST", "/ui/api/v1/keys/YTdcQ8Sv/enable"], ["POST", "/ui/api/v1/keys/YTdcQ8Sv/rotate", { grace_seconds: 60 }], ["GET", "/ui/api/v1/keys/YTdcQ8Sv/rotations"], ["POST", "/ui/api/v1/keys/YTdcQ8Sv/revoke"],
    ["POST", "/ui/api/v1/credentials/acme/compromise", { secret: "user:password-0123456789" }],
    ["POST", "/ui/api/auth/step-up", wrong], ["POST", "/ui/api/auth/step-up", login], ["POST", "/ui/api/auth/password", { current_password: password, new_password: "short" }], ["POST", "/ui/api/auth/password", { current_password: "nope-nope-nope", new_password: "another-good-password" }],
    ["POST", "/ui/api/auth/password", { current_password: password, new_password: "another-good-password" }], ["GET", "/ui/api/auth/sessions"], ["POST", "/ui/api/auth/sessions/revoke-all"], ["GET", "/ui/api/auth/sessions"],
    ["POST", "/ui/api/auth/login", login], ["POST", "/ui/api/auth/login", { password: "another-good-password", persistent: true }], ["GET", "/ui/api/auth/status"], ["GET", "/ui/api/v1/whoami"], ["POST", "/ui/api/auth/demo"], ["POST", "/ui/api/auth/logout"], ["POST", "/ui/api/auth/logout"], ["GET", "/ui/api/auth/status"],
    ["POST", "/ui/api/auth/login", { password: "another-good-password" }],
    ["POST", "/ui/api/v1/backup"], ["POST", "/ui/api/v1/prune", {}], ["POST", "/ui/api/system/restore"], ["POST", "/ui/api/system/rekey"],
    ["GET", "/ui/api/system/status"], ["POST", "/ui/api/system/geoip/update", { source: "ftp://bad" }],
  ];
  const [ours, theirs] = await Promise.all(
    [exe, go].map(async (file) => {
      const kman = serve(t, atOrigin(t), [], file);
      const browser = await setUp(kman, await kman.address("admin"));
      const replies: unknown[] = [];
      for (const [method, path, body, headers] of steps) replies.push([method, path, JSON.stringify([body, headers]), ...told(await browser.ask(method, path, body, headers))]);
      return replies;
    }),
  );
  assert.deepEqual(ours, theirs);
});

// All of an answer but what differs from one run to the next. A header that Go repeats, Node joins.
function told({ status, headers, body }: Reply): unknown[] {
  const rest = Object.entries(headers).filter(([name]) => !["date", "connection", "keep-alive"].includes(name)).sort(([a], [b]) => (a < b ? -1 : 1));
  const same = (text: string) =>
    text
      .replace(/(?<=kman_session_9=)[\w-]+/, "<token>")
      .replace(/(?<="id":")\w+/g, "<id>")
      .replace(/\bkmn_\w{40,}/g, "<secret>")
      .replace(/"\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)"/g, "<time>") // Go gives one, previous_valid_until, in the local zone
      .replace(/(?<=Expires=)[^;]+/, "<time>")
      .replace(/(?<=Max-Age=)259\d+/, "<30 days>")
      .replace(/127\.0\.0\.1:\d+/g, "<address>")
      .replace(/(?<="commit":")[^"]*(?=")/g, "<commit>")
      .replace(/(?<="built_at":")[^"]*(?=")/g, "<time>");
  const text = same(body).replace(/(?<="message":"invalid request body: ).*(?=")/, "<the JSON reader's words>");
  return [status, same(rest.filter(([name]) => name !== "content-length" || text === body).join("\n")), text];
}
