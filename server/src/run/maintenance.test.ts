// Backup, online restore, online rekey, GeoIP hot reload, update check, kman_update_available, and unpriced_models on the
// built executable (and cross-version backup/restore with Go and v0.4.0).
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test, type TestContext } from "node:test";
import zlib from "node:zlib";
import { Browser, json, password, request, type Reply } from "../../testing/dashboard.ts";
import { fixture, fixtureKey, tempDir } from "../../testing/files.ts";
import { databaseOf } from "../../testing/golden.ts";
import { install, serve, type Install } from "../../testing/install.ts";
import { exe, type Serving } from "../../testing/kman.ts";

const [go, lastRelease] = [process.env["KMAN_GO_BIN"], process.env["KMAN_LAST_RELEASE_BIN"]];
const realSecret = "sk-maint-secret-0123456789ABCDEF";
const fixedOrigin = "http://kman.localhost:9";

function requestBytes(address: string, reqPath: string, { method = "GET", headers = {}, body }: { method?: string; headers?: http.OutgoingHttpHeaders; body?: Buffer | string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const [host, port] = [address.slice(0, address.lastIndexOf(":")), address.slice(address.lastIndexOf(":") + 1)];
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: reqPath, method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

function ownKeyInstall(t: TestContext, database?: string, extra = ""): Install {
  const dir = tempDir(t);
  const [config, data] = [path.join(dir, "config"), path.join(dir, "data")];
  fs.mkdirSync(config, { mode: 0o700 });
  fs.mkdirSync(data, { mode: 0o700 });
  const keyFile = path.join(config, "master.key");
  fs.writeFileSync(keyFile, fs.readFileSync(fixtureKey), { mode: 0o600 });
  if (database) fs.writeFileSync(path.join(data, "kman.db"), fixture(database), { mode: 0o600 });
  fs.writeFileSync(
    path.join(config, "kman.yaml"),
    `data_dir: ${data}\nkey_source: file\nmaster_key_file: ${keyFile}\nproxy_listen: 127.0.0.1:0\nadmin_listen: 127.0.0.1:0\ndashboard:\n  url: ${fixedOrigin}\n${extra}`,
  );
  return { dir, data, config, env: { HOME: dir, ...(process.env["TZ"] ? { TZ: process.env["TZ"] } : {}) } };
}

async function openOperator(kman: Serving, address: string, origin = fixedOrigin) {
  const [, token] = await kman.logged(/msg="dashboard setup required" url=\S+\/ui\/setup\/(\S+)\n/);
  const browser = new Browser(address, origin);
  assert.equal((await browser.ask("POST", `/ui/api/auth/setup/${token}`, { password })).status, 200);
  assert.equal((await browser.ask("POST", "/ui/api/auth/step-up", { password })).status, 200);
  const { secret: tokenSecret } = json<{ secret: string }>(await browser.ask("POST", "/ui/api/v1/admin-tokens", { name: "maint" }));
  const api = (method: string, reqPath: string, body?: unknown): Promise<Reply> =>
    request(address, `/admin/v1${reqPath}`, { method, headers: { Authorization: `Bearer ${tokenSecret}` }, body });
  const backup = async (): Promise<Buffer> => {
    const res = await requestBytes(address, "/admin/v1/backup", { method: "POST", headers: { Authorization: `Bearer ${tokenSecret}` } });
    assert.equal(res.status, 200, res.body.toString("utf8"));
    return res.body;
  };
  const restore = (bytes: Buffer, b = browser) =>
    requestBytes(address, "/ui/api/system/restore", {
      method: "POST",
      headers: {
        Host: new URL(origin).host,
        Origin: origin,
        Cookie: b.cookie,
        "Content-Type": "application/octet-stream",
        "Content-Length": bytes.length,
      },
      body: bytes,
    });
  return { browser, api, backup, restore, tokenSecret };
}

async function mockUpstream(t: TestContext, handler: http.RequestListener) {
  const server = http.createServer((req, res) => void req.resume().on("end", () => handler(req, res)));
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return (server.address() as AddressInfo).port;
}

async function recordingProxy(t: TestContext) {
  const calls: string[] = [];
  const server = net.createServer((socket) => {
    let text = "";
    socket.setEncoding("utf8").on("data", (part: string) => {
      const done = text.includes("\n");
      text += part;
      if (done || !text.includes("\n")) return;
      calls.push(text.split("\r\n")[0]);
      socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    });
    socket.on("error", () => {});
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { calls, env: { HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url, NO_PROXY: "" } };
}

async function dbipMirror(t: TestContext) {
  const now = new Date();
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const files = new Map<string, Buffer>([
    [`/free/dbip-country-lite-${month}.mmdb.gz`, zlib.gzipSync(Buffer.from(databaseOf("a country")))],
    [`/free/dbip-asn-lite-${month}.mmdb.gz`, zlib.gzipSync(Buffer.from(databaseOf("an ASN and its organisation")))],
  ]);
  const server = http.createServer((req, res) => {
    const body = files.get(req.url ?? "");
    if (!body) return void res.writeHead(404).end("not found");
    res.writeHead(200, { "Content-Type": "application/gzip" }).end(body);
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/free`;
}

function assertPrivateMode(file: string): void {
  if (process.platform === "win32") return;
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, `${file} mode`);
}

for (const [label, maker, restorer] of [
  ["Node -> Go", exe, go],
  ["Go -> Node", go, exe],
  ["v0.4.0 -> Node", lastRelease, exe],
] as const) {
  test(`backup and restore work across versions (${label})`, { skip: (!maker || !restorer) && "set KMAN_GO_BIN and KMAN_LAST_RELEASE_BIN" }, async (t) => {
    const srcHome = ownKeyInstall(t, "v0.4.0.db");
    const src = serve(t, srcHome, [], maker);
    const srcAddr = await src.address("admin");
    const srcOp = await openOperator(src, srcAddr);
    json(await srcOp.api("POST", "/upstreams", { name: "cross", preset: "openai", host: "127.0.0.1", port: 18080, tls: false, credential: { name: "c1", secret: realSecret } }));
    const backup = await srcOp.backup();
    assert.equal(backup.subarray(0, 16).toString("latin1"), "SQLite format 3\0");
    assert.ok(!backup.includes(Buffer.from(realSecret)), "backup holds plaintext secret");
    await src.stop();

    const dstHome = ownKeyInstall(t, "v0.4.0.db");
    const dst = serve(t, dstHome, [], restorer);
    const dstAddr = await dst.address("admin");
    const dstOp = await openOperator(dst, dstAddr);
    json(await dstOp.api("POST", "/upstreams", { name: "after", preset: "anthropic", host: "127.0.0.1", port: 18082, tls: false, credential: { name: "c2", secret: "sk-other-0123456789" } }));
    const res = await dstOp.restore(backup);
    assert.equal(res.status, 200, res.body.toString("utf8"));
    await dst.stop();

    assertPrivateMode(path.join(dstHome.data, "kman.db"));
    assertPrivateMode(path.join(dstHome.data, "kman.db.before-restore"));
    assertPrivateMode(path.join(dstHome.config, "master.key"));

    const verify = serve(t, dstHome, [], restorer);
    const verifyAddr = await verify.address("admin");
    const browser = new Browser(verifyAddr, fixedOrigin);
    assert.equal((await browser.ask("POST", "/ui/api/auth/login", { password })).status, 200);
    const ups = json<{ upstreams: { name: string }[] }>(await browser.ask("GET", "/ui/api/v1/upstreams")).upstreams.map((u) => u.name);
    assert.ok(ups.includes("cross") && !ups.includes("after"), JSON.stringify(ups));
    await verify.stop();
  });
}

describe("maintenance", { concurrency: 2 }, () => {
test("online restore ends SSE streams, rejects pre/post sessions and post keys, reloads meter, handles v0.3.1.db, and cleans crash leftovers", async (t) => {
  const upPort = await mockUpstream(t, (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"model":"m","usage":{"prompt_tokens":1,"completion_tokens":3}}');
  });
  const home = ownKeyInstall(t, "v0.4.0.db");
  const kman = serve(t, home);
  const [proxy, admin] = [await kman.address("proxy"), await kman.address("admin")];
  const op = await openOperator(kman, admin);

  json(await op.api("POST", "/upstreams", { name: "local", preset: "openai", host: "127.0.0.1", port: upPort, tls: false }));
  json(await op.api("POST", "/credentials", { name: "main", upstream: "local", secret: realSecret }));
  json(await op.api("PUT", "/price-overrides", { model: "m", input_micro: 1_000_000, output_micro: 1_000_000, max_output: 10 }));
  const key1 = json<{ key: { id: string }; secret: string }>(await op.api("POST", "/keys", { upstream: "local", name: "k1", policy: { daily_cap_micro: 1000 } }));

  const backup = await op.backup();

  // Charge key1 and create key2 after the backup.
  const charged = await request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${key1.secret}` }, body: '{"model":"m"}' });
  assert.equal(charged.status, 200, charged.body);
  const key2 = json<{ key: { id: string }; secret: string }>(await op.api("POST", "/keys", { upstream: "local", name: "k2" }));
  const second = new Browser(admin, fixedOrigin);
  assert.equal((await second.ask("POST", "/ui/api/auth/login", { password })).status, 200);

  // Open SSE stream on browser 1 before restoring.
  const sseReq = http.request({
    host: "127.0.0.1",
    port: Number(admin.split(":")[1]),
    path: "/ui/api/stream?feed=1",
    headers: { Host: new URL(fixedOrigin).host, Cookie: op.browser.cookie },
    agent: false,
  });
  sseReq.end();
  const [sseRes] = (await once(sseReq, "response")) as [http.IncomingMessage];
  let sseText = "";
  const sseEnded = new Promise<void>((resolve) => {
    sseRes.setEncoding("utf8").on("data", (chunk: string) => (sseText += chunk));
    sseRes.on("end", resolve);
    sseRes.on("close", resolve);
  });
  await new Promise<void>((resolve) => {
    const check = () => (sseText.includes(": kman stream") ? resolve() : setTimeout(check, 10));
    check();
  });

  const restored = await op.restore(backup);
  assert.equal(restored.status, 200, restored.body.toString("utf8"));
  await sseEnded;
  assert.match(sseText, /event: session_ended/);

  // Both pre-backup and post-backup cookies are rejected immediately.
  assert.equal((await op.browser.ask("GET", "/ui/api/system/status")).status, 401);
  assert.equal((await second.ask("GET", "/ui/api/system/status")).status, 401);

  // Post-backup key is immediately 401 on proxy while pre-backup key stays 200 and meter is reloaded to 0.
  assert.equal((await request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${key2.secret}` }, body: '{"model":"m"}' })).status, 401);
  const key1After = json<{ spend: { today: { cost_micro: number } } }>(await op.api("GET", `/keys/${key1.key.id}`));
  assert.equal(key1After.spend.today.cost_micro, 0);
  assert.equal((await request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${key1.secret}` }, body: '{"model":"m"}' })).status, 200);

  // Restore pre-v0.4.0 v0.3.1.db -> returns setup_path and completes onboarding.
  const relogin = new Browser(admin, fixedOrigin);
  assert.equal((await relogin.ask("POST", "/ui/api/auth/login", { password })).status, 200);
  assert.equal((await relogin.ask("POST", "/ui/api/auth/step-up", { password })).status, 200);
  const v031Res = await op.restore(Buffer.from(fixture("v0.3.1.db")), relogin);
  assert.equal(v031Res.status, 200, v031Res.body.toString("utf8"));
  const v031 = JSON.parse(v031Res.body.toString("utf8")) as { needs_setup: boolean; setup_token: string; setup_path: string };
  assert.equal(v031.needs_setup, true);
  assert.equal(v031.setup_path, `/ui/setup/${v031.setup_token}`);
  assert.equal((await relogin.ask("POST", `/ui/api/auth/setup/${v031.setup_token}`, { password: "new-operator-password" })).status, 200);
  await kman.stop();

  // Crash-state recovery: tidyDataDir cleans .restoring-*, .backup-*, and .before-restore.new (same and different inode).
  fs.mkdirSync(path.join(home.data, "kman.db.restoring-leftover"));
  fs.writeFileSync(path.join(home.data, "kman.db.backup-leftover"), "partial");
  fs.linkSync(path.join(home.data, "kman.db"), path.join(home.data, "kman.db.before-restore.new"));
  const r1 = serve(t, home);
  await r1.address("admin");
  await r1.stop();
  for (const name of ["kman.db.restoring-leftover", "kman.db.backup-leftover", "kman.db.before-restore.new"]) {
    assert.equal(fs.existsSync(path.join(home.data, name)), false, `${name} should be removed`);
  }

  fs.writeFileSync(path.join(home.data, "kman.db.before-restore.new"), fs.readFileSync(path.join(home.data, "kman.db")));
  const r2 = serve(t, home);
  await r2.address("admin");
  await r2.stop();
  assert.equal(fs.existsSync(path.join(home.data, "kman.db.before-restore.new")), false);
  assert.equal(fs.existsSync(path.join(home.data, "kman.db.before-restore")), true);
});

