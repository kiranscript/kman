// New-location and retired-secret detection through the built executable: Go comparison, SIGKILL exact-once durability,
// Go/v0.4.0 upgrade learning-period preservation, and online restore interaction.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test, type TestContext } from "node:test";
import { administered, adminToken, Browser, json, password, request, type Api } from "../../testing/dashboard.ts";
import { fixture, fixtureKey, tempDir, write } from "../../testing/files.ts";
import { databaseOf } from "../../testing/golden.ts";
import { adoptOpenAI, install, serve, type Install } from "../../testing/install.ts";
import { exe, type Serving } from "../../testing/kman.ts";
import { parse } from "../token/token.ts";

const [go, lastRelease] = [process.env["KMAN_GO_BIN"], process.env["KMAN_LAST_RELEASE_BIN"]];
const fixedOrigin = "http://kman.localhost:9";

const apiAt = (address: string, token: string): Api => (method, p, body) =>
  request(address, `/admin/v1${p}`, { method, headers: { Authorization: `Bearer ${token}` }, body });

const withTZ = (home: Install): Install => ({ ...home, env: { ...home.env, ...(process.env["TZ"] ? { TZ: process.env["TZ"] } : {}) } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Received = { body: string; at: number };

async function startSink(t: TestContext) {
  const received: Received[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => (body += chunk)).on("end", () => {
      received.push({ body, at: performance.now() });
      res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/hook/SECRET-TOKEN`,
    received,
    count: (...parts: string[]) => received.filter(({ body }) => parts.every((p) => body.includes(p))).length,
    async waitFor(parts: string[], timeoutMs = 15_000): Promise<Received> {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        const hit = received.find(({ body }) => parts.every((p) => body.includes(p)));
        if (hit) return hit;
        await sleep(25);
      }
      throw new Error(`timed out waiting for ${parts.join(", ")} in ${JSON.stringify(received)}`);
    },
  };
}

async function startUpstream(t: TestContext) {
  const server = http.createServer((req, res) => {
    req.resume().on("end", () => res.writeHead(200, { "Content-Type": "application/json" }).end("{}"));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return (server.address() as AddressInfo).port;
}

function checkpointWAL(dbPath: string): void {
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

function keyIdOf(secret: string): string {
  const parsed = parse(secret);
  assert.ok("id" in parsed, `expected virtual key, got ${parsed.kind}`);
  return parsed.id;
}

async function waitFor<T>(fn: () => Promise<T | undefined>, what: () => string, timeoutMs = 15_000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const got = await fn();
    if (got !== undefined) return got;
    await sleep(50);
  }
  throw new Error(`timed out: ${what()}`);
}

type PlacesReply = { places: { kind: string; value: string; requests: number; refused: number }[] };
type IncidentRow = { id: number; key_id: string; state: string; severity: string; rules: string[]; detection_count: number; resolution?: string };
type IncidentDetail = IncidentRow & {
  addresses_withheld?: boolean;
  detections: { rule: string; severity: string; evidence: { observed?: string; baseline?: string; detail?: string; address?: string; address_withheld?: boolean } }[];
};

async function waitPlace(api: Api, keyId: string, kind: string, value: string, minTotal = 1): Promise<void> {
  let last: PlacesReply | undefined;
  await waitFor(
    async () => {
      last = json<PlacesReply>(await api("GET", `/keys/${keyId}/places`));
      const row = last.places.find((p) => p.kind === kind && p.value === value);
      return row && row.requests + row.refused >= minTotal ? true : undefined;
    },
    () => `place ${kind}=${value} (>=${minTotal}) missing from ${JSON.stringify(last)}`,
  );
}

async function waitIncident(api: Api, pred: (inc: IncidentRow) => boolean, what: string): Promise<IncidentRow> {
  let last: IncidentRow[] = [];
  return waitFor(
    async () => {
      last = json<{ incidents: IncidentRow[] }>(await api("GET", "/incidents")).incidents;
      return last.find(pred);
    },
    () => `${what}: ${JSON.stringify(last)}`,
  );
}

function normalizeText(raw: string, keyId: string): string {
  const started = new Date(Date.now() - 600_000).toISOString().slice(0, 10);
  return raw
    .replaceAll(keyId, "<KEY>")
    .replace(/\bch_[0-9A-Za-z]{12}\b/g, "<CH>")
    .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, (at) => (at.slice(1, 11) >= started ? '"<time>"' : at));
}

function requestBytes(address: string, reqPath: string, opts: { method?: string; headers?: http.OutgoingHttpHeaders; body?: Buffer } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const [host, port] = [address.slice(0, address.lastIndexOf(":")), address.slice(address.lastIndexOf(":") + 1)];
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: reqPath, method: opts.method ?? "GET", headers: opts.headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

function ownKeyInstall(t: TestContext, database = "v0.4.0.db"): Install {
  const dir = tempDir(t);
  const [config, data] = [path.join(dir, "config"), path.join(dir, "data")];
  fs.mkdirSync(config, { mode: 0o700 });
  fs.mkdirSync(data, { mode: 0o700 });
  const keyFile = path.join(config, "master.key");
  fs.writeFileSync(keyFile, fs.readFileSync(fixtureKey), { mode: 0o600 });
  if (database) fs.writeFileSync(path.join(data, "kman.db"), fixture(database), { mode: 0o600 });
  fs.writeFileSync(
    path.join(config, "kman.yaml"),
    `data_dir: ${data}\nkey_source: file\nmaster_key_file: ${keyFile}\nproxy_listen: 127.0.0.1:0\nadmin_listen: 127.0.0.1:0\ndashboard:\n  url: ${fixedOrigin}\ntrusted_proxies:\n  - 127.0.0.1\n`,
  );
  return { dir, data, config, env: { HOME: dir, ...(process.env["TZ"] ? { TZ: process.env["TZ"] } : {}) } };
}

async function openOperator(kman: Serving, address: string) {
  const [, token] = await kman.logged(/msg="dashboard setup required" url=\S+\/ui\/setup\/(\S+)\n/);
  const browser = new Browser(address, fixedOrigin);
  assert.equal((await browser.ask("POST", `/ui/api/auth/setup/${token}`, { password })).status, 200);
  assert.equal((await browser.ask("POST", "/ui/api/auth/step-up", { password })).status, 200);
  const { secret: tokenSecret } = json<{ secret: string }>(await browser.ask("POST", "/ui/api/v1/admin-tokens", { name: "detect" }));
  const api = apiAt(address, tokenSecret);
  const backup = async (): Promise<Buffer> => {
    const res = await requestBytes(address, "/admin/v1/backup", { method: "POST", headers: { Authorization: `Bearer ${tokenSecret}` } });
    assert.equal(res.status, 200, res.body.toString("utf8"));
    return res.body;
  };
  const restore = (bytes: Buffer) =>
    requestBytes(address, "/ui/api/system/restore", {
      method: "POST",
      headers: {
        Host: new URL(fixedOrigin).host,
        Origin: fixedOrigin,
        Cookie: browser.cookie,
        "Content-Type": "application/octet-stream",
        "Content-Length": bytes.length,
      },
      body: bytes,
    });
  return { api, backup, restore, tokenSecret };
}

describe("detect", { concurrency: 2 }, () => {
test("new-location, known sources, this-was-me, retired secrets, and exposure match Go", { skip: !go && "set KMAN_GO_BIN to kman built from cmd/kman" }, async (t) => {
  const port = await startUpstream(t);
  const base = withTZ(install(t, "v0.4.0.db"));
  const twin = withTZ(install(t, "v0.4.0.db"));
  const [initialSecret] = adoptOpenAI(base, { host: "127.0.0.1", port, tls: false }, '{"allowed_paths":["* /**"]}');
  const keyId = keyIdOf(initialSecret);
  const db = new DatabaseSync(path.join(base.data, "kman.db"));
  db.exec(`INSERT INTO settings (key, value_json, updated_at, generation) VALUES ('trusted_proxies', '["127.0.0.1"]', 1767225600000, 1)`);
  db.close();
  checkpointWAL(path.join(base.data, "kman.db"));
  fs.writeFileSync(path.join(twin.data, "kman.db"), fs.readFileSync(path.join(base.data, "kman.db")), { mode: 0o600 });
  for (const { dir, config } of [base, twin]) {
    const country = write(dir, "country.mmdb", databaseOf("IPv6 with records of 28 bits"));
    const asn = write(dir, "asn.mmdb", databaseOf("IPv6 with records of 28 bits"));
    fs.appendFileSync(path.join(config, "kman.yaml"), `geoip:\n  country_db: ${country}\n  asn_db: ${asn}\n`);
  }

  const runScenario = async (file: string, home: Install) => {
    const sink = await startSink(t);
    const kman = serve(t, home, [], file);
    const [proxy, api] = [await kman.address("proxy"), await administered(kman)];
    json(await api("POST", "/channels", { name: "pager", kind: "webhook", url: sink.url, min_severity: "low" }));
    const sendAs = (secret: string, ip: string, ua: string) =>
      request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${secret}`, "X-Forwarded-For": ip, "User-Agent": ua } });

    // Learning period records US and DE without raising incidents.
    assert.equal((await sendAs(initialSecret, "203.0.113.9", "openai-python/3.0")).status, 200);
    await waitPlace(api, keyId, "country", "US");
    assert.equal((await sendAs(initialSecret, "203.0.113.128", "openai-python/3.0")).status, 200);
    await waitPlace(api, keyId, "country", "DE");
    assert.deepEqual(json<{ incidents: unknown[] }>(await api("GET", "/incidents")).incidents, []);

    // End learning period; new country + ASN + client + network opens incident 1 with one alert.
    const keyInfo = json<{ revision: string }>(await api("GET", `/keys/${keyId}`));
    json(await api("PATCH", `/keys/${keyId}`, { policy: { allowed_paths: ["* /**"], learning_period: "0s" }, if_revision: keyInfo.revision }));
    assert.equal((await sendAs(initialSecret, "192.0.2.1", "curl/8.5.0")).status, 200);
    const inc1 = await waitIncident(api, (i) => i.id === 1, "expected incident 1");
    assert.deepEqual([inc1.severity, inc1.rules[0]], ["high", "new_country"]);
    await sink.waitFor(['"kind":"incident"', '"new_country"', "new country FR", "192.0.2.1"]);
    const detail1Before = json<IncidentDetail>(await api("GET", "/incidents/1"));
    assert.equal(detail1Before.addresses_withheld, true);
    assert.ok(!JSON.stringify(detail1Before).includes("192.0.2.1"));

    // Country lock refuses JP yet records the detection with address_not_allowed.
    json(await api("PATCH", `/keys/${keyId}`, { policy: { allowed_paths: ["* /**"], learning_period: "0s", allowed_countries: ["US"] } }));
    const blocked = await sendAs(initialSecret, "2001:db8::1", "curl/8.5.0");
    assert.equal(blocked.status, 403);
    assert.equal(blocked.headers["x-kman-error"], "address_not_allowed");
    await waitPlace(api, keyId, "country", "JP");
    const detailWithJP = json<IncidentDetail>(await api("GET", "/incidents/1"));
    assert.ok(detailWithJP.detections.some((d) => d.rule === "new_country" && d.evidence.detail?.includes("address_not_allowed")));

    // this-was-me resolves incident 1 and adds known sources; CIDR source silences a new client on 198.51.100.7.
    const twm = json<{ incident: IncidentRow; withheld_networks: number }>(await api("POST", "/incidents/1/this-was-me", { add_known_sources: true }));
    assert.equal(twm.incident.resolution, "false_positive");
    assert.ok(twm.withheld_networks >= 1);
    json(await api("PATCH", `/keys/${keyId}`, { policy: { allowed_paths: ["* /**"], learning_period: "0s" } }));
    json(await api("POST", "/known-sources", { kind: "cidr", value: "198.51.100.0/24", label: "silenced-net" }));
    assert.equal((await sendAs(initialSecret, "198.51.100.7", "wget/1.21")).status, 200);
    await waitPlace(api, keyId, "client", "wget/1");
    assert.equal(json<{ incidents: IncidentRow[] }>(await api("GET", "/incidents")).incidents.length, 1);

    // Routine rotation: using the old secret from the silenced CIDR still raises high retired_secret.
    const rot1 = json<{ secret: string }>(await api("POST", `/keys/${keyId}/rotate`, {}));
    const useOld1 = await sendAs(initialSecret, "198.51.100.7", "wget/1.21");
    assert.equal(useOld1.status, 401);
    const inc2 = await waitIncident(api, (i) => i.id === 2, "expected routine retired_secret incident");
    assert.deepEqual([inc2.severity, inc2.rules], ["high", ["retired_secret"]]);
    await sink.waitFor(['"kind":"incident"', '"retired_secret"', '"incident_id":2']);

    // Rotation answering incident 2: using the second retired secret opens critical retired_secret naming incident 2.
    json(await api("POST", `/keys/${keyId}/rotate`, { incident_id: 2 }));
    const useOld2 = await sendAs(rot1.secret, "198.51.100.7", "wget/1.21");
    assert.equal(useOld2.status, 401);
    const inc3 = await waitIncident(api, (i) => i.id === 3, "expected critical retired_secret incident");
    assert.deepEqual([inc3.severity, inc3.rules], ["critical", ["retired_secret"]]);
    const detail3 = json<IncidentDetail>(await api("GET", "/incidents/3"));
    assert.ok(detail3.detections[0].evidence.observed?.includes("answered incident 2"));

    const snapshot = {
      incidents: await api("GET", "/incidents"),
      incident1: await api("GET", "/incidents/1"),
      incident3: await api("GET", "/incidents/3"),
      knownSources: await api("GET", "/known-sources"),
      exposure: await api("GET", "/exposure"),
    };
    const out = Object.fromEntries(
      Object.entries(snapshot).map(([k, r]) => [k, JSON.parse(normalizeText(r.body, keyId)) as unknown]),
    );
    await kman.stop();
    return out;
  };

  const [ours, theirs] = await Promise.all([runScenario(exe, base), runScenario(go!, twin)]);
  assert.deepEqual(ours, theirs);
});

