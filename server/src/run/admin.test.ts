// The admin side of the built executable, from outside.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { administered, adminToken, json, request, type Reply } from "../../testing/dashboard.ts";
import { install, serve, type Install } from "../../testing/install.ts";
import { exe } from "../../testing/kman.ts";

async function upstream(t: TestContext) {
  const seen: (string | undefined)[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume().on("end", () => res.end("ok"));
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return { seen, port: (server.address() as AddressInfo).port };
}

test("an upstream, its credential and a key are made over the admin API, and each change holds from the next request", async (t) => {
  const { seen, port } = await upstream(t);
  const kman = serve(t, install(t, "v0.4.0.db"));
  const [proxy, api] = [await kman.address("proxy"), await administered(kman)];
  const real = "sk-real-secret-0123456789";
  json(await api("POST", "/upstreams", { name: "local", preset: "openai", host: "127.0.0.1", port, tls: false }));
  json(await api("POST", "/credentials", { name: "main", upstream: "local", secret: real }));
  const { key, secret, proxy_url } = json<{ key: { id: string }; secret: string; proxy_url: string }>(await api("POST", "/keys", { upstream: "local", name: "app" }));
  assert.equal(proxy_url, `http://${proxy}`);
  const use = async (more: http.OutgoingHttpHeaders = {}) => {
    const reply = await request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${secret}`, ...more } });
    return reply.status === 200 ? 200 : [reply.status, reply.headers["x-kman-error"]];
  };
  assert.deepEqual([await use(), seen], [200, [`Bearer ${real}`]]);

  // Many changes, each of which the very next request obeys.
  for (let i = 0; i < 20; i++) {
    json(await api("PATCH", `/keys/${key.id}`, { policy: { allowed_paths: [i % 2 === 0 ? "GET /v1/files" : "GET /v1/models"] } }));
    assert.deepEqual(await use(), i % 2 === 0 ? [403, "path_not_allowed"] : 200);
  }
  json(await api("PATCH", `/keys/${key.id}`, { policy: { allowed_cidrs: ["192.0.2.0/24"] } }));
  const from = { "X-Forwarded-For": "192.0.2.1" };
  assert.deepEqual(await use(from), [403, "address_not_allowed"]);
  json(await api("PATCH", "/settings", { trusted_proxies: ["127.0.0.1"] }));
  assert.equal(await use(from), 200);

  const audit = json<{ entries: { actor: string; action: string }[] }>(await api("GET", "/audit?limit=1000")).entries;
  assert.equal(audit.filter(({ actor, action }) => actor === "tester" && action === "key.update").length, 21);
  assert.equal(await kman.stop(), 0);
  for (const leak of [real, secret]) assert.ok(!kman.log.includes(leak) && !JSON.stringify(audit).includes(leak));
});

test("no change is made that the audit log can't record", async (t) => {
  const home = install(t, "v0.4.0.db");
  const db = new DatabaseSync(path.join(home.data, "kman.db"));
  db.exec("CREATE TRIGGER refuse BEFORE INSERT ON audit_log WHEN NEW.action = 'upstream.create' BEGIN SELECT RAISE(ABORT, 'full'); END");
  db.close();
  const api = await administered(serve(t, home));
  const before = (await api("GET", "/upstreams")).body;
  const refused = await api("POST", "/upstreams", { preset: "anthropic", name: "another" });
  assert.deepEqual([refused.status, JSON.parse(refused.body)], [500, { error: { code: "internal", message: "internal error: see the kman serve log" } }]);
  assert.equal((await api("GET", "/upstreams")).body, before);
});

test("over a Unix socket the admin API records no address, and has no dashboard", { skip: process.platform === "win32" && "a socket's path is POSIX here" }, async (t) => {
  const home = install(t, "v0.4.0.db");
  const file = path.join(home.config, "kman.yaml");
  const socketPath = path.join(home.dir, "admin.sock");
  fs.writeFileSync(file, `${fs.readFileSync(file, "utf8").replace(/^admin_listen: .*$/m, `admin_listen: unix:${socketPath}`)}dashboard_listen: 127.0.0.1:0\n`);
  const kman = serve(t, home);
  const secret = await adminToken(kman, await kman.address("dashboard"));
  const overSocket = async (method: string, path: string) => {
    const req = http.request({ socketPath, method, path, headers: { Authorization: `Bearer ${secret}` }, agent: false }).end(method === "POST" ? `{"name":"other"}` : undefined);
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    let text = "";
    for await (const chunk of res.setEncoding("utf8")) text += chunk;
    return { status: res.statusCode!, headers: res.headers, body: text };
  };
  json(await overSocket("POST", "/admin/v1/admin-tokens"));
  const { entries } = json<{ entries: { target_id: string; client_ip?: string }[] }>(await overSocket("GET", "/admin/v1/audit?action=admin_token.create"));
  const from = Object.fromEntries(entries.map(({ target_id, client_ip }) => [target_id, client_ip]));
  assert.deepEqual([from["tester"], "other" in from, from["other"]], ["127.0.0.1", true, undefined]);
  assert.equal((await overSocket("GET", "/ui/api/auth/status")).status, 404);
});

// What differs from one run to the next, by the order it comes in.
function normalized(replies: [string, Reply][]): unknown[] {
  const names = new Map<string, string>();
  const name = (kind: string) => (text: string) => names.get(text) ?? (names.set(text, `<${kind} ${names.size}>`), names.get(text)!);
  const started = new Date(Date.now() - 600_000).toISOString().slice(0, 10);
  return replies.map(([what, { status, headers, body }]) => {
    const text = body
      .replace(/\b(?:kma|kmn)_\w{40,}/g, name("secret"))
      .replace(/\bkmwhsec_[0-9a-f]{64}\b/g, name("secret"))
      .replace(/\b(?:up|cr|ch|ds|st)_[0-9A-Za-z]{12}\b/g, name("id"))
      .replace(/(?<="(?:key_|target_)?id":")[0-9A-Za-z]{8}(?=")/g, name("key"))
      .replace(/(?<="scope":")[0-9A-Za-z]{8}(?=")/g, (id) => names.get(id) ?? id)
      .replace(/(?<=Update key |\/keys\/)[0-9A-Za-z]{8}(?=[ /])/g, (id) => names.get(id) ?? id)
      .replace(/(?<="revision":")[0-9a-f]{16}(?=")/g, name("revision")) // of a new key: what it is made from differs
      .replace(/(?<=depend on it \()[^)]*/, "<keys>")
      .replace(/"\d{4}-\d\d-\d\dT[\d:.]+Z"/g, (at) => (at.slice(1, 11) >= started ? '"<time>"' : at))
      .replace(/127\.0\.0\.1:\d+/g, "<address>")
      .replace(/"age_seconds":\d+/, '"age_seconds":0');
    return [what, status, headers["content-type"], headers["cache-control"], headers["www-authenticate"], JSON.parse(text)];
  });
}

// Two keys' incidents, one of them acknowledged, and a canary's. They are new, as the Go kman expires a quiet one.
function withIncidents({ data }: Install): void {
  const at = Date.now();
  const db = new DatabaseSync(path.join(data, "kman.db"));
  db.exec(`
    INSERT INTO virtual_keys (key_id, name, kind, status, policy_version, created_at, generation) VALUES ('canary01', 'trap', 'canary', 'active', 1, 1767225600000, 1);
    INSERT INTO canaries (key_id, planted, armed_at) VALUES ('canary01', 'the old wiki', 1767225600000);
    INSERT INTO incidents (id, key_id, state, severity, rules_json, detection_count, opened_at, last_fired_at, acknowledged_at, acknowledged_by, generation) VALUES
      (1, 'lrkG3iXP', 'open', 'high', '["new_country","new_client"]', 3, ${at}, ${at}, NULL, NULL, 1),
      (2, 'YTdcQ8Sv', 'acknowledged', 'low', '[]', 1, ${at}, ${at}, ${at}, 'owner', 1),
      (3, 'canary01', 'open', 'critical', '["canary"]', 1, ${at}, ${at}, NULL, NULL, 1),
      (4, '40JcURsP', 'open', 'high', '["new_country","new_client"]', 1, ${at}, ${at}, NULL, NULL, 1);
    INSERT INTO detections (incident_id, key_id, ts, rule, severity, evidence_json) VALUES
      (4, '40JcURsP', ${at}, 'new_country', 'high', '{"address":"203.0.113.7","network":"203.0.113.0/24","country":"DE","asn":3320,"as_org":"Deutsche Telekom AG","client":"curl/8"}');
    INSERT INTO baseline_places (key_id, kind, value, label, first_seen, last_seen, count, blocked) VALUES
      ('40JcURsP', 'network', '198.51.100.0/24', NULL, 1767225600000, 1767225600000, 5, 0);
  `);
  db.close();
}

const go = process.env["KMAN_GO_BIN"];

test("the Go kman answers the admin API the same", { skip: !go && "set KMAN_GO_BIN to kman built from cmd/kman" }, async (t) => {
  const { port: sinkPort } = await upstream(t);
  const hook = `http://127.0.0.1:${sinkPort}/hook/TOKEN`;
  const mine = { preset: "openai", name: "mine" };
  const price = { model: "gpt-5.4", input_micro: 3_000_000, output_micro: 9_000_000, max_output: 2000 };
  const requests: [method: string, path: string, body?: unknown][] = [
    ["GET", "/whoami"], ["GET", "/presets"], ["GET", "/settings"], ["GET", "/upstreams"], ["GET", "/keys"], ["GET", "/admin-tokens"], ["GET", "/channels"], ["GET", "/audit?limit=5"],
    ["POST", "/upstreams", mine], ["POST", "/upstreams", mine], ["POST", "/upstreams", { preset: "nope" }], ["POST", "/upstreams", { ...mine, name: "Bad" }], ["POST", "/upstreams", {}],
    ["POST", "/upstreams", { name: "own", host: "10.0.0.1", auth: { style: "bearer" } }], ["POST", "/upstreams", { name: "own", host: "api.example.com", port: 8443, auth: { style: "header", header: "X-Key" } }],
    ["POST", "/upstreams", { name: "own", host: "api.example.com", path_allowlist: ["GET /v1/things"] }],
    ["GET", "/upstreams/own"], ["GET", "/upstreams/nope"], ["PATCH", "/upstreams/mine", { host: "eu.example.com" }], ["PATCH", "/upstreams/mine", {}], ["GET", "/upstreams/mine/sync"], ["POST", "/upstreams/mine/sync", { revision: 999 }],
    ["POST", "/credentials", { upstream: "mine", name: "main", secret: "sk-one-0123456789" }], ["POST", "/credentials", { upstream: "mine", name: "main", secret: "sk-one-0123456789" }],
    ["POST", "/credentials", { upstream: "mine", name: "spare", secret: "sk-two-0123456789" }], ["POST", "/credentials", { upstream: "mine", name: "x", secret: "" }], ["POST", "/credentials", { upstream: "mine", name: "x", secret: "a\nb" }],
    ["GET", "/credentials/spare"], ["PATCH", "/credentials/spare", { name: "other" }], ["PATCH", "/credentials/other", { secret: "sk-three-0123456789" }], ["GET", "/upstreams/mine"],
    ["POST", "/keys", { upstream: "mine" }], ["POST", "/keys", { upstream: "mine", credential: "main", name: "app", note: "for <b>", tags: ["prod", "team:a"], ttl_seconds: 86400, policy: { rpm_limit: 5, daily_cap_micro: 1000000 } }],
    ["POST", "/keys", { upstream: "mine", credential: "main", name: "app" }], ["POST", "/keys", { upstream: "nope" }], ["POST", "/keys", { upstream: "own" }], ["POST", "/keys", { upstream: "mine", credential: "main", ttl_seconds: 1 }],
    ["POST", "/keys", { upstream: "mine", credential: "main", ttl_seconds: 99999999999 }], ["POST", "/keys", { upstream: "mine", credential: "main", policy: { rpm_limit: -1 } }], ["POST", "/keys", { upstream: "mine", credential: "main", policy: { allowed_countries: ["DE"] } }],
    ["GET", "/keys?upstream=mine"], ["GET", "/keys?tag=prod"], ["GET", "/keys?status=nope"], ["GET", "/keys/00000000"], ["DELETE", "/upstreams/mine"], ["DELETE", "/credentials/main"], ["DELETE", "/credentials/other"], 
    ["GET", "/prices"], ["GET", "/prices/status"], ["GET", "/prices?preset=openai&model=GPT-5"], ["GET", "/prices?preset=global"], ["PUT", "/price-overrides", price], ["PUT", "/price-overrides", price], ["PUT", "/price-overrides", { ...price, upstream: "nope" }],
    ["PUT", "/price-overrides", { model: "m" }], ["PUT", "/price-overrides", { ...price, model: "a b" }], ["PUT", "/price-overrides", { ...price, input_micro: -1 }],
    ["POST", "/price-overrides/import", { overrides: [price, { ...price, upstream: "mine", cached_micro: 0 }] }], ["POST", "/price-overrides/import", { overrides: [price, price] }], ["POST", "/price-overrides/import", {}],
    ["GET", "/prices?model=5.4"], ["DELETE", "/price-overrides?model=gpt-5.4"], ["DELETE", "/price-overrides?model=gpt-5.4"], ["DELETE", "/price-overrides"], ["DELETE", "/price-overrides?upstream=nope&model=gpt-5.4"], ["DELETE", "/price-overrides?upstream=mine&model=gpt-5.4"],
    ["PUT", "/price-overrides", { ...price, upstream: "own" }],
    ["PATCH", "/settings", { default_key_ttl_seconds: 3600, soft_budget_defaults: [10, 20] }], ["PATCH", "/settings", { spend_timezone: "Mars/Base" }], ["PATCH", "/settings", {}], ["GET", "/settings"],
    ["DELETE", "/upstreams/own"], ["GET", "/upstreams/own"],
    ["POST", "/admin-tokens", { name: "second" }], ["POST", "/admin-tokens/second/rotate"], ["POST", "/admin-tokens/second/revoke"], ["POST", "/admin-tokens/second/revoke"], ["POST", "/admin-tokens/tester/revoke"],
    // The fixture's keys: active, disabled and revoked ones, on two credentials.
    ["POST", "/keys/YTdcQ8Sv/disable"], ["POST", "/keys/YTdcQ8Sv/disable", {}], ["POST", "/keys/YTdcQ8Sv/enable"], ["POST", "/keys/YTdcQ8Sv/enable", { incident_id: 1 }], ["POST", "/keys/x9jRJaRV/enable"], ["POST", "/keys/x9jRJaRV/disable"],
    ["POST", "/keys/ORV1euPf/disable"], ["POST", "/keys/ORV1euPf/enable"], ["POST", "/keys/ORV1euPf/revoke"], ["POST", "/keys/ORV1euPf/rotate"], ["POST", "/keys/nokey123/disable"], ["POST", "/keys/nokey123/enable"], ["POST", "/keys/nokey123/revoke"], ["POST", "/keys/nokey123/rotate"],
    ["POST", "/keys/40JcURsP/rotate"], ["POST", "/keys/40JcURsP/rotate", { grace_seconds: 3600 }], ["POST", "/keys/40JcURsP/rotate", { grace_seconds: 2592000 }], ["POST", "/keys/40JcURsP/rotate", { grace_seconds: 2592001 }], ["POST", "/keys/40JcURsP/rotate", { grace_seconds: -1 }],
    ["POST", "/keys/40JcURsP/rotate", { grace_seconds: "1h" }], ["POST", "/keys/40JcURsP/rotate", { grace: 1 }], ["POST", "/keys/x9jRJaRV/rotate", {}], ["GET", "/keys/40JcURsP/rotations"], ["GET", "/keys/YTdcQ8Sv/rotations"], ["GET", "/keys/nokey123/rotations"], ["GET", "/keys/40JcURsP/rotate"],
    ["POST", "/keys/canary01/disable"], ["POST", "/keys/canary01/enable"], ["POST", "/keys/canary01/rotate"], ["POST", "/keys/canary01/revoke", { incident_id: 3 }], ["POST", "/keys/canary01/enable"],
    ["POST", "/keys/YTdcQ8Sv/disable", { incident_id: 1 }], ["POST", "/keys/YTdcQ8Sv/disable", { incident_id: 99 }], ["POST", "/keys/lrkG3iXP/disable", { incident_id: 1 }], ["POST", "/keys/nokey123/rotate", { incident_id: 99 }], ["POST", "/keys/lrkG3iXP/rotate", { incident_id: 1, grace_seconds: 60 }],
    ["POST", "/keys/lrkG3iXP/revoke", { incident_id: 1 }], ["POST", "/keys/lrkG3iXP/revoke"], ["GET", "/keys/lrkG3iXP/rotations"], ["GET", "/keys"], ["GET", "/keys/ORV1euPf"],
    ["POST", "/credentials/openai/compromise", {}], ["POST", "/credentials/openai/compromise", { secret: "a\nb" }], ["POST", "/credentials/nope/compromise", { secret: "sk-four-0123456789" }], ["POST", "/credentials/primary/compromise", { secret: "sk-four-0123456789", incident_id: 2 }],
    ["POST", "/credentials/openai/compromise", { secret: "sk-four-0123456789", incident_id: 2 }], ["POST", "/credentials/other/compromise", { secret: "sk-five-0123456789" }], ["GET", "/credentials/openai"], ["PATCH", "/keys/lrkG3iXP", { note: "x" }], ["PATCH", "/keys/YTdcQ8Sv", { ttl_seconds: 99999999 }],
    ["POST", "/channels", { name: "Bad Name", kind: "slack", url: hook }], ["POST", "/channels", { name: "x", kind: "discord", url: hook }], ["POST", "/channels", { name: "x", kind: "slack" }],
    ["POST", "/channels", { name: "x", kind: "webhook", url: "http://hooks.example.test/in" }], ["POST", "/channels", { name: "x", kind: "webhook", url: "https://user:pw@hooks.example.test/in" }],
    ["POST", "/channels", { name: "x", kind: "slack", url: hook, min_severity: "urgent" }],
    ["POST", "/channels", { name: "ops", kind: "slack", url: hook }], ["POST", "/channels", { name: "ops", kind: "slack", url: hook }],
    ["POST", "/channels", { name: "pager", kind: "webhook", url: hook, min_severity: "high", lifecycle_alerts: false }],
    ["POST", "/channels/ops/test"], ["POST", "/channels/missing/test"],
    ["DELETE", "/channels/ops"], ["DELETE", "/channels/ops"], ["DELETE", "/channels/pager"], ["GET", "/channels"],
    ["GET", "/audit?limit=1000"], ["GET", "/audit?action=settings.set"], ["GET", "/audit/names"], ["GET", "/nope"], ["PUT", "/keys"],
    ["GET", "/update"], ["POST", "/prune", { before: "2020-01-01T00:00:00Z" }], ["POST", "/prune", { before: "2020-01-01T00:00:00Z", audit_log: true }], ["POST", "/prune", { before: "2999-01-01T00:00:00Z" }],
    // Canaries and incidents (#314).
    ["GET", "/canaries"], ["GET", "/canaries/canary01"], ["PATCH", "/canaries/canary01", { planted: "new" }], ["POST", "/canaries/canary01/reset"],
    ["GET", "/canaries/nokey123"], ["POST", "/canaries/nokey123/reset"],
    ["POST", "/canaries", {}], ["POST", "/canaries", { planted: "x", format: "yaml" }], ["POST", "/canaries", { planted: "x", ignore: ["0.0.0.0/0"] }],
    ["POST", "/canaries", { planted: "the deploy repo's .env", name: "decoy-env", format: "env" }],
    ["POST", "/canaries", { planted: "the deploy repo's .env", name: "decoy-env" }],
    ["POST", "/canaries", { planted: "mcp config", format: "mcp", base_url: "https://kman.example/v1" }],
    ["POST", "/canaries", { planted: "shell rc", format: "shell", var: "ANTHROPIC_API_KEY", base_url: "https://kman.example" }],
    ["POST", "/canaries", { planted: "ci secret", format: "ci", ignore: ["198.51.100.77/24", "::ffff:192.0.2.5"] }],
    ["GET", "/canaries"],
    ["GET", "/incidents"], ["GET", "/incidents?open=true"], ["GET", "/incidents?limit=9999"],
    ["GET", "/incidents/1"], ["GET", "/incidents/2"], ["GET", "/incidents/3"], ["GET", "/incidents/99"], ["GET", "/incidents/abc"],
    ["POST", "/incidents/1/acknowledge"], ["POST", "/incidents/1/resolve", { as: "confirmed" }],
    ["POST", "/incidents/1/resolve", { as: "false_positive" }], ["POST", "/incidents/1/resolve", { as: "expired" }],
    ["POST", "/incidents/99/acknowledge"], ["POST", "/incidents/99/resolve", {}],
    // Known sources, this-was-me, and exposure (#315).
    ["GET", "/known-sources"], ["GET", "/known-sources?key=YTdcQ8Sv"], ["GET", "/known-sources?key=nokey123"],
    ["POST", "/known-sources", {}],
    ["POST", "/known-sources", { kind: "country", value: "DE", label: "a\nb" }],
    ["POST", "/known-sources", { kind: "planet", value: "DE", label: "x" }],
    ["POST", "/known-sources", { kind: "cidr", value: "10.0.0.0/15", label: "x" }],
    ["POST", "/known-sources", { kind: "cidr", value: "::ffff:10.0.0.0/120", label: "x" }],
    ["POST", "/known-sources", { kind: "country", value: "de", label: "x" }],
    ["POST", "/known-sources", { kind: "asn", value: "0", label: "x" }],
    ["POST", "/known-sources", { kind: "client", value: "none", label: "x" }],
    ["POST", "/known-sources", { kind: "country", value: "DE", label: "x", key: "nokey123" }],
    ["POST", "/known-sources", { kind: "country", value: "DE", label: "x", key: "canary01" }],
    ["POST", "/known-sources", { kind: "cidr", value: "203.0.113.77/24", label: "CI runners" }],
    ["POST", "/known-sources", { kind: "country", value: "FR", label: "Paris" }],
    ["POST", "/known-sources", { kind: "asn", value: "AS3320", label: "Telekom", key: "YTdcQ8Sv" }],
    ["POST", "/known-sources", { kind: "client", value: "OpenAI-Python/3", label: "SDK" }],
    ["POST", "/known-sources", { kind: "asn", value: "3320", label: "again", key: "YTdcQ8Sv" }],
    ["GET", "/known-sources"],
    ["DELETE", "/known-sources/1"], ["DELETE", "/known-sources/1"], ["DELETE", "/known-sources/abc"],
    ["GET", "/exposure"],
    ["POST", "/incidents/4/this-was-me", { install_wide: true }],
    ["POST", "/incidents/4/this-was-me", { add_known_sources: true, kinds: ["planet"] }],
    ["POST", "/incidents/abc/this-was-me", {}],
    ["POST", "/incidents/99/this-was-me", {}],
    ["POST", "/incidents/3/this-was-me", { add_known_sources: true }],
    ["POST", "/incidents/1/this-was-me", {}],
    ["POST", "/incidents/4/this-was-me", { expected_candidates: [{ kind: "country", value: "FR" }] }],
    ["POST", "/incidents/4/this-was-me", { add_known_sources: true }],
    ["PATCH", "/settings", { expose_client_addresses: true }],
    ["POST", "/incidents/4/this-was-me", { add_known_sources: true }],
    ["GET", "/exposure"],
    ["GET", "/known-sources"],
    ["GET", "/incidents/4"],
  ];
  const [ours, theirs] = await Promise.all(
    [exe, go].map(async (file) => {
      const home = install(t, "v0.4.0.db");
      withIncidents(home);
      const api = await administered(serve(t, home, [], file));
      const replies: [string, Reply][] = [];
      for (const [method, path, body] of requests) replies.push([`${method} ${path} ${JSON.stringify(body) ?? ""}`, await api(method, path, body)]);
      return normalized(replies);
    }),
  );
  for (const [i, reply] of ours.entries()) assert.deepEqual(reply, theirs[i]);
});
