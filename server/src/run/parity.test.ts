// End-to-end parity, upgrade, rollback, and F8 rekey-scrubbing tests against the built Node executable.
//
// SPEC §1 eight-invariant test map:
//   1. Master key never in data dir:
//      - e2e/ts/refuse.test.ts (key file, symlink, env key inside data dir)
//      - e2e/ts/init.test.ts ("a data directory that holds the master key is refused at setup")
//      - server/src/cmd/config.test.ts
//   2. Every mutation goes through admin, one transaction, audited with its actor:
//      - server/src/admin/service.test.ts ("a command commits its change with an audit entry...", "a change that nobody audits is refused", "nobody can run a command, or read, without saying who they are")
//      - e2e/ts/admin.test.ts ("an admin token is created, used, revoked and audited")
//   3. Credentials never shown after entry; key secrets & admin tokens shown once:
//      - e2e/ts/secrets.test.ts ("planted secrets appear only where they are meant to")
//      - e2e/ts/upstream.test.ts ("a credential reaches no output, log or file in the clear")
//      - e2e/ts/key.test.ts ("a key survives a restart, and its secret is shown once")
//      - server/src/admin/service.test.ts ("no secret is in the audit log, whatever is done with it")
//   4. Capped or allowlisted keys never forward an unmetered request:
//      - server/src/meter/meter.test.ts ("regression F1: a strict key never forwards a request with no model")
//      - server/src/gateway/spend.test.ts ("regression F1: a capped key cannot skip its cap by sending no model")
//      - e2e/ts/spend.test.ts ("regression F1: a request with no model is refused on a capped key")
//   5. Request path takes no locks and reads an immutable snapshot:
//      - server/src/registry/registry.test.ts ("SPEC invariant 5: lookups see only whole, immutable snapshots across interleaved updates")
//   6. No network call the operator didn't configure or ask for:
//      - server/gates/offline.test.ts (pricing & policy offline checks)
//      - e2e/ts/price.test.ts ("reading prices makes no outbound call")
//      - e2e/ts/dayone.test.ts ("nothing contacts GitHub unless the operator runs the check")
//      - e2e/ts/gateway.test.ts ("a proxy in the environment is not used")
//      - scripts/record-network.sh server/build/kman (0 packets off-machine)
//   7. Price data changes only with a release or an audited override:
//      - e2e/ts/price.test.ts ("a price override survives a restart and is audited")
//      - server/src/admin/prices.test.ts ("a change is audited with what was there...")
//      - server/gates/offline.test.ts ("pricing can't reach the network")
//   8. No listener is public by default; plain HTTP off loopback refused; dashboard never signs in over plain HTTP to non-loopback:
//      - e2e/ts/refuse.test.ts (plain HTTP on public admin addresses refused)
//      - e2e/ts/serve.test.ts ("both listeners bind to loopback")
//      - server/src/dashboard/uiapi.test.ts ("only requests to the dashboard's host and from its own page are taken...")
//      - server/src/run/dashboard.test.ts ("over TLS the dashboard is served on HTTP/2, with a cookie that is bound to its host")
//
// Regression test map (F1-F9):
//   - F1 (modelless bypass): server/src/meter/meter.test.ts, server/src/gateway/spend.test.ts, e2e/ts/spend.test.ts
//   - F2 (errors charge caps): server/src/meter/meter.test.ts, server/src/gateway/spend.test.ts, e2e/ts/spend.test.ts
//   - F3 (counters only for capped keys): server/src/meter/meter.test.ts, server/src/gateway/spend.test.ts
//   - F4 (rotation keeps key/spend/policy/history): server/src/admin/rotation.test.ts, e2e/ts/rotation.test.ts
//   - F5 (dry-run never resets): unshipped in both Go and Node (auto-disable not implemented)
//   - F6 (unbounded limiter maps): server/src/gateway/policy.test.ts
//   - F7 (hung alert channel): server/src/alerts/alerts.test.ts
//   - F8 (rekey leaves nothing of old data key): server/src/run/parity.test.ts (below)
//   - F9 (auto-disable bypassing admin): unshipped in both Go and Node (auto-disable not implemented)

import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test, type TestContext } from "node:test";
import { Browser, json, password, request, type Reply } from "../../testing/dashboard.ts";
import { fixture, fixtureKey, fixtures, tempDir } from "../../testing/files.ts";
import { adoptOpenAI, type Install } from "../../testing/install.ts";
import { cleanEnv, exe, run, Serving } from "../../testing/kman.ts";

