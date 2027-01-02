// Canaries and incidents through the built executable, from outside, including crash durability and Go comparisons.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test, type TestContext } from "node:test";
import { administered, adminToken, json, request, type Api, type Reply } from "../../testing/dashboard.ts";
import { install, serve, type Install } from "../../testing/install.ts";
import { exe } from "../../testing/kman.ts";

const apiAt = (address: string, token: string): Api => (method, p, body) =>
  request(address, `/admin/v1${p}`, { method, headers: { Authorization: `Bearer ${token}` }, body });

const go = process.env["KMAN_GO_BIN"];
const day = 24 * 60 * 60 * 1000;

const withTZ = (home: Install): Install => ({ ...home, env: { ...home.env, ...(process.env["TZ"] ? { TZ: process.env["TZ"] } : {}) } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Received = { body: string; at: number };

async function startSink(t: TestContext, initialStatus = 200) {
  const received: Received[] = [];
  let status = initialStatus;
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => (body += chunk)).on("end", () => {
      received.push({ body, at: performance.now() });
      res.writeHead(status, { "Content-Type": "application/json" }).end("{}");
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/hook/SECRET-TOKEN`,
    received,
    setStatus(next: number) { status = next; },
    count: (...parts: string[]) => received.filter(({ body }) => parts.every((p) => body.includes(p))).length,
    async waitFor(parts: string[], timeoutMs = 10_000): Promise<Received> {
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
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    req.resume().on("end", () => res.end("ok"));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return { port: (server.address() as AddressInfo).port, get hits() { return hits; } };
}

describe("canaries", { concurrency: 2 }, () => {
test("canaries never forward, ignore wrong secrets, honour ignore lists and ignore known sources", async (t) => {
  const upstream = await startUpstream(t);
  const sink = await startSink(t, 200);
  const home = withTZ(install(t, "v0.4.0.db"));
  const kman = serve(t, home);
  const [proxy, adminAddr] = [await kman.address("proxy"), await kman.address("admin")];
  const token = await adminToken(kman, adminAddr);
  const api = apiAt(adminAddr, token);
  json(await api("POST", "/upstreams", { name: "local", preset: "openai", host: "127.0.0.1", port: upstream.port, tls: false }));
  json(await api("POST", "/credentials", { name: "main", upstream: "local", secret: "sk-real-0123456789" }));
  json(await api("POST", "/channels", { name: "pager", kind: "webhook", url: sink.url, min_severity: "low" }));

  const created = json<{ canary: { id: string }; secret: string; snippet: string }>(
    await api("POST", "/canaries", { name: "decoy", planted: "deploy repo .env", format: "shell", var: "ANTHROPIC_API_KEY", base_url: `http://${proxy}`, ignore: ["127.0.0.1"] }),
  );
  assert.equal(created.snippet, `export ANTHROPIC_BASE_URL='http://${proxy}'\nexport ANTHROPIC_API_KEY=${created.secret}\n`);
  const use = (token: string) => request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${token}`, "User-Agent": "curl/8.5.0" }, body: "{}" });

  // Wrong secret naming the canary's key ID raises nothing and records no unproven place.
  const wrongSecret = `kmn_${created.canary.id}_${"A".repeat(43)}`;
  assert.equal((await use(wrongSecret)).status, 401);
  // Ignored address records an event (after periodic save) without firing or alerting.
  const ignoredReply = await use(created.secret);
  assert.equal(ignoredReply.status, 401);
  assert.equal(ignoredReply.headers["x-kman-error"], "invalid_key");
  assert.equal(upstream.hits, 0);

  const deadline = performance.now() + 10_000;
  for (;;) {
    const events = json<{ events: { refusal_code: string }[] }>(await api("GET", `/events?key=${created.canary.id}&kind=refused`));
    if (events.events.some((e) => e.refusal_code === "invalid_key")) break;
    assert.ok(performance.now() < deadline, "ignored canary use left no event");
    await sleep(100);
  }
  assert.equal(json<{ state: string; fires: number }>(await api("GET", `/canaries/${created.canary.id}`)).fires, 0);
  assert.equal(sink.count('"kind":"canary"'), 0);

  // Stop, insert known sources covering everything (global and canary-scoped), restart, remove ignore list, and verify canary still fires.
  assert.equal(await kman.stop(), 0);
  const db = new DatabaseSync(path.join(home.data, "kman.db"));
  db.exec(`
    INSERT INTO known_sources (scope, kind, value, label, created_by, created_at, generation) VALUES
      ('', 'cidr', '127.0.0.0/8', 'loopback', 'owner', ${Date.now()}, 1),
      ('${created.canary.id}', 'client', 'curl/8', 'scanner', 'owner', ${Date.now()}, 1);
  `);
  db.close();
  const restarted = serve(t, home);
  const [proxy2, adminAddr2] = [await restarted.address("proxy"), await restarted.address("admin")];
  const api2 = apiAt(adminAddr2, token);
  json(await api2("PATCH", `/canaries/${created.canary.id}`, { ignore: [] }));
  const hit = await request(proxy2, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${created.secret}`, "User-Agent": "curl/8.5.0" }, body: "{}" });
  assert.equal(hit.status, 401);
  assert.equal(upstream.hits, 0);
  const alert = await sink.waitFor(['"kind":"canary"', created.canary.id, '"incident_id":1']);
  assert.ok(!alert.body.includes(created.secret));
  assert.equal(json<{ state: string; fires: number }>(await api2("GET", `/canaries/${created.canary.id}`)).state, "fired");
  assert.equal(await restarted.stop(), 0);
});

