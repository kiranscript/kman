// Creates the shared benchmark install (TLS cert, master key, upstream, capped keys, and seeded SQLite history).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { selfSigned } from "../cert.ts";
import { adminRequest, call, freePort, goBin, makeBenchDir, nodeBin, sleep, startServer, type Install, type Kind } from "./lib.ts";

export interface SetupOptions {
  events?: number;
  keys?: number;
  mockPort?: number;
}

export async function setupInstall(benchRoot: string, options: SetupOptions = {}): Promise<Install> {
  const events = options.events ?? 400_000;
  const keyCount = options.keys ?? 520;
  const mockPort = options.mockPort ?? (await freePort());
  const base = path.join(benchRoot, "base");
  const configDir = path.join(base, "config");
  const dataDir = path.join(base, "data");
  fs.rmSync(base, { recursive: true, force: true });
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const { cert_file } = selfSigned(base, "localhost");
  const kind: Kind = goBin && fs.existsSync(goBin) ? "go" : "fast";
  const keygenBin = kind === "go" ? goBin : nodeBin;
  const keyFile = path.join(configDir, "master.key");
  fs.writeFileSync(keyFile, execFileSync(keygenBin, ["keygen"]), { mode: 0o600 });

  const [proxyPort, adminPort] = [await freePort(), await freePort()];
  const server = await startServer(kind, base, proxyPort, cert_file, {
    KMAN_MASTER_KEY_FILE: keyFile,
    KMAN_DATA_DIR: dataDir,
    KMAN_PROXY_LISTEN: `127.0.0.1:${proxyPort}`,
    KMAN_ADMIN_LISTEN: `127.0.0.1:${adminPort}`,
  });

  let setupToken = "";
  for (let i = 0; i < 200; i++) {
    const match = /url=\S+\/ui\/setup\/(\S+)/.exec(server.log());
    if (match) {
      setupToken = match[1].replace(/"$/, "");
      break;
    }
    await sleep(25);
  }
  assert.ok(setupToken !== "", `no setup token logged:\n${server.log()}`);

  const password = crypto.randomBytes(18).toString("base64url");
  const origin = `http://kman.localhost:${adminPort}`;
  const webHeaders = {
    Host: `kman.localhost:${adminPort}`,
    Origin: origin,
    "Sec-Fetch-Site": "same-origin",
    "Content-Type": "application/json",
  };
  const ui = async (reqPath: string, body: unknown, cookie = "") => {
    const res = await call(
      { port: adminPort, method: "POST", path: `/ui/api${reqPath}`, headers: { ...webHeaders, ...(cookie ? { Cookie: cookie } : {}) } },
      JSON.stringify(body),
    );
    assert.ok(res.status < 300, `${reqPath}: ${res.status} ${res.body.toString("utf8")}`);
    return res;
  };
  const r1 = await ui(`/auth/setup/${setupToken}`, { password });
  const cookie = (r1.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
  await ui("/auth/step-up", { password }, cookie);
  const made = JSON.parse((await ui("/v1/admin-tokens", { name: "bench" }, cookie)).body.toString("utf8")) as { secret: string };
  const adminToken = made.secret;

  await adminRequest(adminPort, adminToken, "PATCH", "/settings", { expose_client_addresses: true });
  await adminRequest(adminPort, adminToken, "POST", "/upstreams", {
    name: "openai-mock",
    profile: "openai",
    host: "localhost",
    port: mockPort,
    tls: true,
    path_allowlist: ["* /**"],
    credential: { name: "main", secret: "sk-mock-openai-0123456789" },
  });

  const keys: Install["keys"] = [];
  const bigCap = { daily_cap_micro: 1_000_000_000_000, monthly_cap_micro: 10_000_000_000_000 };
  for (let i = 0; i < keyCount; i++) {
    const name = `load-${i}`;
    const created = (await adminRequest(adminPort, adminToken, "POST", "/keys", { name, upstream: "openai-mock", policy: bigCap })) as {
      key: { id: string };
      secret: string;
    };
    keys.push({ id: created.key.id, secret: created.secret, name });
  }

  const inst: Install = { admin: adminToken, mockPort, keys };
  fs.writeFileSync(path.join(base, "install.json"), JSON.stringify(inst), { mode: 0o600 });
  assert.equal(await server.stop(), 0, `${kind} did not stop cleanly:\n${server.log()}`);

  // Seed historical traffic so the busy-condition reads and backups do real work.
  const db = new DatabaseSync(path.join(dataDir, "kman.db"));
  const upstreamRow = db.prepare("SELECT id FROM upstreams WHERE name = 'openai-mock'").get() as { id: string };
  const now = Date.now();
  const day = 86_400_000;
  const insert = db.prepare(
    "INSERT INTO events (ts, key_id, kind, client_ip, country, asn, upstream_id, model, operation, status, blocked_code, latency_ms, req_bytes, resp_bytes, tokens_in, tokens_out, cost_micro, client) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const countries = ["IN", "DE", "US", "GB", "SG"];
  const clients = ["openai-python/2", "node-fetch/3", "curl/8", "none"];
  const models = ["gpt-4o-mini", "gpt-4o", "gpt-5"];
  db.exec("BEGIN");
  let seed = 12345;
  const rnd = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let i = 0; i < events; i++) {
    const ts = Math.min(now - 29 * day + Math.floor((29 * day * i) / events) + 60_000, now);
    const key = keys[rnd(5) ? rnd(Math.min(8, keys.length)) : rnd(keys.length)];
    const blocked = rnd(40) === 0;
    const c = rnd(5);
    insert.run(
      BigInt(ts),
      key.id,
      blocked ? "blocked" : "request",
      `198.51.${c}.${rnd(60)}`,
      countries[c],
      BigInt(64500 + c),
      upstreamRow.id,
      models[rnd(3)],
      "POST /v1/chat/completions",
      BigInt(blocked ? 403 : 200),
      blocked ? "model_not_allowed" : null,
      BigInt(200 + rnd(3000)),
      4000n,
      9000n,
      1000n,
      100n,
      blocked ? null : 210n,
      clients[rnd(4)],
    );
  }
  db.exec(
    "INSERT INTO usage_hourly (key_id, hour, requests, blocked, tokens_in, tokens_out, cost_micro) SELECT key_id, ts / 3600000 * 3600000, SUM(kind = 'request'), SUM(kind = 'blocked'), SUM(tokens_in), SUM(tokens_out), SUM(COALESCE(cost_micro, 0)) FROM events WHERE key_id IS NOT NULL GROUP BY 1, 2",
  );
  for (const span of [3_600_000n, BigInt(day)]) {
    db.prepare(
      "INSERT INTO caller_buckets (key_id, span, start, client, country, asn, requests, blocked, first_seen, last_seen) SELECT key_id, ?1, ts / ?1 * ?1, COALESCE(client, ''), COALESCE(country, ''), COALESCE(asn, 0), SUM(kind = 'request'), SUM(kind = 'blocked'), MIN(ts), MAX(ts) FROM events WHERE key_id IS NOT NULL GROUP BY 1, 2, 3, 4, 5, 6",
    ).run(span);
  }
  db.exec(
    "INSERT INTO spend_daily (key_id, day, cost_micro, estimated_micro, requests, unmetered_requests) SELECT key_id, date(ts / 1000, 'unixepoch'), SUM(COALESCE(cost_micro, 0)), 0, SUM(kind = 'request'), 0 FROM events WHERE key_id IS NOT NULL GROUP BY 1, 2",
  );
  db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  const sizeMB = (fs.statSync(path.join(dataDir, "kman.db")).size / 1e6).toFixed(1);
  console.log(`benchmark install ready: ${keys.length} keys, ${events} events, ${sizeMB} MB (${benchRoot})`);
  return inst;
}

if (import.meta.main) {
  const { root } = makeBenchDir();
  const eventsArg = process.argv[2];
  await setupInstall(root, { events: eventsArg ? Number(eventsArg) : undefined });
}
