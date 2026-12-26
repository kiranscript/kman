// The built executable forwarding requests, with a database that a Go kman made.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { selfSigned } from "../../testing/cert.ts";
import { tempDir, write } from "../../testing/files.ts";
import { databaseOf } from "../../testing/golden.ts";
import { adoptOpenAI, install, serve, type Install } from "../../testing/install.ts";
import type { Answering } from "../../testing/gateway.ts";
import { exe } from "../../testing/kman.ts";
import { isDeepStrictEqual } from "node:util";
import { mint, newKeyId } from "../token/token.ts";

type Seen = { method: string; url: string; headers: string[]; body: string };

// An upstream that remembers what it gets.
async function upstream(t: TestContext, answer: Answering, tls?: https.ServerOptions) {
  const got: Seen[] = [];
  const handler: http.RequestListener = (req, res) => {
    let body = "";
    req.setEncoding("latin1").on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      const headers = Array.from({ length: req.rawHeaders.length / 2 }, (_, i) => `${req.rawHeaders[2 * i].toLowerCase()}: ${req.rawHeaders[2 * i + 1]}`);
      got.push({ method: req.method!, url: req.url!, headers: headers.filter((line) => !line.startsWith("connection:")).sort(), body });
      void answer(req, res);
    });
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close().closeAllConnections());
  return { got, port: (server.address() as net.AddressInfo).port };
}

const post = async (address: string, secret: string, body: string, path = "/v1/chat/completions") =>
  fetch(`http://${address}${path}`, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body });

// Variables that turn a program's requests over to a proxy, and its trust to someone else.
async function hostile(t: TestContext) {
  let asked = 0;
  const proxy = net.createServer((socket) => void (asked++, socket.destroy())).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => proxy.close());
  const url = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
  return { asked: () => asked, env: { HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: "", NODE_USE_ENV_PROXY: "1", NODE_TLS_REJECT_UNAUTHORIZED: "0" } };
}

for (const [mode, args] of [["the usual mode", []], ["safe mode", ["--node-options=--jitless"]]] as const) {
  test(`in ${mode} an existing key's request is forwarded, and its answer streams back`, async (t) => {
    const more = Promise.withResolvers<void>();
    const { got, port } = await upstream(t, async (_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" }).write("data: 1\n\n");
      await more.promise;
      res.end("data: [DONE]\n\n");
    });
    const home = install(t, "v0.4.0.db");
    const [secret, capped] = adoptOpenAI(home, { host: "127.0.0.1", port, tls: false }, "{}", '{"daily_cap_micro":1000}');
    const proxy = await hostile(t);
    Object.assign(home.env, proxy.env);
    const kman = serve(t, home, args);
    const address = await kman.address("proxy");
    const answer = await post(address, secret, '{"model":"gpt-4o","stream":true}');
    assert.deepEqual([answer.status, answer.headers.get("content-type")], [200, "text/event-stream"]);
    const reader = answer.body!.pipeThrough(new TextDecoderStream()).getReader();
    assert.equal((await reader.read()).value, "data: 1\n\n"); // while the upstream still answers
    more.resolve();
    assert.equal((await reader.read()).value, "data: [DONE]\n\n");
    assert.equal(got.length, 1);
    assert.equal(got[0].body, '{"model":"gpt-4o","stream":true,"stream_options":{"include_usage":true}}');
    const authorization = got[0].headers.find((line) => line.startsWith("authorization:"))!;
    assert.match(authorization, /^authorization: Bearer .*fixture/);
    const refused = await post(address, capped, '{"model":"gpt-4o"}');
    assert.deepEqual([refused.status, refused.headers.get("x-kman-error"), got.length], [403, "spend_cap_reached", 1]);
    assert.equal(proxy.asked(), 0);
    assert.equal(await kman.stop(), 0);
    for (const leak of [secret.slice(-20), capped.slice(-20), authorization.slice(-10), "gpt-4o"]) assert.ok(!kman.log.includes(leak), kman.log);
  });
}