const lastRelease = process.env["KMAN_LAST_RELEASE_BIN"];
const fixedOrigin = "http://kman.localhost:9";
const expectedFixtures = ["v0.1.0.db", "v0.3.0-rc.1.db", "v0.3.0.db", "v0.3.1.db", "v0.4.0-rc.1.db", "v0.4.0.db"];
const tzEnv = (): Record<string, string> => (process.env["TZ"] ? { TZ: process.env["TZ"] } : {});

// 400 bytes of JSON body: 100 input tokens estimated (400 / 4) + 1000 max output * 2 = 2100 microdollars reserved.
const meteredBody = JSON.stringify({ model: "m", input: "x".repeat(376) });
const reservationMicro = 2100;
const requestCostMicro = 70; // 50 prompt * 1 + 10 completion * 2
const meteredReply = '{"model":"m","usage":{"prompt_tokens":50,"completion_tokens":10}}';

function ownInstall(t: TestContext, database?: string): Install {
  const dir = tempDir(t);
  const [config, data] = [path.join(dir, "config"), path.join(dir, "data")];
  fs.mkdirSync(config, { mode: 0o700 });
  fs.mkdirSync(data, { mode: 0o700 });
  const keyFile = path.join(config, "master.key");
  fs.writeFileSync(keyFile, fs.readFileSync(fixtureKey), { mode: 0o600 });
  if (database) fs.writeFileSync(path.join(data, "kman.db"), fixture(database), { mode: 0o600 });
  fs.writeFileSync(
    path.join(config, "kman.yaml"),
    `data_dir: ${data}\nkey_source: file\nmaster_key_file: ${keyFile}\nproxy_listen: 127.0.0.1:0\nadmin_listen: 127.0.0.1:0\ndashboard:\n  url: ${fixedOrigin}\n`,
    { mode: 0o600 },
  );
  return { dir, data, config, env: { HOME: dir, ...tzEnv() } };
}

function serveAt(t: TestContext, home: Install, file = exe): Serving {
  return new Serving(t, ["serve", "--config-dir", home.config], home.env, file);
}

async function openMock(t: TestContext, replyBody = meteredReply) {
  const seenAuth: string[] = [];
  const server = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization ?? "");
    req.resume().on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(replyBody) }).end(replyBody);
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return { port: (server.address() as AddressInfo).port, seenAuth };
}

async function setupOperator(kman: Serving, adminAddr: string) {
  const [, token] = await kman.logged(/msg="dashboard setup required" url=\S+\/ui\/setup\/(\S+)\n/);
  const browser = new Browser(adminAddr, fixedOrigin);
  assert.equal((await browser.ask("POST", `/ui/api/auth/setup/${token}`, { password })).status, 200);
  assert.equal((await browser.ask("POST", "/ui/api/auth/step-up", { password })).status, 200);
  const { secret: ownerToken } = json<{ secret: string }>(await browser.ask("POST", "/ui/api/v1/admin-tokens", { name: "parity-owner" }));
  const api = (method: string, reqPath: string, body?: unknown): Promise<Reply> =>
    request(adminAddr, `/admin/v1${reqPath}`, { method, headers: { Authorization: `Bearer ${ownerToken}` }, body });
  return { browser, ownerToken, api };
}

function withDb<T>(dataDir: string, use: (db: DatabaseSync) => T, readOnly = false): T {
  const db = new DatabaseSync(path.join(dataDir, "kman.db"), { readOnly, timeout: 5000 });
  try {
    return use(db);
  } finally {
    db.close();
  }
}

async function waitUntil(check: () => boolean, message: string, timeoutMs = 10_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(message);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      server.close((err) => (err ? reject(err) : resolve(address.port)));
    });
  });
}

type FixtureSnapshot = {
  userVersion: number;
  installId: string;
  upstreams: number;
  liveUpstreams: number;
  credentials: number;
  liveCredentials: number;
  keys: { key_id: string; name: string; status: string; policy_json: string; policy_version: number }[];
  keySecrets: number;
  overrides: number;
  settings: number;
  adminTokens: number;
  audit: number;
  spend: { key_id: string; day: string; cost_micro: bigint; estimated_micro: bigint; requests: bigint; unmetered_requests: bigint }[];
};

