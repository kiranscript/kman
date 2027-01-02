// Alerts through the built executable, from outside, including Go comparisons.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test, type TestContext } from "node:test";
import { administered, json, request, type Api, type Reply } from "../../testing/dashboard.ts";
import { write } from "../../testing/files.ts";
import { adoptOpenAI, install, serve, type Install } from "../../testing/install.ts";
import { cleanEnv, exe, run } from "../../testing/kman.ts";
import { spendLabels, projectionFrom } from "../store/spend.ts";
import { parse } from "../token/token.ts";

const go = process.env["KMAN_GO_BIN"];
const day = 24 * 60 * 60 * 1000;
const hour = 60 * 60 * 1000;

const withTZ = (home: Install): Install => ({ ...home, env: { ...home.env, ...(process.env["TZ"] ? { TZ: process.env["TZ"] } : {}) } });
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Received = { uri: string; method: string; headers: http.IncomingHttpHeaders; body: string; at: number };
type Mode = number | "hang" | "hold-first" | "redirect";

async function startReceiver(t: TestContext, initial: Mode = 200, redirectTo = "") {
  const received: Received[] = [];
  const held: http.ServerResponse[] = [];
  let mode: Mode = initial;
  const waiters: (() => void)[] = [];
  const wake = () => {
    for (const notify of waiters.splice(0)) notify();
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => (body += chunk)).on("end", () => {
      received.push({ uri: req.url ?? "/", method: req.method ?? "", headers: req.headers, body, at: performance.now() });
      wake();
      if (mode === "hang" || (mode === "hold-first" && received.length === 1)) {
        held.push(res);
        return;
      }
      if (mode === "redirect") {
        res.writeHead(302, { Location: redirectTo }).end();
        return;
      }
      const status = mode === "hold-first" ? 200 : mode;
      res.writeHead(status, { "Content-Type": "application/json" }).end("{}");
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => {
    for (const res of held.splice(0)) res.destroy();
    server.close().closeAllConnections();
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: (suffix = "") => `http://127.0.0.1:${port}${suffix}`,
    received,
    setMode(next: Mode) {
      mode = next;
    },
    release() {
      for (const res of held.splice(0)) res.destroy();
    },
    count: (...parts: string[]) => received.filter(({ body }) => parts.every((part) => body.includes(part))).length,
    async waitCount(want: number, timeoutMs = 10_000): Promise<void> {
      const deadline = performance.now() + timeoutMs;
      while (received.length < want) {
        const left = deadline - performance.now();
        assert.ok(left > 0, `timed out waiting for ${want} requests (got ${received.length}): ${received.map((r) => r.body).join("\n")}`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(left, 100));
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
    async waitFor(parts: string[], timeoutMs = 10_000): Promise<Received> {
      const deadline = performance.now() + timeoutMs;
      for (;;) {
        const found = received.find(({ body }) => parts.every((part) => body.includes(part)));
        if (found) return found;
        const left = deadline - performance.now();
        assert.ok(left > 0, `timed out waiting for ${parts.join(", ")} in: ${received.map((r) => r.body).join("\n")}`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.min(left, 100));
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

function verifyWebhook(req: Received, secret: string): void {
  const ts = String(req.headers["x-kman-timestamp"] ?? "");
  const sig = String(req.headers["x-kman-signature"] ?? "");
  const delivery = String(req.headers["x-kman-delivery"] ?? "");
  assert.ok(/^\d+$/.test(ts), `missing timestamp: ${ts}`);
  assert.ok(delivery !== "", "missing X-Kman-Delivery");
  const want = `v1=${createHmac("sha256", secret).update(`${ts}.${req.body}`).digest("hex")}`;
  assert.equal(sig, want, `bad signature for ${req.body}`);
}

async function startUpstream(t: TestContext, onAuth?: (auth: string | undefined) => void) {
  const server = http.createServer((req, res) => {
    onAuth?.(req.headers.authorization);
    req.resume().on("end", () => {
      if (req.url?.startsWith("/v1/chat/completions")) {
        res.writeHead(401, { "Content-Type": "application/json" }).end(`{"error":{"message":"bad key"}}`);
      } else {
        res.writeHead(200, { "Content-Type": "application/json" }).end(`{"data":[]}`);
      }
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return (server.address() as AddressInfo).port;
}

function inDB<T>(home: Install, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path.join(home.data, "kman.db"), { timeout: 5000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

describe("alerts", { concurrency: 2 }, () => {
test("an outbox failure rolls back the change, and an audit failure leaves no alert", async (t) => {
  const sink = await startReceiver(t, 200);
  const home = withTZ(install(t, "v0.4.0.db"));
  const kman = serve(t, home);
  const api = await administered(kman);
  json(await api("POST", "/channels", { name: "hooks", kind: "webhook", url: sink.url("/in") }));
  await sink.waitFor(["alert_channel.create"]);

  inDB(home, (db) => db.exec("CREATE TRIGGER refuse_outbox BEFORE INSERT ON alert_outbox BEGIN SELECT RAISE(ABORT, 'full'); END"));
  const failed = await api("POST", "/keys/YTdcQ8Sv/disable");
  assert.deepEqual([failed.status, JSON.parse(failed.body)], [500, { error: { code: "internal", message: "internal error: see the kman serve log" } }]);
  assert.equal(json<{ status: string }>(await api("GET", "/keys/YTdcQ8Sv")).status, "active");
  await later(200);
  assert.equal(sink.count("key.disable"), 0);

  inDB(home, (db) => {
    db.exec("DROP TRIGGER refuse_outbox");
    db.exec("CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_log WHEN NEW.action = 'key.enable' BEGIN SELECT RAISE(ABORT, 'audit full'); END");
  });
  json(await api("POST", "/keys/YTdcQ8Sv/disable"));
  await sink.waitFor(["key.disable"]);
  const failedEnable = await api("POST", "/keys/YTdcQ8Sv/enable");
  assert.equal(failedEnable.status, 500);
  assert.equal(json<{ status: string }>(await api("GET", "/keys/YTdcQ8Sv")).status, "disabled");
  assert.equal(inDB(home, (db) => (db.prepare("SELECT count(*) AS n FROM alert_outbox WHERE payload_json LIKE '%key.enable%'").get() as { n: number }).n), 0);
  await later(200);
  assert.equal(sink.count("key.enable"), 0);
  await kman.stop();
});

test("an alert committed before SIGKILL is delivered on restart with no more duplicates than Go", { timeout: 30_000 }, async (t) => {
  const sink = await startReceiver(t, "hold-first");
  const home = withTZ(install(t, "v0.4.0.db"));
  const kman = serve(t, home);
  const api = await administered(kman);
  const { signing_secret } = json<{ signing_secret: string }>(await api("POST", "/channels", { name: "pager", kind: "webhook", url: sink.url("/hook") }));
  await sink.waitCount(1); // first alert (alert_channel.create) is now held open in flight

  json(await api("POST", "/keys/YTdcQ8Sv/disable"));
  assert.equal(sink.count("key.disable"), 0);
  kman.child.kill("SIGKILL");
  await kman.exited;
  sink.release();
  assert.equal(sink.count("key.disable"), 0);

  const pending = inDB(home, (db) => db.prepare("SELECT kind, delivered_at, failed_at FROM alert_outbox ORDER BY id").all() as { kind: string; delivered_at: number | null; failed_at: number | null }[]);
  assert.equal(pending.length, 2);
  assert.ok(pending.every((row) => row.delivered_at === null && row.failed_at === null));

  sink.setMode(200);
  const restarted = serve(t, home);
  await sink.waitFor(["key.disable"]);
  await later(300);
  assert.equal(sink.count("key.disable"), 1);
  assert.ok(sink.count("alert_channel.create") <= 2, `alert_channel.create arrived ${sink.count("alert_channel.create")} times`);
  for (const req of sink.received) verifyWebhook(req, signing_secret);
  await restarted.stop();
});

test("a hung channel delays neither healthy channels, control-thread API calls nor shutdown", { timeout: 30_000 }, async (t) => {
  const hung = await startReceiver(t, "hang");
  const ok = await startReceiver(t, 200);
  const home = withTZ(install(t, "v0.4.0.db"));
  const kman = serve(t, home);
  const api = await administered(kman);
  json(await api("POST", "/channels", { name: "hung", kind: "webhook", url: hung.url("/hung") }));
  const { signing_secret } = json<{ signing_secret: string }>(await api("POST", "/channels", { name: "ok", kind: "webhook", url: ok.url("/ok") }));
  await hung.waitCount(1);

  const started = performance.now();
  const [, whoami, channels, created] = await Promise.all([
    api("POST", "/keys/YTdcQ8Sv/disable"),
    api("GET", "/whoami"),
    api("GET", "/channels"),
    api("POST", "/keys", { upstream: "openai", name: "during-hang" }),
  ]);
  const apiMs = performance.now() - started;
  assert.deepEqual([whoami.status, channels.status, created.status], [200, 200, 201]);
  assert.ok(apiMs < 2000, `admin API took ${apiMs} ms while a channel was hung`);

  const disabled = await ok.waitFor(["key.disable"]);
  assert.ok(disabled.at - started < 5000, `healthy alert took ${disabled.at - started} ms`);
  verifyWebhook(disabled, signing_secret);

  if (process.platform !== "win32") {
    const stopStart = performance.now();
    assert.equal(await kman.stop(), 0);
    assert.ok(performance.now() - stopStart < 5000, "shutdown waited on the hung channel");
  } else {
    await kman.stop();
  }
});

test("nothing touches the network before a channel exists, and proxy env vars and redirects cannot exfiltrate alerts", async (t) => {
  const trap = await startReceiver(t, 200);
  const redir = await startReceiver(t, "redirect", trap.url("/stolen"));
  const upPort = await startUpstream(t);
  const proxyURL = trap.url();
  const base = install(t, "v0.4.0.db");
  const home: Install = withTZ({
    ...base,
    env: { ...base.env, HTTP_PROXY: proxyURL, HTTPS_PROXY: proxyURL, http_proxy: proxyURL, https_proxy: proxyURL, ALL_PROXY: proxyURL },
  });
  const [secret] = adoptOpenAI(home, { host: "127.0.0.1", port: upPort, tls: false }, "{}");
  const keyId = (parse(secret) as { id: string }).id;
  const kman = serve(t, home);
  const [proxy, api] = [await kman.address("proxy"), await administered(kman)];

  json(await api("PATCH", "/settings", { soft_budget_defaults: [50, 80, 100] }));
  json(await api("POST", `/keys/${keyId}/disable`));
  await request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${secret}` } });
  json(await api("POST", `/keys/${keyId}/enable`));
  await request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body: "{}" });
  await later(200);
  assert.equal(trap.received.length, 0, "contacted proxy trap with no channel configured");

  json(await api("POST", "/channels", { name: "redir", kind: "webhook", url: redir.url("/hook") }));
  const tested = json<{ channel: string; ok: boolean; error?: string }>(await api("POST", "/channels/redir/test"));
  assert.equal(tested.channel, "redir");
  assert.equal(tested.ok, false);
  assert.ok(tested.error?.includes("302"), tested.error);
  await later(200);
  assert.equal(trap.received.length, 0, "followed a redirect or used a proxy env var");
  await kman.stop();
});

test("channel secrets are sealed, open at start, stay compatible with Go, and marked values never leak", { timeout: 30_000 }, async (t) => {
  const marks = {
    slackToken: "MARKED-SLACK-TOKEN",
    hookPath: "MARKED-HOOK-PATH",
    hookQuery: "MARKED-HOOK-QUERY",
    cred: "MARKED-CRED",
    body: "MARKED-BODY",
    header: "MARKED-HEADER",
    ua: "MARKED-UA",
    reqPath: "MARKED-REQ-PATH",
  };
  const slack = await startReceiver(t, 200);
  const hook = await startReceiver(t, 200);
  const upPort = await startUpstream(t);
  const replies: string[] = [];

  const home = withTZ(install(t, "v0.4.0.db"));
  adoptOpenAI(home, { host: "127.0.0.1", port: upPort, tls: false }, "{}");
  let kman = serve(t, home);
  const api: Api = await administered(kman);
  const { secret: bearer } = json<{ secret: string }>(await api("POST", "/admin-tokens", { name: "runner" }));
  const runApi = async (addr: string, method: string, p: string, body?: unknown) => {
    const r = await request(addr, `/admin/v1${p}`, { method, headers: { Authorization: `Bearer ${bearer}` }, body });
    replies.push(r.body);
    return r;
  };
  let addr = await kman.address("admin");
  json(await runApi(addr, "POST", "/credentials", { upstream: "openai", name: "marked-cred", secret: marks.cred }));
  const app = json<{ key: { id: string }; secret: string }>(await runApi(addr, "POST", "/keys", { upstream: "openai", credential: "marked-cred", name: "marked-key" }));
  json(await runApi(addr, "POST", "/channels", { name: "slack", kind: "slack", url: slack.url(`/services/${marks.slackToken}`), min_severity: "low" }));
  const hookCreated = json<{ channel: { id: string }; signing_secret: string }>(await runApi(addr, "POST", "/channels", { name: "hook", kind: "webhook", url: hook.url(`/hooks/${marks.hookPath}?token=${marks.hookQuery}`), min_severity: "low" }));
  await hook.waitFor(["alert_channel.create"]);
  await kman.stop();

  // Optional Go <-> Node cross-open check for sealed alert channels.
  if (go) {
    const goProc = serve(t, home, [], go);
    const goAddr = await goProc.address("admin");
    assert.equal(json<{ ok: boolean }>(await runApi(goAddr, "POST", "/channels/hook/test")).ok, true);
    await goProc.stop();
  }

  // Corrupt copy must refuse to start, naming the channel id and leaking no secret.
  inDB(home, (db) => db.exec("PRAGMA wal_checkpoint(TRUNCATE)"));
  const corrupt = withTZ(install(t, "v0.4.0.db"));
  write(corrupt.data, "kman.db", fs.readFileSync(path.join(home.data, "kman.db")));
  inDB(corrupt, (db) => db.prepare("UPDATE alert_channels SET config_ciphertext = randomblob(length(config_ciphertext)) WHERE id = ?").run(hookCreated.channel.id));
  const failed = await run(exe, ["serve", "--config-dir", corrupt.config], { env: cleanEnv(corrupt.env) });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, new RegExp(`load secret ${hookCreated.channel.id}:`));
  for (const leak of [marks.hookPath, marks.hookQuery, hookCreated.signing_secret, marks.cred]) assert.ok(!failed.stderr.includes(leak));

  // Restart Node on home and trigger every alert path.
  kman = serve(t, home);
  const [proxy2, admin2] = [await kman.address("proxy"), await kman.address("admin")];
  addr = admin2;
  json(await runApi(addr, "POST", `/keys/${app.key.id}/disable`));
  await request(proxy2, `/v1/${marks.reqPath}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${app.secret}`, "User-Agent": `curl/8 (${marks.ua})`, "X-Custom": marks.header },
    body: marks.body,
  });
  json(await runApi(addr, "POST", `/keys/${app.key.id}/enable`));
  await request(proxy2, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${app.secret}` }, body: marks.body });
  assert.equal(json<{ ok: boolean }>(await runApi(addr, "POST", "/channels/hook/test")).ok, true);
  hook.setMode(404);
  assert.equal(json<{ ok: boolean }>(await runApi(addr, "POST", "/channels/hook/test")).ok, false);
  hook.setMode(200);
  await slack.waitFor(["Key disabled"]);
  await slack.waitFor(["A disabled key was used"]);
  await slack.waitFor(["refused kman's credential"]);
  await hook.waitFor(["credential_refused"]);
  json(await runApi(addr, "GET", "/channels"));
  json(await runApi(addr, "DELETE", "/channels/hook"));
  await hook.waitFor(["This alert channel is being removed"]);
  await slack.waitFor(["Alert channel removed"]);
  const auditBody = (await runApi(addr, "GET", "/audit?limit=1000")).body;

  const dbFiles = fs.readdirSync(home.data).filter((name) => name.startsWith("kman.db")).map((name) => fs.readFileSync(path.join(home.data, name), "latin1")).join("\n");
  const listBody = (await runApi(addr, "GET", "/channels")).body;
  const allAlerts = [...slack.received, ...hook.received].map((r) => `${r.body}\n${JSON.stringify(r.headers)}`).join("\n");
  await kman.stop();

  const neverInAny = [marks.slackToken, marks.hookPath, marks.hookQuery, marks.cred, marks.body, marks.header, marks.ua, app.secret, hookCreated.signing_secret];
  const repliesExceptCreate = replies.filter((body) => !body.includes(hookCreated.signing_secret) && !body.includes(app.secret)).join("\n");
  for (const leak of neverInAny) {
    assert.ok(!kman.log.includes(leak), `log leaked ${leak}`);
    assert.ok(!allAlerts.includes(leak), `alerts leaked ${leak}`);
    assert.ok(!repliesExceptCreate.includes(leak), `API reply leaked ${leak}`);
    assert.ok(!listBody.includes(leak), `listChannels leaked ${leak}`);
    assert.ok(!auditBody.includes(leak), `audit leaked ${leak}`);
    assert.ok(!dbFiles.includes(leak), `db leaked ${leak}`);
  }
  assert.ok(!allAlerts.includes(marks.reqPath), "alert leaked request path");
  assert.ok(!kman.log.includes(marks.reqPath), "log leaked request path");
  assert.ok(!listBody.includes(marks.reqPath), "listChannels leaked request path");
  for (const req of hook.received) if (!req.uri.includes(marks.hookPath)) assert.fail(`unexpected webhook uri: ${req.uri}`);
});

function normalizeValue(text: string): string {
  const names = new Map<string, string>();
  const name = (kind: string) => (v: string) => names.get(v) ?? (names.set(v, `<${kind} ${names.size}>`), names.get(v)!);
  const started = Date.now() - 600_000;
  return text
    .replace(/\b(?:kma|kmn)_\w{40,}/g, name("secret"))
    .replace(/\bkmwhsec_[0-9a-f]{64}\b/g, name("whsec"))
    .replace(/\b(?:up|cr|ch|ds|st)_[0-9A-Za-z]{12}\b/g, name("id"))
    .replace(/"revision":"[0-9a-f]{16}"/g, '"revision":"<rev>"')
    .replace(/"(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))"/g, (all, at: string) => (Date.parse(at) >= started ? '"<time>"' : all))
    .replace(/Expires: \d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "Expires: <expiry>")
    .replace(/127\.0\.0\.1:\d+/g, "<address>");
}

function normalizeList(items: unknown[]): unknown[] {
  const seen = new Map<string, string>();
  const tag = (kind: string) => (v: string) => seen.get(v) ?? (seen.set(v, `<${kind} ${seen.size}>`), seen.get(v)!);
  const started = Date.now() - 600_000;
  const scrub = (text: string) =>
    text
      .replace(/\b(?:kma|kmn)_\w{40,}/g, tag("secret"))
      .replace(/\bkmwhsec_[0-9a-f]{64}\b/g, tag("whsec"))
      .replace(/\b(?:up|cr|ch|ds|st)_[0-9A-Za-z]{12}\b/g, tag("id"))
      .replace(/(?<="key_id":")[0-9A-Za-z]{8}(?=")/g, tag("key"))
      .replace(/(?<="id":")[0-9A-Za-z]{8}(?=")/g, tag("key"))
      .replace(/(?<=\\"id\\":\\")[0-9A-Za-z]{8}(?=\\")/g, tag("key"))
      .replace(/(?<="target_id":")[0-9A-Za-z]{8}(?=")/g, tag("key"))
      .replace(/(?<=\bkey )[0-9A-Za-z]{8}\b/g, tag("key"))
      .replace(/(?<=Request by key: )[0-9A-Za-z]{8}\b/g, tag("key"))
      .replace(/(?<="value":")[0-9A-Za-z]{8}(?=")/g, tag("key"))
      .replace(/(?<=\/keys\/)[0-9A-Za-z]{8}\b/g, tag("key"))
      .replace(/\([0-9A-Za-z]{8}\)/g, (m) => `(${tag("key")(m.slice(1, -1))})`)
      .replace(/(?<="revision":")[0-9a-f]{16}(?=")/g, tag("rev"))
      .replace(/"(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))"/g, (all, at: string) => (Date.parse(at) >= started ? '"<time>"' : all))
      .replace(/Expires: \d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "Expires: <expiry>")
      .replace(/127\.0\.0\.1:\d+/g, "<address>");
  return JSON.parse(scrub(JSON.stringify(items))) as unknown[];
}

test("the Go kman sends the same Slack messages, signed webhooks, channel answers and audit log", { timeout: 60_000, skip: !go && "set KMAN_GO_BIN to kman built from cmd/kman" }, async (t) => {
  const upPort = await startUpstream(t);
  const now = Date.now();
  const labels = spendLabels("UTC")(now);
  const proj = projectionFrom(labels.day);
  const baseHome = withTZ(install(t, "v0.4.0.db"));
  const [dailySecret, projSecret, expSecret] = adoptOpenAI(
    baseHome,
    { host: "127.0.0.1", port: upPort, tls: false },
    `{"daily_cap_micro":10000000}`,
    `{"monthly_cap_micro":100000000,"soft_budget_percents":[95]}`,
    `{}`,
  );
  const [dailyId, projId, expId] = [dailySecret, projSecret, expSecret].map((s) => (parse(s) as { id: string }).id);
  const inMonth = proj.recentDays.filter((d) => d.startsWith(labels.month)).length;
  const expectProjection = proj.daysLeft > 0 && inMonth > 0;
  // Choose a round daily dollar amount where inMonth * daily < $100 and (inMonth + daysLeft) * daily > $100.
  const perDay = expectProjection
    ? BigInt(Math.floor((95_000_000 / inMonth) / 1_000_000)) * 1_000_000n
    : 1_000_000n;
  inDB(baseHome, (db) => {
    db.prepare(`UPDATE virtual_keys SET expires_at = ? WHERE status = 'active'`).run(now + 180 * day);
    db.prepare(`UPDATE virtual_keys SET created_at = ?, expires_at = ? WHERE key_id = ?`).run(now - 30 * day, now + 12 * hour, expId);
    db.prepare(`INSERT INTO settings (key, value_json, updated_at, generation) VALUES ('trusted_proxies', '["127.0.0.1"]', ?, 1) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`).run(now);
    db.prepare(`INSERT INTO settings (key, value_json, updated_at, generation) VALUES ('spend_timezone', '"UTC"', ?, 1) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`).run(now);
    const add = db.prepare(`INSERT INTO spend_daily (key_id, day, cost_micro, estimated_micro, requests, unmetered_requests) VALUES (?, ?, ?, 0, 1, 0)`);
    add.run(dailyId, labels.day, 8_500_000n);
    if (expectProjection) for (const d of proj.recentDays) add.run(projId, d, perDay);
  });
  const baseDB = fs.readFileSync(path.join(baseHome.data, "kman.db"));

  const runSide = async (file: string) => {
    const home = withTZ(install(t, "v0.4.0.db"));
    write(home.data, "kman.db", baseDB);
    const [slack, hookMed, hookHigh] = await Promise.all([startReceiver(t, 200), startReceiver(t, 200), startReceiver(t, 200)]);
    let kman = serve(t, home, [], file);
    const firstApi = await administered(kman);
    const { secret: token } = json<{ secret: string }>(await firstApi("POST", "/admin-tokens", { name: "cmp" }));
    const ask = async (addr: string, method: string, p: string, body?: unknown): Promise<Reply> =>
      request(addr, `/admin/v1${p}`, { method, headers: { Authorization: `Bearer ${token}` }, body });
    const drained = async (): Promise<Reply> => {
      const deadline = performance.now() + 10_000;
      for (;;) {
        const reply = await ask(addr, "GET", "/channels");
        const { channels } = json<{ channels: { pending?: number }[] }>(reply);
        if (channels.every((c) => !c.pending)) return reply;
        assert.ok(performance.now() < deadline, `outbox did not drain: ${reply.body}`);
        await later(25);
      }
    };

    let addr = await kman.address("admin");
    json(await ask(addr, "POST", "/channels", { name: "slack", kind: "slack", url: slack.url("/s"), min_severity: "low" }));
    await slack.waitCount(1);
    const medSecret = json<{ signing_secret: string }>(await ask(addr, "POST", "/channels", { name: "hook-med", kind: "webhook", url: hookMed.url("/m"), min_severity: "medium" })).signing_secret;
    await slack.waitCount(2);
    await hookMed.waitCount(1);
    const highSecret = json<{ signing_secret: string }>(await ask(addr, "POST", "/channels", { name: "hook-high", kind: "webhook", url: hookHigh.url("/h"), min_severity: "high", lifecycle_alerts: false })).signing_secret;
    await slack.waitCount(3);
    await hookMed.waitCount(2);
    await hookHigh.waitCount(1);
    await drained();
    await kman.stop();

    // Restart so startup watch runs immediately for daily budget, projection, and expiry.
    kman = serve(t, home, [], file);
    const proxy = await kman.address("proxy");
    addr = await kman.address("admin");
    const startupCount = 2 + (expectProjection ? 1 : 0);
    await slack.waitCount(3 + startupCount);
    await hookMed.waitCount(2 + startupCount);
    await later(150);
    assert.equal(hookHigh.received.length, 1);

    const step = async (method: string, p: string, body: unknown, ds: number, dm: number, dh: number) => {
      const [s, m, h] = [slack.received.length + ds, hookMed.received.length + dm, hookHigh.received.length + dh];
      const r = await ask(addr, method, p, body);
      await Promise.all([slack.waitCount(s), hookMed.waitCount(m), hookHigh.waitCount(h)]);
      return r;
    };
    const created = json<{ key: { id: string }; secret: string }>(await step("POST", "/keys", { upstream: "openai", name: "cmp-app" }, 1, 0, 0));
    await step("PATCH", `/keys/${created.key.id}`, { note: "changed" }, 1, 0, 0);
    await step("POST", `/keys/${created.key.id}/disable`, undefined, 1, 1, 0);
    await step("POST", `/keys/${created.key.id}/enable`, undefined, 1, 1, 0);
    await step("POST", `/keys/${created.key.id}/disable`, undefined, 1, 1, 0);
    await request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${created.secret}`, "X-Forwarded-For": "203.0.113.5", "User-Agent": "curl/8.0" } });
    await request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${created.secret}`, "X-Forwarded-For": "203.0.113.5", "User-Agent": "curl/8.0" } });
    await Promise.all([slack.waitCount(slack.received.length), hookMed.waitCount(hookMed.received.length), hookHigh.waitCount(hookHigh.received.length)]);
    await slack.waitFor(["A disabled key was used"]);
    await hookMed.waitFor(["disabled_key"]);
    await hookHigh.waitFor(["disabled_key"]);
    const rotated = json<{ secret: string }>(await step("POST", `/keys/${created.key.id}/rotate`, { grace_seconds: 60 }, 1, 1, 0));
    await step("POST", `/keys/${created.key.id}/enable`, undefined, 1, 1, 0);
    await request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${rotated.secret}` }, body: "{}" });
    await request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${rotated.secret}` }, body: "{}" });
    await slack.waitFor(["refused kman's credential"]);
    await hookMed.waitFor(["credential_refused"]);
    await step("POST", `/keys/${created.key.id}/revoke`, undefined, 1, 1, 1);
    await step("PATCH", "/settings", { soft_budget_defaults: [40, 80, 100] }, 1, 0, 0);

    const testOK = await step("POST", "/channels/hook-med/test", undefined, 0, 1, 0);
    hookMed.setMode(404);
    const testFail = await step("POST", "/channels/hook-med/test", undefined, 0, 1, 0);
    hookMed.setMode(200);
    const listed = await drained();
    const removed = await step("DELETE", "/channels/hook-med", undefined, 1, 1, 1);
    await later(150);
    const audit = await ask(addr, "GET", "/audit?limit=1000");
    await kman.stop();

    for (const r of hookMed.received) verifyWebhook(r, medSecret);
    for (const r of hookHigh.received) verifyWebhook(r, highSecret);

    // Sort only the startup watch alerts inside each sink, since key order is tested separately.
    const parseBodies = (items: Received[]) => items.map(({ body }) => JSON.parse(body) as Record<string, unknown>);
    const sortStartup = (list: Record<string, unknown>[], offset: number) => [
      ...list.slice(0, offset),
      ...list.slice(offset, offset + startupCount).toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      ...list.slice(offset + startupCount),
    ];
    return {
      slack: sortStartup(parseBodies(slack.received), 3),
      hookMed: sortStartup(parseBodies(hookMed.received), 2),
      hookHigh: parseBodies(hookHigh.received),
      api: [testOK, testFail, listed, removed, audit].map(({ status, body }) => [status, JSON.parse(normalizeValue(body))]),
    };
  };

  const [ours, theirs] = await Promise.all([runSide(exe), runSide(go!)]);
  assert.deepEqual(normalizeList(ours.slack), normalizeList(theirs.slack));
  assert.deepEqual(normalizeList(ours.hookMed), normalizeList(theirs.hookMed));
  assert.deepEqual(normalizeList(ours.hookHigh), normalizeList(theirs.hookHigh));
  assert.deepEqual(normalizeList(ours.api), normalizeList(theirs.api));
});
});