test("canary use, detection, incident and alert commit together before the 4.9 s writer and survive SIGKILL", async (t) => {
  const sink = await startSink(t, 503);
  const home = withTZ(install(t, "v0.4.0.db"));
  const kman = serve(t, home);
  const [proxy, adminAddr] = [await kman.address("proxy"), await kman.address("admin")];
  const token = await adminToken(kman, adminAddr);
  const api = apiAt(adminAddr, token);
  json(await api("POST", "/channels", { name: "pager", kind: "webhook", url: sink.url, min_severity: "low" }));
  const created = json<{ canary: { id: string }; secret: string }>(await api("POST", "/canaries", { name: "tripwire", planted: "prod .env" }));

  // Immediately fire and wait for incident opened log BEFORE the 4.9 s event writer.
  const started = performance.now();
  const res = await request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${created.secret}`, "User-Agent": "curl/8.5.0" }, body: "{}" });
  assert.equal(res.status, 401);
  const logDeadline = performance.now() + 3000;
  while (!/msg="incident opened" id=1 severity=critical rule=canary key=tripwire dashboard=\/ui\/incidents\/1/.test(kman.log)) {
    assert.ok(performance.now() < logDeadline, `incident opened log missing (elapsed ${performance.now() - started} ms):\n${kman.log}`);
    await sleep(20);
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 3000, `canary commit took ${elapsed} ms; expected well before the 4.9 s event writer`);

  // Crash immediately before the periodic event writer flushes.
  kman.child.kill("SIGKILL");
  await kman.exited;

  // Discard any pre-crash 503 delivery attempt so we assert strictly on post-restart delivery.
  sink.received.length = 0;

  // Restart with the receiver healthy and confirm canary state, incident, detection, audit and queued alert all survived.
  sink.setStatus(200);
  const after = serve(t, home);
  const api2 = apiAt(await after.address("admin"), token);
  const canary = json<{ state: string; fires: number; last_use?: { address_withheld?: boolean; client?: string } }>(await api2("GET", `/canaries/${created.canary.id}`));
  assert.deepEqual([canary.state, canary.fires, canary.last_use?.address_withheld, canary.last_use?.client], ["fired", 1, true, "curl/8"]);
  const inc = json<{ id: number; state: string; severity: string; rules: string[]; detection_count: number; detections: { rule: string }[]; actions: { action: string; actor: string }[] }>(
    await api2("GET", "/incidents/1"),
  );
  assert.deepEqual([inc.id, inc.state, inc.severity, inc.rules, inc.detection_count], [1, "open", "critical", ["canary"], 1]);
  assert.equal(inc.detections[0].rule, "canary");
  assert.ok(inc.actions.some((a) => a.action === "incident.open" && a.actor === "system:detect"));

  const delivered = await sink.waitFor(['"kind":"canary"', created.canary.id, '"incident_id":1'], 15_000);
  assert.ok(!delivered.body.includes(created.secret));
  assert.equal(sink.count('"kind":"canary"'), 1);
  assert.equal(await after.stop(), 0);
});

test("startup expiry sweep expires only unacknowledged non-critical incidents quiet for seven days without alerting", async (t) => {
  const sink = await startSink(t, 200);
  const home = withTZ(install(t, "v0.4.0.db"));
  const old = Date.now() - 8 * day;
  const db = new DatabaseSync(path.join(home.data, "kman.db"));
  db.exec(`
    INSERT INTO virtual_keys (key_id, name, kind, status, policy_version, created_at, generation) VALUES ('canary01', 'trap', 'canary', 'active', 1, ${old}, 1);
    INSERT INTO canaries (key_id, planted, armed_at) VALUES ('canary01', 'wiki', ${old});
    INSERT INTO incidents (id, key_id, state, severity, rules_json, detection_count, opened_at, last_fired_at, acknowledged_at, acknowledged_by, generation) VALUES
      (1, 'lrkG3iXP', 'open', 'high', '["new_country"]', 1, ${old}, ${old}, NULL, NULL, 1),
      (2, 'YTdcQ8Sv', 'acknowledged', 'high', '["new_country"]', 1, ${old}, ${old}, ${old}, 'owner', 1),
      (3, 'canary01', 'open', 'critical', '["canary"]', 1, ${old}, ${old}, NULL, NULL, 1);
  `);
  db.close();

  const kman = serve(t, home);
  const api = await administered(kman);
  json(await api("POST", "/channels", { name: "pager", kind: "webhook", url: sink.url, min_severity: "low" }));
  const deadline = performance.now() + 5000;
  for (;;) {
    const first = json<{ state: string; resolution?: string; resolved_by?: string }>(await api("GET", "/incidents/1"));
    if (first.state === "resolved") {
      assert.deepEqual([first.resolution, first.resolved_by], ["expired", "system:detect"]);
      break;
    }
    assert.ok(performance.now() < deadline, "incident 1 did not expire on startup");
    await sleep(50);
  }
  assert.equal(json<{ state: string }>(await api("GET", "/incidents/2")).state, "acknowledged");
  assert.equal(json<{ state: string }>(await api("GET", "/incidents/3")).state, "open");
  const detail = json<{ actions: { action: string; actor: string }[] }>(await api("GET", "/incidents/1"));
  assert.ok(detail.actions.some((a) => a.action === "incident.expire" && a.actor === "system:detect"));
  assert.equal(sink.count('"incident.expire"'), 0);
  assert.equal(sink.count('"kind":"incident"'), 0);
  assert.equal(await kman.stop(), 0);
});

function normalizeLifecycle(replies: [string, Reply][]): unknown[] {
  const names = new Map<string, string>();
  const name = (kind: string) => (text: string) => names.get(text) ?? (names.set(text, `<${kind} ${names.size}>`), names.get(text)!);
  const started = new Date(Date.now() - 600_000).toISOString().slice(0, 10);
  return replies.map(([what, { status, body }]) => {
    const text = body
      .replace(/\b(?:kma|kmn)_\w{40,}/g, name("secret"))
      .replace(/(?<="(?:id|key_id|target_id)":")[0-9A-Za-z]{8}(?=")/g, name("key"))
      .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, (at) => (at.slice(1, 11) >= started ? '"<time>"' : at))
      .replace(/127\.0\.0\.1:\d+/g, "<address>");
    return [what, status, JSON.parse(text)];
  });
}

test("canary and incident lifecycle matches the Go kman", { skip: !go && "set KMAN_GO_BIN to kman built from cmd/kman" }, async (t) => {
  const [ours, theirs] = await Promise.all(
    [exe, go].map(async (file) => {
      const home = withTZ(install(t, "v0.4.0.db"));
      const kman = serve(t, home, [], file);
      const [proxy, adminAddr] = [await kman.address("proxy"), await kman.address("admin")];
  const token = await adminToken(kman, adminAddr);
  const api = apiAt(adminAddr, token);
      const created = json<{ canary: { id: string }; secret: string }>(await api("POST", "/canaries", { name: "decoy", planted: "the wiki", format: "ci" }));
      const use = await request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${created.secret}`, "User-Agent": "curl/8.5.0" }, body: "{}" });
      assert.equal(use.status, 401);
      const deadline = performance.now() + 10_000;
      for (;;) {
        const list = json<{ incidents: { id: number }[] }>(await api("GET", "/incidents?open=true"));
        if (list.incidents.length === 1) break;
        assert.ok(performance.now() < deadline, "canary did not open an incident");
        await sleep(50);
      }
      const replies: [string, Reply][] = [
        ["get canary", await api("GET", `/canaries/${created.canary.id}`)],
        ["patch canary", await api("PATCH", `/canaries/${created.canary.id}`, { planted: "shared drive", tags: ["sec"] })],
        ["reset canary", await api("POST", `/canaries/${created.canary.id}/reset`)],
        ["get incident", await api("GET", "/incidents/1")],
        ["ack incident", await api("POST", "/incidents/1/acknowledge")],
        ["ack again", await api("POST", "/incidents/1/acknowledge")],
        ["resolve fp", await api("POST", "/incidents/1/resolve", { as: "false-positive" })],
        ["resolve conflict", await api("POST", "/incidents/1/resolve", { as: "confirmed" })],
      ];
      assert.equal(await kman.stop(), 0);
      return normalizeLifecycle(replies);
    }),
  );
  for (const [i, reply] of ours.entries()) assert.deepEqual(reply, theirs[i]);
});
});
