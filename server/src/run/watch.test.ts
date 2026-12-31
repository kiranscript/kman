// What the built executable tells an operator of the requests that its keys send: as they happen, and afterwards.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test, type TestContext } from "node:test";
import { Browser, json, password, request, type Reply } from "../../testing/dashboard.ts";
import { write } from "../../testing/files.ts";
import { databaseOf } from "../../testing/golden.ts";
import { adoptOpenAI, install, serve, type Install } from "../../testing/install.ts";
import { exe } from "../../testing/kman.ts";
import { follow } from "../../testing/streams.ts";
import { mint, newKeyId, parse } from "../token/token.ts";

const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const usage = '"usage":{"prompt_tokens":1200,"completion_tokens":340,"prompt_tokens_details":{"cached_tokens":1000}}';

// What only the app and the upstream may know. A path is recorded, so it has none.
const marks = { agent: "marked-agent", query: "marked-query", body: "marked-body", header: "marked-header", cookie: "marked-cookie", answer: "marked-answer", guess: "marked-guess" };

// The upstream answers by the path it is asked for, and remembers the credentials it got.
async function upstream(t: TestContext) {
  const credentials = new Set<string>();
  const server = http.createServer((req, res) =>
    void req.resume().on("end", () => {
      credentials.add(req.headers.authorization!.replace("Bearer ", ""));
      const code = /^\/v1\/files\/(\d{3})$/.exec(req.url!)?.[1];
      if (code) return void res.writeHead(Number(code), { "Content-Type": "application/json" }).end(`{"error":"${marks.answer}"}`);
      if (req.url!.startsWith("/v1/files/gone")) return void res.socket!.destroy();
      if (req.url!.startsWith("/v1/files/cut")) return void res.write("half of it", () => setTimeout(() => res.destroy(), 20));
      if (req.url!.startsWith("/v1/files/open")) return void res.write("the first of it");
      if (!req.url!.startsWith("/v1/chat")) return void res.end(marks.answer);
      if (req.headers.accept !== "text/event-stream") return void res.writeHead(200, { "Content-Type": "application/json" }).end(`{"model":"gpt-4o-2024-08-06","x":"${marks.answer}",${usage}}`);
      res.writeHead(200, { "Content-Type": "text/event-stream" }).write(`data: {"choices":[{"delta":{"content":"${marks.answer}"}}]}\n\n`);
      res.end(`data: {"model":"gpt-4o-2024-08-06","choices":[],${usage}}\n\ndata: [DONE]\n\n`);
    }),
  );
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return { credentials, port: (server.address() as AddressInfo).port };
}

const policies = {
  open: '{"allowed_paths":["* /**"]}',
  paths: '{"allowed_paths":["GET /v1/models","GET /v1/files/**"]}',
  models: '{"allowed_models":["gpt-4o"]}',
  networks: '{"allowed_cidrs":["192.0.2.0/24"]}',
  countries: '{"allowed_countries":["US"]}',
  rated: '{"rpm_limit":1}',
  capped: '{"daily_cap_micro":100000}',
  disabled: "{}",
  revoked: "{}",
  expired: "{}",
};
type Name = keyof typeof policies;

type Prepared = { home: Install; twin: Install; secrets: Record<Name, string>; ids: Record<Name, string>; credentials: Set<string> };

