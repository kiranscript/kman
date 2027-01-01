import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { tempDir, fixture, fixtureKey } from "../../testing/files.ts";
import { Admin } from "../admin/service.ts";
import { Secret } from "../admin/schema.ts";
import { defaultSettings } from "../admin/settings.ts";
import { completeSetup, createSetupToken } from "../admin/browser-auth.ts";
import { addUpstream } from "../admin/upstreams.ts";
import { makeBackup } from "../store/backup.ts";
import { createDataKey } from "../store/datakeys.ts";
import { Store } from "../store/store.ts";
import { textLogger } from "../token/log.ts";
import { fileSource } from "../vault/keysource.ts";
import { Vault } from "../vault/vault.ts";
import { normalize } from "../policy/policy.ts";
import { presets } from "../profiles/presets.ts";
import { parseOrigin } from "./origin.ts";
import { systemHandler } from "./system.ts";
import { Dashboard } from "./uiapi.ts";

test("dashboard /ui/api/system enforces guards, step-up, streams multipart and raw restores, GeoIP updates, and rekey", async (t) => {
  const dir = tempDir(t);
  const keyFile = path.join(dir, "master.key");
  fs.writeFileSync(keyFile, fs.readFileSync(fixtureKey), { mode: 0o600 });
  const now = Date.UTC(2026, 11, 1, 10);
  const store = Store.open(path.join(dir, "data"), now);
  t.after(() => store.close());
  const src = fileSource(keyFile);
  const { vault, wrapped } = await Vault.create(src, "dek_dash01");
  t.after(() => vault.close());
  store.do((tx) => createDataKey(tx, wrapped, now));
  let logText = "";
  const log = textLogger((line) => (logText += line), () => now);
  const admin = new Admin({
    store,
    vault,
    now: () => now,
    presets: presets(),
    settingDefaults: defaultSettings,
    normalizePolicy: normalize,
    proxyURL: () => "http://127.0.0.1:8080",
    dashboardURL: () => "http://kman.localhost:9",
    dashboardServed: true,
    passwordCost: { passes: 1, memory: 64 },
    publish: async () => {},
    buildInfo: { version: "v0.4.0", commit: "abc", builtAt: "2026-12-01T00:00:00Z" },
    keySource: src,
    keySourceType: "file",
    masterKeyFile: keyFile,
    updateGeoIP: async (source) => ({ country: true, asn: true, country_path: source || "/c.mmdb", asn_path: "/a.mmdb", updated_at: now, age_days: 0 }),
  });
  const origin = parseOrigin("http://kman.localhost:9", false);
  const dashboard = new Dashboard({ origin, admin, log, clientIP: () => "127.0.0.1", file: () => undefined });
  dashboard.mount("/ui/api/system", systemHandler(dashboard, admin, log, origin));
  const handle = dashboard.wrap((_req, res) => void res.writeHead(404).end());
  const server = http.createServer((req, res) => void handle(req, res));
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  const port = (server.address() as AddressInfo).port;

  const setup = await createSetupToken(admin, { actor: "system:setup", clientIP: "" }, "setup");
  const signedIn = await completeSetup(admin, setup.token, "operator-system-pw", { userAgent: "test", clientIP: "127.0.0.1" });
  let cookie = `kman_session_9=${signedIn.cookie}`;

  const ask = (method: string, reqPath: string, body?: Buffer | string, headers: http.OutgoingHttpHeaders = {}) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: reqPath, headers: { Host: "kman.localhost:9", Origin: "http://kman.localhost:9", Cookie: cookie, ...headers }, agent: false }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      });
      req.on("error", reject);
      req.end(body);
    });

  const status = await ask("GET", "/ui/api/system/status");
  assert.equal(status.status, 200);
  assert.equal((JSON.parse(status.body) as { key_source: string }).key_source, "file");
  assert.equal((await ask("GET", "/ui/api/system/nope")).status, 404);

  const badGeo = await ask("POST", "/ui/api/system/geoip/update", JSON.stringify({ source: "ftp://bad.example" }), { "Content-Type": "application/json" });
  assert.equal(badGeo.status, 400);
  const okGeo = await ask("POST", "/ui/api/system/geoip/update", JSON.stringify({ source: "http://127.0.0.1:1234/free" }), { "Content-Type": "application/json" });
  assert.equal(okGeo.status, 200, okGeo.body);
  assert.equal((JSON.parse(okGeo.body) as { country: boolean }).country, true);

  for (const ep of ["/ui/api/system/rekey", "/ui/api/system/restore"]) {
    const denied = await ask("POST", ep);
    assert.equal(denied.status, 403, denied.body);
    assert.equal((JSON.parse(denied.body) as { error: { code: string } }).error.code, "step_up_required");
  }

  await addUpstream(admin, { actor: "operator", clientIP: "127.0.0.1" }, { name: "first", preset: "openai", credential: { name: "c1", secret: new Secret("sk-first-secret-0123456789") } });
  const backupFile = path.join(dir, "backup.db");
  makeBackup(store.file, backupFile);
  const backupBytes = fs.readFileSync(backupFile);

  const stepUp = await ask("POST", "/ui/api/auth/step-up", JSON.stringify({ password: "operator-system-pw" }), { "Content-Type": "application/json" });
  assert.equal(stepUp.status, 200);

  const emptyUpload = await ask("POST", "/ui/api/system/restore", Buffer.alloc(0), { "Content-Type": "application/octet-stream" });
  assert.equal(emptyUpload.status, 400, emptyUpload.body);
  assert.equal((JSON.parse(emptyUpload.body) as { error: { code: string } }).error.code, "invalid");

  const badMultipart = await ask("POST", "/ui/api/system/restore", Buffer.from("not-multipart"), { "Content-Type": "multipart/form-data; boundary=abc" });
  assert.equal(badMultipart.status, 400, badMultipart.body);

  // Split boundary across two chunks via manual multipart upload.
  const boundary = "----kmanTestBoundary123";
  const multipart = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="kman.db"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    backupBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const restored = await ask("POST", "/ui/api/system/restore", multipart, { "Content-Type": `multipart/form-data; boundary=${boundary}` });
  assert.equal(restored.status, 200, restored.body);
  assert.equal(restored.headers["clear-site-data"], '"cache", "storage"');
  assert.equal((await ask("GET", "/ui/api/system/status")).status, 401);

  const login = await ask("POST", "/ui/api/auth/login", JSON.stringify({ password: "operator-system-pw" }), { "Content-Type": "application/json" });
  assert.equal(login.status, 200);
  cookie = login.headers["set-cookie"]![0].split(";")[0];
  assert.equal((await ask("POST", "/ui/api/auth/step-up", JSON.stringify({ password: "operator-system-pw" }), { "Content-Type": "application/json" })).status, 200);

  // Raw application/octet-stream restore.
  const rawRestored = await ask("POST", "/ui/api/system/restore", backupBytes, { "Content-Type": "application/octet-stream" });
  assert.equal(rawRestored.status, 200, rawRestored.body);
  assert.equal((await ask("GET", "/ui/api/system/status")).status, 401);

  // Re-login and run rekey.
  const login2 = await ask("POST", "/ui/api/auth/login", JSON.stringify({ password: "operator-system-pw" }), { "Content-Type": "application/json" });
  assert.equal(login2.status, 200);
  cookie = login2.headers["set-cookie"]![0].split(";")[0];
  assert.equal((await ask("POST", "/ui/api/auth/step-up", JSON.stringify({ password: "operator-system-pw" }), { "Content-Type": "application/json" })).status, 200);
  const rekeyed = await ask("POST", "/ui/api/system/rekey", "");
  assert.equal(rekeyed.status, 200, rekeyed.body);
  assert.equal((JSON.parse(rekeyed.body) as { secrets: number }).secrets, 1);

  // Restoring pre-v0.4.0 v0.3.1.db with matching fixtureKey returns setup_path and logs setup URL.
  fs.writeFileSync(keyFile, fs.readFileSync(fixtureKey), { mode: 0o600 });
  const v031Dir = tempDir(t);
  const v031Key = path.join(v031Dir, "master.key");
  fs.writeFileSync(v031Key, fs.readFileSync(fixtureKey), { mode: 0o600 });
  const v031Store = Store.open(path.join(v031Dir, "data"), now);
  t.after(() => v031Store.close());
  const v031Src = fileSource(v031Key);
  const v031Created = await Vault.create(v031Src, "dek_v031");
  t.after(() => v031Created.vault.close());
  v031Store.do((tx) => createDataKey(tx, v031Created.wrapped, now));
  let v031Log = "";
  const v031Logger = textLogger((line) => (v031Log += line), () => now);
  const v031Admin = new Admin({
    store: v031Store,
    vault: v031Created.vault,
    now: () => now,
    presets: presets(),
    settingDefaults: defaultSettings,
    normalizePolicy: normalize,
    proxyURL: () => "http://127.0.0.1:8080",
    dashboardURL: () => "http://kman.localhost:9",
    dashboardServed: true,
    passwordCost: { passes: 1, memory: 64 },
    publish: async () => {},
    keySource: v031Src,
    keySourceType: "file",
    masterKeyFile: v031Key,
  });
  const v031Dash = new Dashboard({ origin, admin: v031Admin, log: v031Logger, clientIP: () => "127.0.0.1", file: () => undefined });
  v031Dash.mount("/ui/api/system", systemHandler(v031Dash, v031Admin, v031Logger, origin));
  const v031Handle = v031Dash.wrap((_req, res) => void res.writeHead(404).end());
  const v031Server = http.createServer((req, res) => void v031Handle(req, res));
  await once(v031Server.listen(0, "127.0.0.1"), "listening");
  t.after(() => v031Server.close().closeAllConnections());
  const v031Port = (v031Server.address() as AddressInfo).port;
  const v031Setup = await createSetupToken(v031Admin, { actor: "system:setup", clientIP: "" }, "setup");
  const v031In = await completeSetup(v031Admin, v031Setup.token, "operator-system-pw", { userAgent: "test", clientIP: "127.0.0.1" });
  const v031Cookie = `kman_session_9=${v031In.cookie}`;
  const askV031 = (method: string, reqPath: string, body?: Buffer | string, headers: http.OutgoingHttpHeaders = {}) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: v031Port, method, path: reqPath, headers: { Host: "kman.localhost:9", Origin: "http://kman.localhost:9", Cookie: v031Cookie, ...headers }, agent: false }, (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode!, body: text }));
      });
      req.on("error", reject);
      req.end(body);
    });
  assert.equal((await askV031("POST", "/ui/api/auth/step-up", JSON.stringify({ password: "operator-system-pw" }), { "Content-Type": "application/json" })).status, 200);
  const v031Res = await askV031("POST", "/ui/api/system/restore", Buffer.from(fixture("v0.3.1.db")), { "Content-Type": "application/octet-stream" });
  assert.equal(v031Res.status, 200, v031Res.body);
  const parsedV031 = JSON.parse(v031Res.body) as { needs_setup: boolean; setup_token: string; setup_path: string };
  assert.equal(parsedV031.needs_setup, true);
  assert.equal(parsedV031.setup_path, `/ui/setup/${parsedV031.setup_token}`);
  assert.match(v031Log, new RegExp(`msg="dashboard setup required" url=http://kman\\.localhost:9/ui/setup/${parsedV031.setup_token}`));
  assert.equal(logText, "");
});
