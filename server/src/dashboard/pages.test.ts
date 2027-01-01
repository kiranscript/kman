import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { bench } from "../../testing/admin.ts";
import { answer } from "../token/http.ts";
import { noLog } from "../token/log.ts";
import { parseOrigin } from "./origin.ts";
import { Dashboard } from "./uiapi.ts";

const origin = "http://kman.localhost:8081";
const built: Record<string, string> = {
  "index.html": `<!doctype html><div id="root"></div>`,
  "icon.svg": "<svg></svg>",
  "assets/app-a1.js": "console.log('kman')",
  "assets/app-a1.css": "body{margin:0}",
  "assets/font.woff2": "w",
  "assets/odd.xyz": "?",
};

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };
type Get = (path: string, headers?: http.OutgoingHttpHeaders, method?: string) => Promise<Reply>;

async function serve(t: TestContext, files = built, at = origin): Promise<Get> {
  const { admin } = await bench(t);
  const file = (name: string) => (name in files ? Buffer.from(files[name]) : undefined);
  const dashboard = new Dashboard({ origin: parseOrigin(at, false), admin, log: noLog, clientIP: () => "", file });
  const handler = dashboard.wrap((req, res) => answer(req, res, 418, "other", {}));
  const server = http.createServer((req, res) => void handler(req, res)).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return async (path, headers = {}, method = "GET") => {
    const req = http.request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, method, path, headers: { Host: new URL(at).host, ...headers }, setHost: false, agent: false }).end();
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    let body = "";
    for await (const chunk of res.setEncoding("utf8")) body += chunk;
    return { status: res.statusCode!, headers: res.headers, body };
  };
}

const clears = '"cache", "storage"';

test("every page is index.html, which nothing keeps, under the strict policy", async (t) => {
  const get = await serve(t);
  for (const path of ["/ui", "/ui/", "/ui/index.html", "/ui/keys/key_123", "/ui/incidents/42?x=1", "/ui/login", "/ui/setup/tok_abc"]) {
    const { status, headers, body } = await get(path);
    assert.deepEqual([status, headers["content-type"], headers["cache-control"], body], [200, "text/html; charset=utf-8", "no-store", built["index.html"]], path);
    assert.equal(headers["clear-site-data"], /login|setup/.test(path) ? clears : undefined, path);
    assert.equal(
      headers["content-security-policy"],
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; worker-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    assert.deepEqual(
      ["x-frame-options", "x-content-type-options", "referrer-policy", "cross-origin-opener-policy", "cross-origin-resource-policy", "cross-origin-embedder-policy", "permissions-policy"].map((name) => headers[name]),
      ["DENY", "nosniff", "same-origin", "same-origin", "same-origin", "require-corp", "camera=(), geolocation=(), microphone=(), payment=(), usb=()"],
    );
  }
  const head = await get("/ui/", {}, "HEAD");
  assert.deepEqual([head.status, head.headers["content-length"], head.body], [200, String(built["index.html"].length), ""]);
});

test("an asset is kept for good, and one that is not there is no page", async (t) => {
  const get = await serve(t);
  const kept = "public, max-age=31536000, immutable";
  for (const [path, type, cache] of [
    ["/ui/assets/app-a1.js", "text/javascript; charset=utf-8", kept],
    ["/ui/assets/app-a1.css", "text/css; charset=utf-8", kept],
    ["/ui/assets/font.woff2", "font/woff2", kept],
    ["/ui/assets/odd.xyz", "application/octet-stream", kept],
    ["/ui/icon.svg", "image/svg+xml", "no-store"],
  ]) {
    const { status, headers, body } = await get(path);
    assert.deepEqual([status, headers["content-type"], headers["cache-control"], headers["clear-site-data"], body], [200, type, cache, undefined, built[path.slice("/ui/".length)]]);
  }
  for (const path of ["/ui/assets/gone.js", "/ui/assets", "/ui/assets/", "/ui/assets/.keep", "/ui/.keep", "/ui/x/.hidden", "/ui/assets/..%2findex.html", "/ui/..%5cx", "/ui/a/../../b"]) {
    const { status, headers, body } = await get(path);
    assert.deepEqual([status, headers["cache-control"], body], [404, "no-store", "404 page not found\n"], path);
  }
  assert.equal((await get("/uix")).status, 418);
});

test("a page is served at the dashboard's own origin, to a browser that goes there itself", async (t) => {
  const get = await serve(t);
  for (const host of ["evil.example:8081", "evil.example", "kman.localhost.evil.example:8081", ""]) assert.equal((await get("/ui/login", { Host: host })).status, 421, host);
  // Another name of this machine is told where to go, with nothing of the dashboard's.
  for (const host of ["127.0.0.1:8081", "localhost:8081", "[::1]:8081", "[::1]", "kman.localhost", "kman.localhost:9"]) {
    const { status, body, headers } = await get("/ui/login", { Host: host });
    assert.deepEqual([status, headers["clear-site-data"], body.includes(`<a href="${origin}/ui/">${origin}/ui/</a>`)], [200, undefined, true], host);
    assert.equal((await get("/ui/login", { Host: host }, "POST")).status, 405);
  }
  const post = await get("/ui/login", {}, "POST");
  assert.deepEqual([post.status, post.headers["allow"], post.body], [405, "GET, HEAD", "Method Not Allowed\n"]);

  const navigate = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
  const cases: [headers: http.OutgoingHttpHeaders, status: number, clears: string | undefined][] = [
    [{ "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image" }, 403, undefined],
    [{ "Sec-Fetch-Site": "same-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" }, 403, undefined],
    [{ "Sec-Fetch-Site": "cross-site", ...navigate }, 200, undefined], // a link from another site, which may not sign anyone out
    [{ "Sec-Fetch-Site": "same-origin", ...navigate }, 200, clears],
    [{ "Sec-Fetch-Site": "none", ...navigate }, 200, clears],
  ];
  for (const [headers, status, want] of cases) {
    const reply = await get("/ui/login", headers);
    assert.deepEqual([reply.status, reply.headers["clear-site-data"]], [status, want], JSON.stringify(headers));
  }
});

test("a service worker that something left at this address removes itself, whatever it asks for", async (t) => {
  const get = await serve(t);
  for (const path of ["/sw.js", "/ui/", "/admin/v1/whoami", "/metrics"]) {
    const { status, headers, body } = await get(path, { "Service-Worker": "Script", Host: "127.0.0.1:1" });
    assert.deepEqual([status, headers["content-type"], headers["service-worker-allowed"], headers["cache-control"]], [200, "text/javascript; charset=utf-8", "/", "no-store"], path);
    assert.match(body, /self\.registration\.unregister\(\)/);
  }
});

test("a kman built without the dashboard says so", async (t) => {
  const { status, headers, body } = await (await serve(t, {}))("/ui/");
  assert.deepEqual([status, headers["cache-control"], body.includes("Dashboard assets are not built")], [503, "no-store", true]);
});