// Two installs with one database, so that each key and each event has the same id in both.
async function prepared(t: TestContext): Promise<Prepared> {
  const { credentials, port } = await upstream(t);
  const [home, twin] = [install(t, "v0.4.0.db"), install(t, "v0.4.0.db")];
  const names = Object.keys(policies) as Name[];
  const minted = adoptOpenAI(home, { host: "127.0.0.1", port, tls: false }, ...Object.values(policies));
  const secrets = Object.fromEntries(names.map((name, i) => [name, minted[i]])) as Record<Name, string>;
  const ids = Object.fromEntries(names.map((name) => [name, idOf(secrets[name])])) as Record<Name, string>;
  const db = new DatabaseSync(path.join(home.data, "kman.db"));
  db.exec(`INSERT INTO settings (key, value_json, updated_at, generation) VALUES ('trusted_proxies', '["127.0.0.1"]', 1767225600000, 1)`);
  db.prepare("UPDATE virtual_keys SET status = 'disabled' WHERE key_id = ?").run(ids.disabled);
  db.prepare("UPDATE virtual_keys SET status = 'revoked', revoked_at = 1767225600000 WHERE key_id = ?").run(ids.revoked);
  db.prepare("UPDATE virtual_keys SET expires_at = 1767225600000 WHERE key_id = ?").run(ids.expired);
  const known = db.prepare("INSERT INTO known_sources (kind, value, label, scope, created_at, created_by, generation) VALUES (?, ?, ?, ?, 1767225600000, 'owner', 1)");
  known.run("country", "US", "the office", "");
  known.run("cidr", "203.0.113.0/26", "the CI runners", ids.open);
  db.close();
  write(twin.data, "kman.db", fs.readFileSync(path.join(home.data, "kman.db")));
  for (const { dir, config } of [home, twin]) {
    const [country, asn] = ["country.mmdb", "asn.mmdb"].map((name) => write(dir, name, databaseOf("IPv6 with records of 28 bits")));
    fs.appendFileSync(path.join(config, "kman.yaml"), `geoip:\n  country_db: ${country}\n  asn_db: ${asn}\nmetrics_listen: 127.0.0.1:0\n`);
  }
  return { home, twin, secrets, ids, credentials };
}

function idOf(secret: string): string {
  const key = parse(secret);
  return "id" in key ? key.id : assert.fail(key.kind);
}

type Asked = { key?: string; line: string; from?: string; agent?: string; body?: string; headers?: http.OutgoingHttpHeaders; leaves?: boolean };

const addresses = ["203.0.113.9", "203.0.113.200", "192.0.2.1", "198.51.100.7", "8.8.8.8", "2001:db8::1", "::ffff:203.0.113.10"];
const agents = [
  `OpenAI/Python 1.40.0 (${marks.agent})`, `python-requests/2.31.0 (${marks.agent}; someone@example.com)`, "curl/8.5.0", `Mozilla/5.0 (X11; ${marks.agent}) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36`,
  `an app of ours (${marks.agent})`, "",
];

function traffic({ secrets, ids }: Prepared): Asked[] {
  const chat = (model: string, more = "") => JSON.stringify({ model, messages: [{ role: "user", content: marks.body }], max_tokens: 1000 }) + more;
  const talk = "POST /v1/chat/completions";
  const { open, paths, models, networks, countries, rated, capped, disabled, revoked, expired } = secrets;
  const wrong = mint("virtual key", ids.open).reveal();
  return [
    ...addresses.flatMap((from) => agents.map((agent) => ({ key: open, line: `GET /v1/models?key=${marks.query}`, from, agent }))),
    { key: open, line: talk, body: chat("gpt-4o") },
    { key: open, line: talk, body: chat("gpt-4o"), headers: { Accept: "text/event-stream" } },
    { key: open, line: talk, body: chat("made-up-model") },
    { key: open, line: talk, body: chat(`${marks.body} is no model`) },
    { key: capped, line: talk, body: chat("gpt-4o"), from: "203.0.113.9" },
    ...[201, 302, 404, 429, 500, 503].map((code) => ({ key: open, line: `GET /v1/files/${code}` })),
    ...["gone", "cut"].map((what) => ({ key: open, line: `GET /v1/files/${what}` })),
    { key: open, line: "GET /v1/files/open", leaves: true },
    { key: open, line: talk, headers: { "Content-Length": 99 }, leaves: true },
    ...["HEAD /v1/models", "OPTIONS /v1/models", "DELETE /v1/files/a%2Fb", "GET /v1/files/a%3Fb=c", "GET /v1/files/caf%C3%A9", "GET /v1/files/%FF%00", `GET /v1/files/${"long".repeat(100)}?${marks.query}`].map((line) => ({ key: open, line })),
    // Refused, for each reason.
    { key: paths, line: `${talk}?${marks.query}`, body: chat("gpt-4o") },
    { key: open, line: "GET /v1/files/../models" },
    { key: models, line: talk, body: chat("o1") },
    { key: models, line: talk, body: "{}" },
    ...addresses.flatMap((from) => [networks, countries].map((key) => ({ key, line: "GET /v1/models", from, agent: agents[0] }))),
    { key: rated, line: "GET /v1/models" },
    { key: rated, line: "GET /v1/models" },
    { key: capped, line: "POST /v1/files", body: "{}" },
    { key: capped, line: talk, body: chat("made-up-model") },
    { key: capped, line: talk, body: chat("gpt-5-pro") },
    ...[disabled, revoked, expired].map((key) => ({ key, line: "GET /v1/models", from: "203.0.113.9", agent: agents[1] })),
    { key: open, line: talk, headers: { "Content-Length": (32 << 20) + 1 } },
    // With no secret of a key's: its real id is told all the same, and no other.
    { key: wrong, line: "GET /v1/models", from: "203.0.113.9", agent: agents[0] },
    { key: wrong, line: "GET /v1/models", from: "8.8.8.8", agent: agents[1] },
    { key: mint("virtual key", ids.revoked).reveal(), line: "GET /v1/models" },
    { key: mint("virtual key", newKeyId()).reveal(), line: "GET /v1/models" },
    { key: `sk-${marks.guess}`, line: "GET /v1/models" },
    { key: `kmn_${marks.guess}`, line: "GET /v1/models", from: "198.51.100.7", agent: agents[3] },
    { line: "GET /v1/models" },
    { key: open, line: "GET /v1/files/last" },
  ];
}