test("a new location is persisted atomically and not re-raised after SIGKILL restart", async (t) => {
  const port = await startUpstream(t);
  const sink = await startSink(t);
  const home = withTZ(install(t, "v0.4.0.db"));
  const [secret] = adoptOpenAI(home, { host: "127.0.0.1", port, tls: false }, '{"allowed_paths":["* /**"],"learning_period":"0s"}');
  const keyId = keyIdOf(secret);

  const kman = serve(t, home);
  const [proxy, adminAddr] = [await kman.address("proxy"), await kman.address("admin")];
  const token = await adminToken(kman, adminAddr);
  const api = apiAt(adminAddr, token);
  json(await api("POST", "/channels", { name: "pager", kind: "webhook", url: sink.url, min_severity: "low" }));

  const call = (ua: string) => request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${secret}`, "User-Agent": ua } });
  assert.equal((await call("openai-python/3.0")).status, 200);
  await waitPlace(api, keyId, "client", "openai-python/3");

  assert.equal((await call("curl/8.5.0")).status, 200);
  await waitIncident(api, (i) => i.id === 1 && i.rules.includes("new_client"), "expected new_client incident");
  await sink.waitFor(['"kind":"incident"', '"new_client"']);
  const alertsBefore = sink.count('"kind":"incident"');
  assert.equal(alertsBefore, 1);
  const deliveredDeadline = performance.now() + 10_000;
  for (;;) {
    const db = new DatabaseSync(path.join(home.data, "kman.db"), { readOnly: true, timeout: 5000 });
    let delivered = false;
    try {
      const row = db.prepare("SELECT count(*) AS n FROM alert_outbox WHERE kind = 'incident' AND delivered_at IS NOT NULL").get() as { n: number };
      delivered = row.n === 1;
    } finally {
      db.close();
    }
    if (delivered) break;
    assert.ok(performance.now() < deliveredDeadline, "timed out waiting for alert_outbox.delivered_at before SIGKILL");
    await sleep(25);
  }

  kman.child.kill("SIGKILL");
  await kman.exited;

  const after = serve(t, home);
  const [proxy2, adminAddr2] = [await after.address("proxy"), await after.address("admin")];
  const api2 = apiAt(adminAddr2, token);
  const incBefore = json<IncidentDetail>(await api2("GET", "/incidents/1"));
  assert.equal(incBefore.detection_count, 1);

  assert.equal((await request(proxy2, "/v1/models", { headers: { Authorization: `Bearer ${secret}`, "User-Agent": "curl/8.5.0" } })).status, 200);
  await waitPlace(api2, keyId, "client", "curl/8", 2);
  const incAfter = json<IncidentDetail>(await api2("GET", "/incidents/1"));
  assert.equal(incAfter.detection_count, 1);
  assert.equal(sink.count('"kind":"incident"'), 1);
  const outboxDb = new DatabaseSync(path.join(home.data, "kman.db"), { readOnly: true, timeout: 5000 });
  let outboxIncidents: number;
  try {
    outboxIncidents = (outboxDb.prepare("SELECT count(*) AS n FROM alert_outbox WHERE kind = 'incident'").get() as { n: number }).n;
  } finally {
    outboxDb.close();
  }
  assert.equal(outboxIncidents, 1);
  await after.stop();
});

describe("keys that finished learning stay finished across upgrade from v0.4.0 DB fixture and live Go binaries", { concurrency: 2 }, () => {
  test("seeded v0.4.0.db with finished learning period", async (st) => {
    const port = await startUpstream(st);
    const home = withTZ(install(st, "v0.4.0.db"));
    const [secret] = adoptOpenAI(home, { host: "127.0.0.1", port, tls: false }, '{"allowed_paths":["* /**"]}');
    const keyId = keyIdOf(secret);
    const old = Date.now() - 10 * 24 * 60 * 60 * 1000;
    const db = new DatabaseSync(path.join(home.data, "kman.db"));
    db.exec(`
      INSERT INTO key_learning (key_id, started_at) VALUES ('${keyId}', ${old});
      INSERT INTO baseline_places (key_id, kind, value, label, first_seen, last_seen, count, blocked) VALUES
        ('${keyId}', 'client', 'openai-python/3', NULL, ${old}, ${old}, 5, 0),
        ('${keyId}', 'network', '127.0.0.0/24', NULL, ${old}, ${old}, 5, 0);
    `);
    db.close();

    const kman = serve(st, home);
    const [proxy, api] = [await kman.address("proxy"), await administered(kman)];
    assert.deepEqual(json<{ incidents: unknown[] }>(await api("GET", "/incidents")).incidents, []);
    assert.equal((await request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${secret}`, "User-Agent": "openai-python/3.0" } })).status, 200);
    await waitPlace(api, keyId, "client", "openai-python/3", 6);
    assert.deepEqual(json<{ incidents: unknown[] }>(await api("GET", "/incidents")).incidents, []);

    assert.equal((await request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${secret}`, "User-Agent": "curl/8.5.0" } })).status, 200);
    const inc = await waitIncident(api, (i) => i.rules.includes("new_client"), "expected new_client after upgrade");
    assert.equal(inc.severity, "medium");
    await kman.stop();
  });

  for (const [label, bin] of [["KMAN_GO_BIN", go], ["KMAN_LAST_RELEASE_BIN", lastRelease]] as const) {
    test(`live upgrade from ${label}`, { skip: !bin && `set ${label}` }, async (st) => {
      const port = await startUpstream(st);
      const home = withTZ(install(st, "v0.4.0.db"));
      const [secret] = adoptOpenAI(home, { host: "127.0.0.1", port, tls: false }, '{"allowed_paths":["* /**"],"learning_period":"0s"}');
      const keyId = keyIdOf(secret);

      const prior = serve(st, home, [], bin);
      const [priorProxy, priorAdmin] = [await prior.address("proxy"), await prior.address("admin")];
      const token = await adminToken(prior, priorAdmin);
      const priorAPI = apiAt(priorAdmin, token);
      assert.equal((await request(priorProxy, "/v1/models", { headers: { Authorization: `Bearer ${secret}`, "User-Agent": "openai-python/3.0" } })).status, 200);
      await waitPlace(priorAPI, keyId, "client", "openai-python/3", 1);
      await prior.stop();
      checkpointWAL(path.join(home.data, "kman.db"));

      const node = serve(st, home);
      const [nodeProxy, nodeAdmin] = [await node.address("proxy"), await node.address("admin")];
      const nodeAPI = apiAt(nodeAdmin, token);
      assert.deepEqual(json<{ incidents: unknown[] }>(await nodeAPI("GET", "/incidents")).incidents, []);

      assert.equal((await request(nodeProxy, "/v1/models", { headers: { Authorization: `Bearer ${secret}`, "User-Agent": "openai-python/3.0" } })).status, 200);
      await waitPlace(nodeAPI, keyId, "client", "openai-python/3", 2);
      assert.deepEqual(json<{ incidents: unknown[] }>(await nodeAPI("GET", "/incidents")).incidents, []);

      assert.equal((await request(nodeProxy, "/v1/models", { headers: { Authorization: `Bearer ${secret}`, "User-Agent": "curl/8.5.0" } })).status, 200);
      const inc = await waitIncident(nodeAPI, (i) => i.rules.includes("new_client"), `expected new_client after upgrade from ${label}`);
      assert.equal(inc.severity, "medium");
      await node.stop();
    });
  }
});

test("online restore pauses detection, drops pre-restore state, and detects cleanly after swap", async (t) => {
  const port = await startUpstream(t);
  const sink = await startSink(t);
  const home = ownKeyInstall(t);
  const kman = serve(t, home);
  const [proxy, adminAddr] = [await kman.address("proxy"), await kman.address("admin")];
  const op = await openOperator(kman, adminAddr);

  json(await op.api("POST", "/upstreams", { name: "local", preset: "openai", host: "127.0.0.1", port, tls: false, path_allowlist: ["* /**"] }));
  json(await op.api("POST", "/credentials", { name: "main", upstream: "local", secret: "sk-real-0123456789" }));
  json(await op.api("POST", "/channels", { name: "pager", kind: "webhook", url: sink.url, min_severity: "low" }));
  const created = json<{ key: { id: string }; secret: string }>(
    await op.api("POST", "/keys", { upstream: "local", name: "app", policy: { allowed_paths: ["* /**"], learning_period: "0s" } }),
  );
  const use = (ua: string) => request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${created.secret}`, "User-Agent": ua } });

  assert.equal((await use("openai-python/3.0")).status, 200);
  await waitPlace(op.api, created.key.id, "client", "openai-python/3");
  const snap = await op.backup();

  assert.equal((await use("before/1.0")).status, 200);
  await waitIncident(op.api, (i) => i.rules.includes("new_client"), "expected pre-restore incident");
  await sink.waitFor(['"kind":"incident"', "before/1"]);

  const restored = await op.restore(snap);
  assert.equal(restored.status, 200, restored.body.toString("utf8"));
  assert.deepEqual(json<{ incidents: unknown[] }>(await op.api("GET", "/incidents")).incidents, []);

  assert.equal((await use("after/1.0")).status, 200);
  const postInc = await waitIncident(op.api, (i) => i.rules.includes("new_client"), "expected post-restore incident");
  assert.equal(postInc.id, 1);
  await sink.waitFor(['"kind":"incident"', '"new_client"', "after/1"]);
  await kman.stop();
});
});