test("an upstream's certificate must be one that the system trusts", { skip: process.platform !== "linux" && "the system's list is a variable's to say only on Linux" }, async (t) => {
  const { cert_file, key_file } = selfSigned(tempDir(t));
  const { got, port } = await upstream(t, (_req, res) => void res.end("ok"), { cert: fs.readFileSync(cert_file), key: fs.readFileSync(key_file) });
  const status = async (env: Record<string, string>) => {
    const home = install(t, "v0.4.0.db");
    const [secret] = adoptOpenAI(home, { host: "localhost", port, tls: true }, "{}");
    Object.assign(home.env, env);
    const kman = serve(t, home);
    return [(await post(await kman.address("proxy"), secret, "{}")).status, /msg="the upstream is unavailable".* err="?(.*?)"?\n/.exec(kman.log)?.[1]];
  };
  const [trusted, unknown, forced] = await Promise.all([status({ SSL_CERT_FILE: cert_file }), status({}), status({ NODE_EXTRA_CA_CERTS: cert_file, NODE_TLS_REJECT_UNAUTHORIZED: "0" })]);
  assert.deepEqual(trusted, [200, undefined]);
  assert.deepEqual([unknown[0], forced[0], got.length], [502, 502, 1]);
  assert.match(String(unknown[1]), /certificate/);
});

const go = process.env["KMAN_GO_BIN"];