function snapshotFixture(dataDir: string): FixtureSnapshot {
  return withDb(
    dataDir,
    (db) => {
      const count = (table: string, where = "") => Number((db.prepare(`SELECT count(*) AS n FROM ${table}${where}`).get() as { n: number }).n);
      const spendStmt = db.prepare("SELECT key_id, day, cost_micro, estimated_micro, requests, unmetered_requests FROM spend_daily ORDER BY key_id, day");
      spendStmt.setReadBigInts(true);
      return {
        userVersion: Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version),
        installId: String((db.prepare("SELECT install_id FROM meta").get() as { install_id: string }).install_id),
        upstreams: count("upstreams"),
        liveUpstreams: count("upstreams", " WHERE deleted_at IS NULL"),
        credentials: count("credentials"),
        liveCredentials: count("credentials", " WHERE deleted_at IS NULL"),
        keys: db
          .prepare("SELECT key_id, name, status, policy_json, policy_version FROM virtual_keys ORDER BY key_id")
          .all()
          .map((row) => ({
            key_id: String(row["key_id"]),
            name: row["name"] === null || row["name"] === undefined ? "" : String(row["name"]),
            status: String(row["status"]),
            policy_json: String(row["policy_json"]),
            policy_version: Number(row["policy_version"]),
          })),
        keySecrets: count("key_secrets"),
        overrides: count("price_overrides"),
        settings: count("settings"),
        adminTokens: count("admin_tokens"),
        audit: count("audit_log"),
        spend: spendStmt.all().map((row) => ({
          key_id: String(row["key_id"]),
          day: String(row["day"]),
          cost_micro: row["cost_micro"] as bigint,
          estimated_micro: row["estimated_micro"] as bigint,
          requests: row["requests"] as bigint,
          unmetered_requests: row["unmetered_requests"] as bigint,
        })),
      };
    },
    true,
  );
}

test("regression F8: online rekey leaves nothing of the old data key", { timeout: 60_000 }, async (t) => {
  const activeSecret = "sk-f8-active-secret-0123456789ABCDEF";
  const deletedSecret = "sk-f8-deleted-secret-9876543210FEDCBA";
  const mock = await openMock(t, '{"ok":true}');
  const home = ownInstall(t, "v0.4.0.db");

  const first = serveAt(t, home);
  const firstOp = await setupOperator(first, await first.address("admin"));
  json(await firstOp.api("POST", "/upstreams", { name: "f8", preset: "openai", host: "127.0.0.1", port: mock.port, tls: false }));
  const activeCred = json<{ id: string }>(await firstOp.api("POST", "/credentials", { name: "active", upstream: "f8", secret: activeSecret }));
  const deletedCred = json<{ id: string }>(await firstOp.api("POST", "/credentials", { name: "gone", upstream: "f8", secret: deletedSecret }));
  json(await firstOp.api("DELETE", `/credentials/${deletedCred.id}`));
  json(await firstOp.api("POST", "/channels", { name: "f8-hook", kind: "webhook", url: `http://127.0.0.1:${mock.port}/hook` }));
  const appKey = json<{ secret: string }>(await firstOp.api("POST", "/keys", { name: "f8-app", upstream: "f8", credential: activeCred.id }));
  assert.equal(await first.stop(), 0);

  const old = withDb(home.data, (db) => {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const dk = db.prepare("SELECT dek_id, wrapped, nonce FROM data_keys WHERE retired_at IS NULL").get() as { dek_id: string; wrapped: Uint8Array; nonce: Uint8Array };
    const active = db.prepare("SELECT ciphertext FROM credentials WHERE id = ?").get(activeCred.id) as { ciphertext: Uint8Array };
    const deleted = db.prepare("SELECT ciphertext FROM credentials WHERE id = ?").get(deletedCred.id) as { ciphertext: Uint8Array };
    const channel = db.prepare("SELECT config_ciphertext FROM alert_channels WHERE name = 'f8-hook' AND deleted_at IS NULL").get() as { config_ciphertext: Uint8Array };
    return {
      id: dk.dek_id,
      wrapped: Buffer.from(dk.wrapped),
      nonce: Buffer.from(dk.nonce),
      activeCipher: Buffer.from(active.ciphertext),
      deletedCipher: Buffer.from(deleted.ciphertext),
      channelCipher: Buffer.from(channel.config_ciphertext),
    };
  });

  const kman = serveAt(t, home);
  const adminAddr = await kman.address("admin");
  const browser = new Browser(adminAddr, fixedOrigin);
  assert.equal((await browser.ask("POST", "/ui/api/auth/login", { password })).status, 200);
  assert.equal((await browser.ask("POST", "/ui/api/auth/step-up", { password })).status, 200);
  const rekeyed = json<{ ok: boolean; secrets: number }>(await browser.ask("POST", "/ui/api/system/rekey", {}));
  assert.ok(rekeyed.ok && rekeyed.secrets >= 2, JSON.stringify(rekeyed));
  assert.equal(await kman.stop(), 0);

  const after = withDb(
    home.data,
    (db) => {
      const dataKeyRows = Number((db.prepare("SELECT count(*) AS n FROM data_keys").get() as { n: number }).n);
      const dk = db.prepare("SELECT dek_id FROM data_keys").get() as { dek_id: string };
      const staleCreds = Number((db.prepare("SELECT count(*) AS n FROM credentials WHERE dek_id <> ?").get(dk.dek_id) as { n: number }).n);
      const activeCipher = Buffer.from((db.prepare("SELECT ciphertext FROM credentials WHERE id = ?").get(activeCred.id) as { ciphertext: Uint8Array }).ciphertext);
      return { dataKeyRows, newId: dk.dek_id, staleCreds, activeCipher };
    },
    true,
  );
  assert.equal(after.dataKeyRows, 1);
  assert.notEqual(after.newId, old.id);
  assert.equal(after.staleCreds, 0);
  assert.notDeepEqual(after.activeCipher, old.activeCipher);

  const needles: [string, Buffer][] = [
    ["old wrapped data key", old.wrapped],
    ["old data key nonce", old.nonce],
    ["old active credential ciphertext", old.activeCipher],
    ["old deleted credential ciphertext", old.deletedCipher],
    ["old alert channel ciphertext", old.channelCipher],
  ];
  for (const name of fs.readdirSync(home.data)) {
    const full = path.join(home.data, name);
    if (!fs.statSync(full).isFile()) continue;
    const bytes = fs.readFileSync(full);
    for (const [label, needle] of needles) {
      assert.equal(bytes.includes(needle), false, `${name} still contains ${label}`);
    }
  }

  // Verify the rekeyed credential still decrypts and forwards accurately on the next start.
  const verify = serveAt(t, home);
  const proxyAddr = await verify.address("proxy");
  const resp = await request(proxyAddr, "/v1/models", { headers: { Authorization: `Bearer ${appKey.secret}` } });
  assert.equal(resp.status, 200, resp.body);
  assert.equal(mock.seenAuth.at(-1), `Bearer ${activeSecret}`);
  assert.equal(await verify.stop(), 0);
});