// Sends a request, and waits until it is over.
function send(address: string, { key, line, from, agent, body, headers, leaves }: Asked): Promise<void> {
  const [host, port] = address.split(":");
  const [method, path] = [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + 1)];
  const sent = {
    ...(key && { Authorization: `Bearer ${key}` }), ...(from && { "X-Forwarded-For": from }), ...(agent && { "User-Agent": agent }), ...(body && { "Content-Length": Buffer.byteLength(body) }),
    "X-Custom": marks.header, Cookie: `session=${marks.cookie}`, ...headers,
  };
  return new Promise((resolve) => {
    const req = http.request({ host, port, method, path, headers: sent, agent: false }, (res) => {
      res.once("data", () => leaves && req.destroy());
      res.resume().on("error", () => {}).on("close", resolve);
    });
    req.on("error", () => resolve());
    if (!headers?.["Content-Length"]) return void req.end(body);
    req.write("{"); // and no more of it
    if (leaves) setTimeout(() => req.destroy(), 20);
  });
}

type Asking = [method: string, path: string, body?: unknown];

function questions({ ids }: Prepared): Asking[] {
  const of = (id: string): Asking[] => [
    ...["", "?kind=country", "?kind=asn", "?kind=network", "?kind=client"].map((query): Asking => ["GET", `/keys/${id}/places${query}`]),
    ["GET", `/keys/${id}/callers`], ["GET", `/keys/${id}/clients`],
    ["GET", `/usage?key_id=${id}`], ["GET", `/usage?key_id=${id}&granularity=hourly`],
    ["GET", `/events?key_id=${id}`], ["GET", `/events?key_id=${id}&kind=refused&limit=3`],
  ];
  const preview = (policy: unknown, id = ids.open): Asking => ["POST", `/keys/${id}/policy-preview`, { policy }];
  return [
    ...["", "?limit=7", "?limit=1000", "?kind=forwarded", "?kind=refused", "?kind=blocked", "?code=invalid_key", "?code=address_not_allowed&kind=refused", "?code=nope", "?limit=0", "?limit=1001", "?limit=x", "?before=-1", "?before=20&limit=5",
      "?since=2099-01-01T00:00:00Z", "?until=2026-01-02T00:00:00Z", "?since=yesterday", "?key_id=nokey123", "?key_id=x", "?nope=1", "?limit=1&limit=2"].map((query): Asking => ["GET", `/events${query}`]),
    ...["", "?granularity=hourly", "?days=1", "?days=400", "?days=401", "?days=-1", "?hours=5", "?granularity=hourly&hours=168", "?granularity=hourly&hours=169", "?granularity=hourly&days=2", "?granularity=weekly", "?key_id=nokey123"].map((query): Asking => ["GET", `/usage${query}`]),
    ...Object.values(ids).flatMap(of), ...of("nokey123"),
    ["GET", `/keys/${ids.open}/places?kind=city`],
    preview({}), preview({ allowed_paths: ["GET /v1/models"] }), preview({ allowed_models: ["gpt-4o"] }), preview({ allowed_models: ["o1"], daily_cap_micro: 1_000_000 }), preview({ monthly_cap_micro: 1 }), preview({ rpm_limit: 1, allowed_cidrs: ["10.0.0.0/8"] }),
    preview({ allowed_paths: ["GET /v1/**"] }, ids.paths), preview({ allowed_paths: ["GET /v1/files"] }, ids.capped), preview({}, ids.networks), preview({}, ids.revoked), preview({}, "nokey123"),
    preview({ rpm_limit: -1 }), preview(null), preview("{}"), preview([]), ["POST", `/keys/${ids.open}/policy-preview`, {}], ["POST", `/keys/${ids.open}/policy-preview`], ["GET", `/keys/${ids.open}/policy-preview`],
  ];
}