test("the Go kman gives the same answers and sends the same requests", { skip: !go && "set KMAN_GO_BIN to kman built from cmd/kman" }, async (t) => {
  const { got, port } = await upstream(t, (req, res) => {
    const path = req.url!.split("?", 1)[0];
    const { length } = req.headersDistinct["x-length"] ?? [];
    if (path === "/v1/completions") return void res.socket!.destroy();
    if (path === "/v1/embeddings") return void res.writeHead(302, { Location: "https://elsewhere.example/" }).end("moved");
    if (path === "/v1/moderations") return void res.writeHead(307, { Location: `http://127.0.0.1:${port}/v1/models?x=1` }).end();
    if (path === "/v1/responses") return void res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "7", "X-Request-Id": "r1" }).end('{"error":{"code":"theirs"}}');
    if (path === "/v1/models") return void res.writeHead(200, ["Set-Cookie", "a=1", "Set-Cookie", "b=2", "Connection", "X-Hop", "X-Hop", "1", "Proxy-Authenticate", "Basic", "X-Latin", "caf\xe9"]).end("models");
    res.writeHead(200, { "Content-Type": "text/event-stream", ...(length && { "X-Saw": "1" }) });
    res.write('data: {"choices":[]}\n\n');
    res.write('data: {"model":"gpt-4o-2024-08-06","choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":340,"prompt_tokens_details":{"cached_tokens":1000}}}\n\n');
    res.end("data: [DONE]\n\n");
  });
  const policies = ["{}", '{"allowed_paths":["GET /v1/models"]}', '{"allowed_models":["gpt-4o"]}', '{"allowed_cidrs":["192.0.2.0/24"]}', '{"rpm_limit":1}',
    '{"allowed_countries":["US","JP"]}', '{"allowed_countries":["FR","US"],"allowed_cidrs":["192.0.2.0/25","203.0.113.0/24"]}', '{"allowed_paths":["GET /v1/models/*","* /v1/files/**"],"rpm_limit":3}', '{"allowed_models":["gpt-4o","o1-*"]}', '{"daily_cap_micro":200000}'];
  const home = install(t, "v0.4.0.db");
  const secrets = adoptOpenAI(home, { host: "127.0.0.1", port, tls: false }, ...policies);
  const [open, paths, models, networks, rated, countries, places, wild, prefixes, capped] = secrets.map((secret) => `Authorization: Bearer ${secret}\r\n`);
  const db = new DatabaseSync(`${home.data}/kman.db`);
  db.exec(`INSERT INTO settings (key, value_json, updated_at, generation) VALUES ('trusted_proxies', '["127.0.0.1"]', 1767225600000, 1)`); // in place of kman.yaml's
  db.close();
  const twin: Install = install(t, "v0.4.0.db");
  fs.writeFileSync(`${twin.data}/kman.db`, fs.readFileSync(`${home.data}/kman.db`));
  for (const each of [home, twin]) fs.appendFileSync(`${each.config}/kman.yaml`, "trusted_proxies: [203.0.113.0/24]\n");
  for (const each of [home, twin]) {
    const [country, asn] = ["country.mmdb", "asn.mmdb"].map((name) => write(each.dir, name, databaseOf("IPv6 with records of 28 bits")));
    fs.appendFileSync(`${each.config}/kman.yaml`, `geoip:\n  country_db: ${country}\n  asn_db: ${asn}\n`);
  }

  const sized = (body: string) => `Content-Length: ${Buffer.byteLength(body, "latin1")}\r\n\r\n${body}`;
  const chat = '{"model":"gpt-4o","stream":true}';
  const requests: [what: string, line: string, rest: string][] = [
    ["a stream", "POST /v1/chat/completions?beta=1&x=%20a", `${open}Content-Type: application/json\r\nUser-Agent: app/1\r\nAccept-Encoding: gzip\r\nX-Multi: a\r\nX-Multi: b\r\n${sized(chat)}`],
    ["a chunked body", "POST /v1/chat/completions", `${open}Transfer-Encoding: chunked\r\n\r\n4\r\n{"a"\r\n3\r\n:1}\r\n0\r\n\r\n`],
    ["headers that stop at kman", "POST /v1/chat/completions", `${open}X-Api-Key: other\r\nForwarded: for=1.1.1.1\r\nVia: 1.1 x\r\nX-Forwarded-Proto: https\r\nX-Real-Ip: 1.1.1.1\r\nTE: trailers\r\nKeep-Alive: 5\r\nX-Latin: caf\xe9\r\n${sized("{}")}`],
    ["an answer's headers", "GET /v1/models?limit=2", `${open}\r\n`],
    ["an escaped path", "GET /v1/%6dodels", `${open}\r\n`],
    ["an absolute target", "GET http://elsewhere.example/v1/models", `${open}\r\n`],
    ["HEAD", "HEAD /v1/models", `${open}\r\n`],
    ["the upstream's own error", "POST /v1/responses", `${open}${sized("{}")}`],
    ["an upstream that hangs up", "POST /v1/completions", `${open}${sized("{}")}`],
    ["a redirect elsewhere", "POST /v1/embeddings", `${open}${sized("{}")}`],
    ["a redirect within the upstream", "POST /v1/moderations", `${open}${sized("{}")}`],
    ["a path the upstream leaves out", "POST /v1/batches", `${open}${sized("{}")}`],
    ["a path with dots", "GET /v1/models/../files", `${open}\r\n`],
    ["TRACE", "TRACE /v1/models", `${open}\r\n`],
    ["a path the key leaves out", "POST /v1/chat/completions", `${paths}${sized("{}")}`],
    ["a model the key leaves out", "POST /v1/chat/completions", `${models}${sized('{"model":"o1"}')}`],
    ["no model for a key that has a list", "POST /v1/chat/completions", `${models}${sized("{}")}`],
    ["another network", "GET /v1/models", `${networks}X-Forwarded-For: 192.0.2.1, 198.51.100.1\r\n\r\n`],
    ["the key's network", "GET /v1/models", `${networks}X-Forwarded-For: 198.51.100.1, 192.0.2.1\r\n\r\n`],
    ["a model with no price on a key that needs one", "POST /v1/chat/completions", `${capped}${sized('{"model":"gpt-9"}')}`],
    ["a model on a key with a cap", "POST /v1/chat/completions", `${capped}${sized(chat)}`],
    ["a service tier", "POST /v1/chat/completions", `${capped}${sized('{"model":"gpt-5","service_tier":"priority","max_completion_tokens":100}')}`],
    ["a cap that is too small", "POST /v1/responses", `${capped}${sized('{"model":"gpt-5-pro"}')}`],
    ["a request that names no model on a key with a cap", "POST /v1/files", `${capped}${sized("{}")}`],
    ...["203.0.113.9", "203.0.113.200", "192.0.2.1", "100.64.0.1", "8.8.8.8", "::ffff:203.0.113.9", "2001:db8::1", "2001:db8:1:2::1", "2001:db9::1", "fe80::1%eth0", "[2001:db8::1]:443", "203.0.113.9:443", "nonsense", ""].flatMap((address) =>
      Object.entries({ countries, places }).map(([name, key]): [string, string, string] => [`${name} from ${address}`, "GET /v1/models", `${key}X-Forwarded-For: ${address}\r\n\r\n`]),
    ),
    ["a country's body that is never read", "POST /v1/chat/completions", `${countries}X-Forwarded-For: 8.8.8.8\r\nContent-Length: 99\r\n\r\n{`],
    ["a lock with nothing forwarded", "GET /v1/models", `${countries}\r\n`],
    // Not one with a bad escape, such as %zz: Go's HTTP server refuses it with a 400 of its own, and kman here with path_not_allowed.
    ...["GET /v1/models/x", "GET /v1/models/x/y", "POST /v1/models/x", "DELETE /v1/files/a/b", "GET /v1/files", "GET /v1/files/a%2Fb", "GET //v1/files/a", "GET /v1/models/%78", "GET /v1/files/%2e%2e/x"].map((line): [string, string, string] => [`rules with wildcards: ${line}`, line, `${wild}\r\n`]),
    ["one more than its rate", "GET /v1/models/x", `${wild}\r\n`],
    ...['{"model":"gpt-4"}', '{"model":"O1-mini"}', '{"model":"o1-mini","model":"x"}', '{"model":["o1-mini"]}', '{"model":1}', "[]", "{", '{"model":"x\\u0000"}'].map((body): [string, string, string] => [`models: ${body}`, "POST /v1/chat/completions", `${prefixes}${sized(body)}`]),
    ["the first of a minute", "GET /v1/models", `${rated}\r\n`],
    ["the second", "GET /v1/models", `${rated}\r\n`],
    ["no key", "POST /v1/chat/completions", sized("{}")],
    ["a key that isn't kman's", "GET /v1/models", "Authorization: Bearer sk-proj-1\r\n\r\n"],
    ["an unknown key", "GET /v1/models", `Authorization: Bearer ${mint("virtual key", newKeyId()).reveal()}\r\n\r\n`],
    ["a body with no end", "POST /v1/chat/completions", `Content-Length: 99\r\n\r\n{`],
    ...Array.from({ length: 31 }, (_, i): [string, string, string] => [`guess ${i + 1}`, "GET /v1/models", `Authorization: Bearer kmn_guess\r\nX-Forwarded-For: 2001:db8:7:7::${i}\r\n\r\n`]),
    ["a good key from where the guesses came", "GET /v1/models", `${open}X-Forwarded-For: 2001:db8:7:7:ffff::1\r\n\r\n`],
    ["a good key from the next network", "GET /v1/models", `${open}X-Forwarded-For: 2001:db8:7:8::1\r\n\r\n`],
    ["a body too large to begin with", "POST /v1/chat/completions", `${open}Content-Length: ${(32 << 20) + 1}\r\n\r\n{`],
  ];
  const [node, reference] = [serve(t, home, [], exe), serve(t, twin, [], go)];
  const addresses = await Promise.all([node.address("proxy"), reference.address("proxy")]);
  const differences: unknown[] = [];
  const answered = new Map<string, string>();
  for (const [what, line, rest] of requests) {
    const seen: unknown[] = [];
    for (const address of addresses) {
      const answer = await raw(address, `${line} HTTP/1.1\r\nHost: kman\r\nConnection: close\r\n${rest}`);
      seen.push({ answer, sent: got.splice(0) });
    }
    answered.set(what, (seen[0] as { answer: { status: string } }).answer.status.slice(9, 12));
    differences.push(...(isDeepStrictEqual(seen[0], seen[1]) ? [] : [{ what, ours: seen[0], theirs: seen[1] }]));
  }
  assert.deepEqual(differences, []);
  // Both could be wrong alike, so what matters most is said here too.
  const statuses = (...whats: string[]) => whats.map((what) => answered.get(what));
  assert.deepEqual(statuses("countries from 203.0.113.9", "countries from 203.0.113.200", "countries from 8.8.8.8", "countries from 2001:db8::1", "countries from nonsense", "a lock with nothing forwarded"), ["200", "403", "403", "200", "403", "403"]);
  assert.deepEqual(statuses("places from 203.0.113.9", "places from 203.0.113.200", "places from 192.0.2.1", "places from 2001:db8:1:2::1"), ["200", "403", "200", "403"]);
  assert.deepEqual(statuses("rules with wildcards: GET /v1/models/x", "rules with wildcards: GET /v1/models/x/y", "one more than its rate"), ["200", "403", "429"]);
  assert.deepEqual(statuses("guess 30", "guess 31", "a good key from where the guesses came", "a good key from the next network"), ["401", "429", "429", "200"]);
  const spent = () => [home, twin].map(({ data }) => {
    const db = new DatabaseSync(`${data}/kman.db`, { readOnly: true });
    const rows = db.prepare("SELECT * FROM spend_daily WHERE key_id IN (SELECT key_id FROM virtual_keys WHERE name LIKE 'adopted %') ORDER BY key_id, day").all();
    db.close();
    return rows;
  });
  // Windows can only kill them, so there they have to save by themselves first, which each does every 5 seconds.
  const within = AbortSignal.timeout(20_000);
  while (process.platform === "win32" && !within.aborted && !(spent()[1].length >= 4 && isDeepStrictEqual(...(spent() as [unknown, unknown])) && isDeepStrictEqual(recordedIn(home), recordedIn(twin)))) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([await node.stop(), await reference.stop()], [0, 0]);
  const [ours, theirs] = spent();
  assert.deepEqual(ours, theirs);
  assert.ok(ours.length >= 4, JSON.stringify(ours));
  const recorded = recordedIn(home);
  assert.deepEqual(recorded, recordedIn(twin));
  assert.ok(recorded["events"].length > 90 && recorded["caller_buckets"].length > 20, JSON.stringify(recorded));
});