describe("every released database fixture upgrades through the Node executable with its data intact", { concurrency: 2 }, () => {
  test("all six released fixtures are present", () => {
    for (const name of expectedFixtures) {
      assert.ok(fixtures.includes(name), `missing expected fixture ${name} in ${JSON.stringify(fixtures)}`);
    }
  });

  for (const name of [...fixtures].sort()) {
    test(name, async (st) => {
      const mock = await openMock(st, '{"model":"gpt-4o-mini","usage":{"prompt_tokens":10,"completion_tokens":5}}');
      const home = ownInstall(st, name);
      const before = snapshotFixture(home.data);
      const [adoptedSecret] = adoptOpenAI(home, { host: "127.0.0.1", port: mock.port, tls: false }, "{}");

      const kman = serveAt(st, home);
      const [proxyAddr, adminAddr] = [await kman.address("proxy"), await kman.address("admin")];
      const preBackup = path.join(home.data, "kman.db.pre-0004");
      if (before.userVersion < 4) {
        assert.equal(fs.existsSync(preBackup), true, `${name} must create kman.db.pre-0004`);
        if (process.platform !== "win32") assert.equal(fs.statSync(preBackup).mode & 0o777, 0o600);
        const backupDb = new DatabaseSync(preBackup, { readOnly: true });
        let backupVersion: number;
        try {
          backupVersion = Number(backupDb.prepare("PRAGMA user_version").get()!["user_version"]);
        } finally {
          backupDb.close();
        }
        assert.equal(backupVersion, before.userVersion);
      } else {
        assert.equal(fs.existsSync(preBackup), false, `${name} already at schema 4 must not create kman.db.pre-0004`);
      }

      const op = await setupOperator(kman, adminAddr);
      const upstreams = json<{ upstreams: { name: string; credentials?: { id: string }[] }[] }>(await op.api("GET", "/upstreams")).upstreams;
      assert.equal(upstreams.length, before.liveUpstreams);
      assert.equal(upstreams.reduce((sum, u) => sum + (u.credentials?.length ?? 0), 0), before.liveCredentials);

      const keys = json<{ keys: { id: string; name?: string; status: string; policy: Record<string, unknown> }[] }>(await op.api("GET", "/keys")).keys;
      assert.equal(keys.length, before.keys.length + 1);
      for (const expectedKey of before.keys) {
        const found = keys.find((k) => k.id === expectedKey.key_id);
        assert.ok(found, `${name}: missing key ${expectedKey.key_id}`);
        assert.deepEqual([found.name ?? "", found.status], [expectedKey.name, expectedKey.status]);
        assert.deepEqual(found.policy, JSON.parse(expectedKey.policy_json));
      }

      const prices = json<{ overrides: unknown[] }>(await op.api("GET", "/prices"));
      assert.equal(prices.overrides.length, before.overrides);
      assert.equal((await op.api("GET", "/settings")).status, 200);
      const tokens = json<{ tokens: unknown[] }>(await op.api("GET", "/admin-tokens")).tokens;
      assert.equal(tokens.length, before.adminTokens + 1);
      const audit = json<{ entries: unknown[] }>(await op.api("GET", "/audit?limit=100")).entries;
      assert.ok(audit.length >= before.audit, `${audit.length} < ${before.audit}`);

      // The Go-sealed credential from the released fixture decrypts and proxies traffic under Node.
      const proxied = await request(proxyAddr, "/v1/models", { headers: { Authorization: `Bearer ${adoptedSecret}` } });
      assert.equal(proxied.status, 200, proxied.body);
      assert.match(mock.seenAuth.at(-1) ?? "", /^Bearer .*fixture/);

      assert.equal(await kman.stop(), 0);

      const after = snapshotFixture(home.data);
      assert.equal(after.userVersion, 4);
      assert.equal(after.installId, before.installId);
      assert.equal(after.upstreams, before.upstreams);
      assert.equal(after.credentials, before.credentials);
      const fixtureKeyIds = new Set(before.keys.map((k) => k.key_id));
      assert.deepEqual(
        after.spend.filter((row) => fixtureKeyIds.has(row.key_id)),
        before.spend,
      );
    });
  }
});