type Told = { log: string; live: string[]; feed: string; metrics: string[]; withheld: [Asking, Reply][]; shown: [Asking, Reply][] };

// Sends the traffic through one kman, and asks it all there is to ask of it.
async function watched(t: TestContext, ready: Prepared, home: Install, file: string): Promise<Told> {
  const kman = serve(t, home, [], file);
  const [proxy, admin, scraped] = [await kman.address("proxy"), await kman.address("admin"), await kman.address("metrics")];
  const [, origin, setup] = await kman.logged(/msg="dashboard setup required" url=(http:\/\/[^/]+)\/ui(\/setup\/\S+)\n/);
  const browser = new Browser(admin, origin);
  for (const [path, body] of [[`/auth${setup}`, { password }], ["/auth/step-up", { password }]] as const) assert.ok((await browser.ask("POST", `/ui/api${path}`, body)).status < 300);
  const { secret } = json<{ secret: string }>(await browser.ask("POST", "/ui/api/v1/admin-tokens", { name: "tester" }));
  const headers = { Authorization: `Bearer ${secret}` };
  const ask = ([method, path, body]: Asking) => request(admin, `/admin/v1${path}`, { method, headers, body });
  const answers = async () => {
    const all: [Asking, Reply][] = [];
    for (const question of questions(ready)) all.push([question, await ask(question)]);
    return all;
  };
  const port = admin.split(":")[1];
  const streams = await Promise.all(["", `?key_id=${ready.ids.open}`, "?kind=refused", "?code=invalid_key"].map((query) => follow({ port, path: `/admin/v1/events/stream${query}`, headers })));
  const feed = await follow({ port, path: "/ui/api/stream?feed=1", headers: { Host: new URL(origin).host, Cookie: browser.cookie } });

  for (const asked of traffic(ready)) {
    await send(proxy, asked);
    await later(3); // for the event of one that was cut off comes a moment after the app knows
  }
  const isLast = '"operation":"GET /v1/files/last"';
  await Promise.all([streams[0].until(isLast), streams[1].until(isLast), feed.until(isLast)]);
  // Events and spend are stored within 5 seconds, each by itself. What is not there after twice that is missing below.
  const enough = AbortSignal.timeout(10_000);
  const stored = async () => (await ask(["GET", "/events?limit=1"])).body.includes(isLast) && (await ask(["GET", "/usage?days=1"])).body.includes('"unmetered_requests":63}');
  while (!enough.aborted && !(await stored())) await later(100);
  const withheld = await answers();
  const metrics = [(await request(scraped, "/metrics")).body, (await request(admin, "/metrics", { headers })).body];
  const [live, inFeed] = [streams.map((stream) => stream.text()), feed.text()];
  assert.equal((await ask(["PATCH", "/settings", { expose_client_addresses: true }])).status, 200);
  const shown = await answers();
  await send(proxy, { key: ready.secrets.open, line: "GET /v1/files/shown", from: "8.8.8.8" });
  await streams[0].until("/v1/files/shown");
  live.push(streams[0].text().slice(live[0].length));
  for (const stream of [...streams, feed]) stream.leave();
  if (process.platform !== "win32") assert.equal(await kman.stop(), 0);
  return { log: kman.log, live, feed: inFeed, metrics, withheld, shown };
}

const go = process.env["KMAN_GO_BIN"];

// What differs from one run to the next: times, how long a request took, and the prices' age.
function normalized(text: string): string {
  const started = Date.now() - 600_000;
  return text
    .replace(/"(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))"/g, (all, at: string) => (Date.parse(at) >= started ? '"<time>"' : all)) // Go's events have the machine's time zone
    .replace(/"since":"[^"]*"/g, '"since":"<time>"')
    .replace(/"latency_ms":\d+/g, '"latency_ms":0')
    .replace(/^.*kman_(price_data_age_seconds|update_available).*\n/gm, "");
}