test("online rekey runs under proxy traffic, leaves zero old ciphertext anywhere in data_dir, and recovers interrupted key files", async (t) => {
  const upPort = await mockUpstream(t, (_req, res) => res.end("ok"));
  const home = ownKeyInstall(t, "v0.4.0.db");
  const keyFile = path.join(home.config, "master.key");
  const oldKeyBytes = fs.readFileSync(keyFile);

  const first = serve(t, home);
  const firstAddr = await first.address("admin");
  const firstOp = await openOperator(first, firstAddr);
  json(await firstOp.api("POST", "/upstreams", { name: "rk", preset: "openai", host: "127.0.0.1", port: upPort, tls: false }));
  json(await firstOp.api("POST", "/credentials", { name: "main", upstream: "rk", secret: realSecret }));
  json(await firstOp.api("POST", "/channels", { name: "rk-hook", kind: "webhook", url: `http://127.0.0.1:${upPort}/hook` }));
  const key = json<{ secret: string }>(await firstOp.api("POST", "/keys", { upstream: "rk", name: "traffic" }));
  await first.stop();

  const db = new DatabaseSync(path.join(home.data, "kman.db"));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const oldWrapped = Buffer.from((db.prepare("SELECT wrapped FROM data_keys WHERE retired_at IS NULL").get() as { wrapped: Uint8Array }).wrapped);
  const oldCipher = Buffer.from((db.prepare("SELECT ciphertext FROM credentials WHERE name = 'main' AND deleted_at IS NULL").get() as { ciphertext: Uint8Array }).ciphertext);
  const oldChanCipher = Buffer.from((db.prepare("SELECT config_ciphertext FROM alert_channels WHERE name = 'rk-hook' AND deleted_at IS NULL").get() as { config_ciphertext: Uint8Array }).config_ciphertext);
  db.close();
  const preRekeyDbCopy = fs.readFileSync(path.join(home.data, "kman.db"));

  const kman = serve(t, home);
  const [proxy, admin] = [await kman.address("proxy"), await kman.address("admin")];
  const browser = new Browser(admin, fixedOrigin);
  assert.equal((await browser.ask("POST", "/ui/api/auth/login", { password })).status, 200);
  assert.equal((await browser.ask("POST", "/ui/api/auth/step-up", { password })).status, 200);

  let running = true;
  let served = 0;
  const traffic = (async () => {
    while (running) {
      const r = await request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${key.secret}` } });
      assert.equal(r.status, 200, r.body);
      served++;
    }
  })();

  const rekeyReply = await browser.ask("POST", "/ui/api/system/rekey", {});
  running = false;
  await traffic;
  assert.equal(rekeyReply.status, 200, rekeyReply.body);
  assert.ok((JSON.parse(rekeyReply.body) as { secrets: number }).secrets >= 2, rekeyReply.body);
  assert.ok(served >= 1);

  const newKeyBytes = fs.readFileSync(keyFile);
  assert.notDeepEqual(newKeyBytes, oldKeyBytes);
  assertPrivateMode(keyFile);

  // Zero old wrapped DEK or credential/channel ciphertext in ANY file under data_dir while running AND after stop.
  const scanDataDir = () => {
    for (const name of fs.readdirSync(home.data)) {
      const full = path.join(home.data, name);
      if (!fs.statSync(full).isFile()) continue;
      const bytes = fs.readFileSync(full);
      assert.ok(!bytes.includes(oldWrapped), `${name} still contains old wrapped DEK`);
      assert.ok(!bytes.includes(oldCipher), `${name} still contains old credential ciphertext`);
      assert.ok(!bytes.includes(oldChanCipher), `${name} still contains old channel ciphertext`);
    }
  };
  scanDataDir();
  await kman.stop();
  scanDataDir();

  // Crash recovery (b): rekeyed DB + new master.key + stale .before-rekey -> deletes .before-rekey and serves.
  fs.writeFileSync(`${keyFile}.before-rekey`, oldKeyBytes, { mode: 0o600 });
  const recB = serve(t, home);
  await recB.address("admin");
  await recB.stop();
  assert.equal(fs.existsSync(`${keyFile}.before-rekey`), false);

  // Crash recovery (a): pre-rekey DB + new master.key + old .before-rekey -> restores old key back into master.key and serves.
  const recHome = ownKeyInstall(t);
  const recKey = path.join(recHome.config, "master.key");
  fs.writeFileSync(path.join(recHome.data, "kman.db"), preRekeyDbCopy, { mode: 0o600 });
  fs.writeFileSync(recKey, newKeyBytes, { mode: 0o600 });
  fs.writeFileSync(`${recKey}.before-rekey`, oldKeyBytes, { mode: 0o600 });
  const recA = serve(t, recHome);
  await recA.logged(/a rekey was cut off before it took effect/);
  await recA.address("admin");
  await recA.stop();
  assert.deepEqual(fs.readFileSync(recKey), oldKeyBytes);
  assert.equal(fs.existsSync(`${recKey}.before-rekey`), false);
});

test("GeoIP download hot-reloads country locks and persists across restart", async (t) => {
  const source = await dbipMirror(t);
  const upPort = await mockUpstream(t, (_req, res) => res.end("ok"));
  const home = ownKeyInstall(t, "v0.4.0.db", "trusted_proxies:\n  - 127.0.0.1\n");
  const kman = serve(t, home);
  const [proxy, admin] = [await kman.address("proxy"), await kman.address("admin")];
  const op = await openOperator(kman, admin);
  json(await op.api("POST", "/upstreams", { name: "g", preset: "openai", host: "127.0.0.1", port: upPort, tls: false }));
  json(await op.api("POST", "/credentials", { name: "main", upstream: "g", secret: realSecret }));
  const key = json<{ key: { id: string }; secret: string }>(await op.api("POST", "/keys", { upstream: "g", name: "geo" }));

  // Before download, country lock is refused.
  assert.equal((await op.api("PATCH", `/keys/${key.key.id}`, { policy: { allowed_countries: ["US"] } })).status, 400);

  const updated = await op.browser.ask("POST", "/ui/api/system/geoip/update", { source });
  assert.equal(updated.status, 200, updated.body);
  assert.equal((JSON.parse(updated.body) as { country: boolean; asn: boolean }).country, true);

  // Country lock succeeds immediately without restart and enforces on proxy.
  json(await op.api("PATCH", `/keys/${key.key.id}`, { policy: { allowed_countries: ["US"] } }));
  const ok = await request(proxy, "/v1/models", { headers: { Authorization: `Bearer ${key.secret}`, "X-Forwarded-For": "203.0.113.9" } });
  assert.equal(ok.status, 200, ok.body);

  // Wait for periodic event flush (Windows can only kill, never relies on shutdown flush).
  let places: { kind: string; value: string }[] = [];
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
    places = json<{ places: { kind: string; value: string }[] }>(await op.api("GET", `/keys/${key.key.id}/places`)).places;
    if (places.some((p) => p.kind === "country") && places.some((p) => p.kind === "asn")) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(places.some((p) => p.kind === "country" && p.value === "US"), JSON.stringify(places));
  assert.ok(places.some((p) => p.kind === "asn" && p.value === "64500"), JSON.stringify(places));

  await kman.stop();
  const restarted = serve(t, home);
  const rAddr = await restarted.address("admin");
  const browser = new Browser(rAddr, fixedOrigin);
  assert.equal((await browser.ask("POST", "/ui/api/auth/login", { password })).status, 200);
  const st = json<{ geoip: { country: boolean; asn: boolean } }>(await browser.ask("GET", "/ui/api/system/status"));
  assert.deepEqual([st.geoip.country, st.geoip.asn], [true, true]);
  await restarted.stop();
});

test("update check stays silent until enabled and controls kman_update_available metric", async (t) => {
  const { calls, env } = await recordingProxy(t);
  const home = install(t, "v0.4.0.db");
  home.env = { ...home.env, ...env };
  const kman = serve(t, home);
  const admin = await kman.address("admin");
  const op = await openOperator(kman, admin, `http://kman.localhost:${admin.split(":")[1]}`);
  const metrics = async () => (await request(admin, "/metrics", { headers: { Authorization: `Bearer ${op.tokenSecret}` } })).body;

  assert.equal(calls.length, 0);
  assert.doesNotMatch(await metrics(), /kman_update_available/);

  json(await op.api("PATCH", "/settings", { update_check: true }));
  const deadline = performance.now() + 8000;
  while (calls.length === 0 && performance.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.match(calls[0] ?? "", /^CONNECT api\.github\.com:443/);
  assert.match(await metrics(), /kman_update_available 0/);

  json(await op.api("PATCH", "/settings", { update_check: false }));
  assert.doesNotMatch(await metrics(), /kman_update_available/);
  await kman.stop();
});

test("unpriced_models reports unknown_model_price refusals and clears when overridden", async (t) => {
  const upPort = await mockUpstream(t, (_req, res) => res.end("{}"));
  const home = ownKeyInstall(t, "v0.4.0.db");
  const kman = serve(t, home);
  const [proxy, admin] = [await kman.address("proxy"), await kman.address("admin")];
  const op = await openOperator(kman, admin);
  json(await op.api("POST", "/upstreams", { name: "up", preset: "openai", host: "127.0.0.1", port: upPort, tls: false }));
  json(await op.api("POST", "/credentials", { name: "main", upstream: "up", secret: realSecret }));
  const key = json<{ secret: string }>(await op.api("POST", "/keys", { upstream: "up", name: "capped", policy: { daily_cap_micro: 1_000_000 } }));

  const refused = await request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${key.secret}` }, body: '{"model":"gpt-unpriced-317"}' });
  assert.equal(refused.status, 403, refused.body);
  assert.equal(refused.headers["x-kman-error"], "unknown_model_price");

  let unpriced: { model: string }[] = [];
  const deadline = performance.now() + 8000;
  while (performance.now() < deadline) {
    unpriced = json<{ unpriced_models: { model: string }[] }>(await op.browser.ask("GET", "/ui/api/system/status")).unpriced_models;
    if (unpriced.some((m) => m.model === "gpt-unpriced-317")) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(unpriced.some((m) => m.model === "gpt-unpriced-317"), JSON.stringify(unpriced));

  json(await op.api("PUT", "/price-overrides", { model: "gpt-unpriced-317", input_micro: 1000, output_micro: 2000, max_output: 1024 }));
  const after = json<{ unpriced_models: { model: string }[] }>(await op.browser.ask("GET", "/ui/api/system/status")).unpriced_models;
  assert.deepEqual(after, []);
  await kman.stop();
});
});