describe("older fixtures with seeded events backfill places, learning and callers, and v0.4.0 state survives intact", { concurrency: 2 }, () => {
  const day = 86_400_000;
  const start = Math.floor(Date.now() / day) * day - 2 * day;
  for (const name of ["v0.1.0.db", "v0.3.1.db"]) {
    test(`backfill ${name}`, async (st) => {
      const home = ownInstall(st, name);
      const keyId = withDb(home.data, (db) => {
        const id = String((db.prepare("SELECT key_id FROM virtual_keys WHERE status = 'active' ORDER BY key_id LIMIT 1").get() as { key_id: string }).key_id);
        const hasClient = Number(db.prepare("SELECT count(*) AS n FROM pragma_table_info('events') WHERE name = 'client'").get()!["n"]) === 1;
        const sql = `INSERT INTO events (ts, key_id, kind, client_ip, country, asn, status${hasClient ? ", client" : ""}) VALUES (?, ?, 'request', '203.0.113.7', 'DE', 3320, 200${hasClient ? ", 'curl/8'" : ""})`;
        db.prepare(sql).run(BigInt(start), id);
        return id;
      });
      const kman = serveAt(st, home);
      const op = await setupOperator(kman, await kman.address("admin"));
      json(await op.api("PATCH", "/settings", { expose_client_addresses: true }));
      const events = json<{ events: { key_id?: string; country?: string }[] }>(await op.api("GET", "/events?limit=10")).events;
      assert.equal(events.length, 1);
      assert.deepEqual([events[0].key_id, events[0].country], [keyId, "DE"]);
      if (name === "v0.1.0.db") {
        // Migration 0002 backfills baseline_places and key_learning from schema 1 events.
        const places = json<{ places: { kind: string; value: string }[] }>(await op.api("GET", `/keys/${keyId}/places`)).places;
        assert.ok(places.some((p) => p.kind === "country" && p.value === "DE"), JSON.stringify(places));
        assert.ok(places.some((p) => p.kind === "asn" && p.value === "3320"), JSON.stringify(places));
        assert.ok(places.some((p) => p.kind === "network" && p.value === "203.0.113.0/24"), JSON.stringify(places));
      }
      // Migration 0003 backfills caller_buckets from both schema 1 and schema 2 events.
      const callers = json<{ callers: unknown[] }>(await op.api("GET", `/keys/${keyId}/callers`)).callers;
      assert.equal(callers.length, 1);
      assert.equal(await kman.stop(), 0);
    });
  }

  test("rich v0.4.0 install upgrades into Node", { skip: !lastRelease && "set KMAN_LAST_RELEASE_BIN to v0.4.0" }, async (st) => {
    const mock = await openMock(st);
    const home = ownInstall(st, "v0.4.0.db");
    const old = serveAt(st, home, lastRelease);
    const [oldProxy, oldAdmin] = [await old.address("proxy"), await old.address("admin")];
    const oldOp = await setupOperator(old, oldAdmin);
    json(await oldOp.api("POST", "/upstreams", { name: "up04", preset: "openai", host: "127.0.0.1", port: mock.port, tls: false, credential: { name: "c04", secret: "sk-v04-cred-0123456789" } }));
    const appKey = json<{ key: { id: string }; secret: string }>(await oldOp.api("POST", "/keys", { name: "app04", upstream: "up04" }));
    const canary = json<{ canary: { id: string }; secret: string }>(await oldOp.api("POST", "/canaries", { name: "decoy04", planted: "v0.4.0 repo" }));
    json(await oldOp.api("POST", "/known-sources", { kind: "country", value: "FR", label: "paris" }));
    assert.equal((await request(oldProxy, "/v1/models", { headers: { Authorization: `Bearer ${appKey.secret}` } })).status, 200);
    assert.equal((await request(oldProxy, "/v1/models", { headers: { Authorization: `Bearer ${canary.secret}` } })).status, 401);
    await waitUntil(
      () =>
        withDb(
          home.data,
          (db) => Number(db.prepare("SELECT count(*) AS n FROM incidents").get()!["n"]) >= 1 && Number(db.prepare("SELECT count(*) AS n FROM events WHERE key_id = ?").get(appKey.key.id)!["n"]) >= 1,
          true,
        ),
      "v0.4.0 did not flush incident and event before stop",
    );
    assert.equal(await old.stop(), 0);

    const node = serveAt(st, home, exe);
    const nodeAdmin = await node.address("admin");
    assert.doesNotMatch(node.log, /migrating/);
    // Both the existing session cookie and password login continue to work.
    const sameSession = new Browser(nodeAdmin, fixedOrigin);
    sameSession.cookie = oldOp.browser.cookie;
    assert.equal(json<{ authenticated: boolean }>(await sameSession.ask("GET", "/ui/api/auth/status")).authenticated, true);
    const freshLogin = new Browser(nodeAdmin, fixedOrigin);
    assert.equal((await freshLogin.ask("POST", "/ui/api/auth/login", { password })).status, 200);

    const api = (reqPath: string) => request(nodeAdmin, `/admin/v1${reqPath}`, { headers: { Authorization: `Bearer ${oldOp.ownerToken}` } });
    assert.equal(json<{ canaries: { id: string }[] }>(await api("/canaries")).canaries.some((c) => c.id === canary.canary.id), true);
    assert.ok(json<{ incidents: unknown[] }>(await api("/incidents")).incidents.length >= 1);
    assert.equal(json<{ known_sources: { value: string }[] }>(await api("/known-sources")).known_sources.some((s) => s.value === "FR"), true);
    assert.ok(json<{ places: unknown[] }>(await api(`/keys/${appKey.key.id}/places`)).places.length >= 1);
    assert.ok(json<{ events: unknown[] }>(await api("/events?limit=50")).events.length >= 1);
    assert.equal(await node.stop(), 0);
  });
});