function parsed(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

describe("what kman tells of the requests that its keys send", { concurrency: true }, () => {
  test("no secret, content or whole User-Agent is kept or told, and no client address until the setting is on", { timeout: 60_000 }, async (t) => {
    const ready = await prepared(t);
    const { log, live, feed, metrics, withheld, shown } = await watched(t, ready, ready.home, exe);
    const files = fs.readdirSync(ready.home.data).filter((name) => name.startsWith("kman.db")).map((name) => fs.readFileSync(path.join(ready.home.data, name), "latin1"));
    const answered = (all: [Asking, Reply][]) => all.map(([, { body, headers }]) => body + JSON.stringify(headers)).join("\n");
    const told = { log, live: live.join("\n"), feed, metrics: metrics.join("\n"), withheld: answered(withheld), shown: answered(shown) };
    const secrets = [...Object.values(marks), ...Object.values(ready.secrets).map((secret) => secret.slice(-40)), ...ready.credentials];
    assert.equal(ready.credentials.size, 1);
    for (const secret of secrets) for (const [where, text] of Object.entries({ ...told, files: files.join("\n") })) assert.ok(!text.includes(secret), `${secret} is in the ${where}`);
    for (const address of [...addresses, "203.0.113.10"]) {
      for (const where of ["log", "feed", "metrics", "withheld"] as const) assert.ok(!told[where].includes(address), `${address} is in the ${where}`);
      assert.ok(live.slice(0, 4).every((text) => !text.includes(address)), `${address} is on the stream`);
    }
    // It was looked for where it would be.
    assert.match(told.shown, /"client_address":"203\.0\.113\.9"/);
    assert.match(live[4], /"client_address":"8\.8\.8\.8"/);
    for (const text of [told.live, told.feed, told.withheld, files.join("\n")]) assert.match(text, /python-requests\/2(?![.\d])/);
  });

  test("the Go kman tells the same of the same requests", { timeout: 55_000, skip: !go && "set KMAN_GO_BIN to kman built from cmd/kman" }, async (t) => {
    const both = async () => {
      const ready = await prepared(t);
      return Promise.all([watched(t, ready, ready.home, exe), watched(t, ready, ready.twin, go!)]);
    };
    // Places and callers are listed by when they were last seen, and hourly usage buckets split at the UTC hour.
    // A machine whose clock is set meanwhile, or a run crossing a UTC hour boundary, may split the two, so retry.
    const clock = () => Date.now() - performance.now();
    const hourOf = (ms: number) => Math.floor(ms / 3_600_000);
    let before = clock();
    let startHour = hourOf(Date.now());
    let [ours, theirs] = await both();
    for (let again = 0; (Math.abs(clock() - before) > 2 || hourOf(Date.now()) !== startHour) && again < 3; again++) {
      t.diagnostic(hourOf(Date.now()) !== startHour ? "crossed a UTC hour boundary, so once more" : "the clock was set, so once more");
      before = clock();
      startHour = hourOf(Date.now());
      [ours, theirs] = await both();
    }
    for (const when of ["withheld", "shown"] as const) {
      for (const [i, [question, reply]] of ours[when].entries()) {
        const seen = ({ status, headers, body }: Reply) => [status, headers["content-type"], headers["cache-control"], parsed(normalized(body))];
        assert.deepEqual(seen(reply), seen(theirs[when][i][1]), `${when}: ${JSON.stringify(question)}`);
      }
    }
    assert.deepEqual(ours.live.map(normalized), theirs.live.map(normalized));
    assert.deepEqual(ours.metrics.map(normalized), theirs.metrics.map(normalized));
    // The feed also says when something was stored, which is by the clock and so may come between any two requests.
    const stored = "event: invalidate\ndata: {}\n\n";
    for (const { feed } of [ours, theirs]) assert.ok(feed.includes(stored), "the feed says nothing was stored");
    assert.deepEqual(normalized(ours.feed).replaceAll(stored, ""), normalized(theirs.feed).replaceAll(stored, ""));
    const codes = new Set(Array.from(ours.live[0].matchAll(/"refusal_code":"(\w+)"/g), ([, code]) => code));
    assert.deepEqual([...codes].sort(), [
      "address_not_allowed", "invalid_key", "key_disabled", "key_expired", "key_revoked", "model_not_allowed", "path_not_allowed", "rate_limited", "request_too_large", "spend_cap_reached", "unknown_model_price", "unmetered_request", "upstream_unavailable",
    ]);
  });
});