// Sends a request as it is written, and returns the answer in a form that tells only what matters.
async function raw(address: string, text: string) {
  const [host, port] = address.split(":");
  const socket = net.connect(Number(port), host).setEncoding("latin1");
  let got = "";
  socket.on("data", (chunk: string) => (got += chunk)).on("error", () => {});
  socket.write(text, "latin1");
  await once(socket, "close");
  const [head, ...rest] = got.split("\r\n\r\n");
  const [status, ...lines] = head.split("\r\n");
  const headers = lines.map((line) => line.replace(/^[^:]+/, (name) => name.toLowerCase())).filter((line) => !line.startsWith("date:"));
  let body = rest.join("\r\n\r\n");
  if (headers.includes("transfer-encoding: chunked")) {
    let whole = "";
    for (let size; (size = parseInt(body, 16)) > 0; ) {
      const at = body.indexOf("\r\n") + 2;
      whole += body.slice(at, at + size);
      body = body.slice(at + size + 2);
    }
    body = `${whole}|${body}`;
  }
  return { status, headers: headers.sort(), body };
}

// What a kman stored of its requests, but for the times.
function recordedIn({ data }: Install): Record<string, unknown[]> {
  const db = new DatabaseSync(`${data}/kman.db`, { readOnly: true });
  const all = (table: string) => db.prepare(`SELECT * FROM ${table}`).all().map(({ ts: _ts, latency_ms: _latency, first_seen: _first, last_seen: _last, ...row }) => row);
  const tables = Object.fromEntries(["events", "usage_hourly", "caller_buckets"].map((table) => [table, all(table)]));
  db.close();
  return tables;
}