test(
  "a directory initialized, used and mutated by the Node build opens in v0.4.0 and still serves, meters, enforces policy and decrypts",
  { skip: !lastRelease && "set KMAN_LAST_RELEASE_BIN to v0.4.0", timeout: 120_000 },
  async (t) => {
    const mock = await openMock(t);
    const initialCred = "sk-node-initial-secret-000111222";
    const rotatedCred = "sk-node-rotated-secret-999888777";
    const dir = tempDir(t);
    const [config, data] = [path.join(dir, "config"), path.join(dir, "data")];
    fs.mkdirSync(config, { mode: 0o700 });
    const keyFile = path.join(config, "master.key");
    const generated = await run(exe, ["keygen"], { env: cleanEnv({ HOME: dir, ...tzEnv() }) });
    assert.equal(generated.code, 0, generated.stderr);
    fs.writeFileSync(keyFile, generated.stdout, { mode: 0o600 });

    const adminPort = await freePort();
    const home: Install = {
      dir,
      config,
      data,
      env: {
        HOME: dir,
        KMAN_MASTER_KEY_FILE: keyFile,
        KMAN_DATA_DIR: data,
        KMAN_PROXY_LISTEN: "127.0.0.1:0",
        KMAN_ADMIN_LISTEN: `127.0.0.1:${adminPort}`,
        ...tzEnv(),
      },
    };

    // Initialize and mutate everything exclusively with the built Node executable.
    const node = serveAt(t, home, exe);
    const [nodeProxy, nodeAdmin] = [await node.address("proxy"), await node.address("admin")];
    const nodeOrigin = `http://kman.localhost:${nodeAdmin.slice(nodeAdmin.lastIndexOf(":") + 1)}`;
    const [, setupToken] = await node.logged(/msg="dashboard setup required" url=\S+\/ui\/setup\/(\S+)\n/);
    const browser = new Browser(nodeAdmin, nodeOrigin);
    assert.equal((await browser.ask("POST", `/ui/api/auth/setup/${setupToken}`, { password })).status, 200);
    assert.equal((await browser.ask("POST", "/ui/api/auth/step-up", { password })).status, 200);
    const { secret: ownerToken } = json<{ secret: string }>(await browser.ask("POST", "/ui/api/v1/admin-tokens", { name: "parity-owner" }));
    const nodeApi = (method: string, reqPath: string, body?: unknown): Promise<Reply> =>
      request(nodeAdmin, `/admin/v1${reqPath}`, { method, headers: { Authorization: `Bearer ${ownerToken}` }, body });

    const up = json<{ credentials: { id: string }[] }>(
      await nodeApi("POST", "/upstreams", {
        name: "local",
        preset: "openai",
        host: "127.0.0.1",
        port: mock.port,
        tls: false,
        credential: { name: "main", secret: initialCred },
      }),
    );
    json(await nodeApi("PATCH", `/credentials/${up.credentials[0].id}`, { secret: rotatedCred }));
    // Rekey so both master.key and the active DEK are freshly generated and sealed by Node.
    const rekeyed = json<{ ok: boolean; secrets: number }>(await browser.ask("POST", "/ui/api/system/rekey", {}));
    assert.ok(rekeyed.ok && rekeyed.secrets >= 1, JSON.stringify(rekeyed));
    json(await nodeApi("PUT", "/price-overrides", { model: "m", input_micro: 1_000_000, output_micro: 2_000_000, max_output: 1000 }));

    // Room for 4 requests (4 * 70 = 280) with reservation 2100: 4th passes at 210+2100=2310, 5th fails at 280+2100=2380.
    const capped = json<{ key: { id: string }; secret: string }>(
      await nodeApi("POST", "/keys", {
        name: "capped",
        upstream: "local",
        policy: { daily_cap_micro: 2310, allowed_models: ["m"], allowed_paths: ["POST /v1/chat/completions"] },
      }),
    );
    const rot = json<{ key: { id: string }; secret: string }>(await nodeApi("POST", "/keys", { name: "rot", upstream: "local" }));
    const rotated = json<{ secret: string }>(await nodeApi("POST", `/keys/${rot.key.id}/rotate`, { grace_seconds: 0 }));
    const canary = json<{ canary: { id: string }; secret: string }>(await nodeApi("POST", "/canaries", { name: "decoy", planted: "node rollback" }));
    json(await nodeApi("POST", "/known-sources", { kind: "country", value: "DE", label: "office" }));

    const sendChat = (proxy: string, secret: string, body = meteredBody) =>
      request(proxy, "/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${secret}` }, body });
    for (let i = 0; i < 2; i++) assert.equal((await sendChat(nodeProxy, capped.secret)).status, 200);
    assert.equal(mock.seenAuth.at(-1), `Bearer ${rotatedCred}`);
    assert.equal((await request(nodeProxy, "/v1/models", { headers: { Authorization: `Bearer ${canary.secret}` } })).status, 401);

    await waitUntil(
      () =>
        withDb(
          data,
          (db) => {
            const spend = Number(db.prepare("SELECT total(requests) AS n FROM spend_daily WHERE key_id = ?").get(capped.key.id)!["n"]);
            const incidents = Number(db.prepare("SELECT count(*) AS n FROM incidents").get()!["n"]);
            return spend >= 2 && incidents >= 1;
          },
          true,
        ),
      "Node did not flush spend and incident before rollback stop",
    );
    assert.equal(await node.stop(), 0);

    // Roll back to the last Go release (v0.4.0) on the exact same untouched config and data dirs.
    mock.seenAuth.length = 0;
    const oldHome: Install = { dir, config, data, env: { HOME: dir, ...tzEnv() } };
    const old = serveAt(t, oldHome, lastRelease);
    const [oldProxy, oldAdmin] = [await old.address("proxy"), await old.address("admin")];
    assert.doesNotMatch(old.log, /migrating/);
    const oldOrigin = `http://kman.localhost:${oldAdmin.slice(oldAdmin.lastIndexOf(":") + 1)}`;

    const oldSession = new Browser(oldAdmin, oldOrigin);
    oldSession.cookie = browser.cookie;
    const oldStatus = await oldSession.ask("GET", "/ui/api/auth/status");
    assert.equal(json<{ authenticated: boolean }>(oldStatus).authenticated, true, `node cookie=${Boolean(browser.cookie)} status=${oldStatus.status} body=${oldStatus.body}`);
    const relogin = new Browser(oldAdmin, oldOrigin);
    assert.equal((await relogin.ask("POST", "/ui/api/auth/login", { password })).status, 200);
    const oldApi = (reqPath: string) => request(oldAdmin, `/admin/v1${reqPath}`, { headers: { Authorization: `Bearer ${ownerToken}` } });
    assert.equal((await oldApi("/keys")).status, 200);

    // Decryption & proxying under v0.4.0 with the Node-rotated credential and Node-rekeyed data key.
    assert.equal((await sendChat(oldProxy, capped.secret)).status, 200);
    assert.equal(mock.seenAuth.at(-1), `Bearer ${rotatedCred}`);

    // Policy enforcement under v0.4.0.
    const badPath = await request(oldProxy, "/v1/models", { headers: { Authorization: `Bearer ${capped.secret}` } });
    assert.deepEqual([badPath.status, badPath.headers["x-kman-error"]], [403, "path_not_allowed"]);
    const badModel = await sendChat(oldProxy, capped.secret, '{"model":"other"}');
    assert.deepEqual([badModel.status, badModel.headers["x-kman-error"]], [403, "model_not_allowed"]);
    const noModel = await sendChat(oldProxy, capped.secret, "{}");
    assert.deepEqual([noModel.status, noModel.headers["x-kman-error"]], [403, "unmetered_request"]);

    // Spend continuity and cap enforcement under v0.4.0.
    assert.equal((await sendChat(oldProxy, capped.secret)).status, 200);
    const overCap = await sendChat(oldProxy, capped.secret);
    assert.deepEqual([overCap.status, overCap.headers["x-kman-error"]], [403, "spend_cap_reached"]);
    const cappedAfter = json<{ spend: { today: { cost_micro: number; requests: number } } }>(await oldApi(`/keys/${capped.key.id}`));
    assert.deepEqual([cappedAfter.spend.today.cost_micro, cappedAfter.spend.today.requests], [4 * requestCostMicro, 4]);
    assert.ok(cappedAfter.spend.today.cost_micro + reservationMicro > 2310);

    // Rotated key state, canary, incident, known source and audit log all survive under v0.4.0.
    const oldSecretReply = await sendChat(oldProxy, rot.secret);
    assert.deepEqual([oldSecretReply.status, oldSecretReply.headers["x-kman-error"]], [401, "invalid_key"]);
    assert.equal((await sendChat(oldProxy, rotated.secret)).status, 200);
    assert.equal(json<{ canaries: { id: string }[] }>(await oldApi("/canaries")).canaries.some((c) => c.id === canary.canary.id), true);
    assert.ok(json<{ incidents: unknown[] }>(await oldApi("/incidents")).incidents.length >= 1);
    assert.equal(json<{ known_sources: { value: string }[] }>(await oldApi("/known-sources")).known_sources.some((s) => s.value === "DE"), true);
    assert.ok(json<{ entries: unknown[] }>(await oldApi("/audit?limit=100")).entries.length >= 10);

    await waitUntil(
      () => withDb(data, (db) => Number(db.prepare("SELECT total(requests) AS n FROM spend_daily WHERE key_id = ?").get(capped.key.id)!["n"]) >= 4, true),
      "v0.4.0 did not flush updated spend before stop",
    );
    assert.equal(await old.stop(), 0);

    // Re-open in Node once more to verify forward continuity after rollback.
    const again = serveAt(t, oldHome, exe);
    const [againProxy, againAdmin] = [await again.address("proxy"), await again.address("admin")];
    const againKey = json<{ spend: { today: { cost_micro: number; requests: number } } }>(
      await request(againAdmin, `/admin/v1/keys/${capped.key.id}`, { headers: { Authorization: `Bearer ${ownerToken}` } }),
    );
    assert.deepEqual([againKey.spend.today.cost_micro, againKey.spend.today.requests], [4 * requestCostMicro, 4]);
    const stillCapped = await sendChat(againProxy, capped.secret);
    assert.deepEqual([stillCapped.status, stillCapped.headers["x-kman-error"]], [403, "spend_cap_reached"]);
    assert.equal(await again.stop(), 0);
  },
);
