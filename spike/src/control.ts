// The control thread: the database, the admin side, and everything slow.
import { parentPort, workerData, Worker } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Key, ToControl, ToGateway, Event } from "./types.ts";
import type { Increment } from "./meter.ts";

const port = parentPort!;
// Database work gives way to the gateway thread when both want the CPU. Linux has a priority for each thread.
if (process.platform === "linux") os.setPriority(Number(fs.readlinkSync("/proc/thread-self").split("/").pop()), 10);
if (workerData.backups) {
  // Backups have a thread and a connection of their own, or a revoke would wait for one. The thread is made
  // once: starting one means a new V8 in this process, which every other thread feels.
  const db = new DatabaseSync(workerData.db, { readOnly: true });
  db.exec("PRAGMA busy_timeout=5000");
  port.on("message", (to: string) => { let error = ""; try { db.prepare("VACUUM INTO ?").run(to); } catch (e) { error = (e as Error).message; } port.postMessage(error); });
} else run();

function run() {
  const o = workerData as { dataDir: string; secretFile: string; host: string; listen: number };
  const send = (m: ToGateway) => port.postMessage(m);
  const file = path.join(o.dataDir, "kman.db");
  const mk = readMasterKey(o.secretFile); // after hardening: main starts this thread only then
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON");
  const all = (sql: string, ...a: any[]) => db.prepare(sql).all(...a) as any[];
  const tx = <T>(f: () => T): T => { db.exec("BEGIN IMMEDIATE"); try { const v = f(); db.exec("COMMIT"); return v; } catch (e) { db.exec("ROLLBACK"); throw e; } };

  // ---- Secrets.
  const open = (key: Buffer, nonce: Uint8Array, sealed: Uint8Array, aad: string) => {
    const d = crypto.createDecipheriv("aes-256-gcm", key, nonce); d.setAAD(Buffer.from(aad)); d.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
  };
  const dk = all("SELECT dek_id, wrapped, nonce, kek_fingerprint FROM data_keys WHERE retired_at IS NULL")[0];
  if ("mkf_" + crypto.createHmac("sha256", mk).update("kman master key fingerprint v1").digest("hex").slice(0, 32) !== dk.kek_fingerprint) throw new Error("the master key does not unwrap the data key");
  const dek = open(mk, dk.nonce, dk.wrapped, "kman data key v1 " + dk.dek_id);
  mk.fill(0);
  const credentials = all("SELECT id, ciphertext, nonce FROM credentials WHERE deleted_at IS NULL").map((c) => {
    const plain = open(dek, c.nonce, c.ciphertext, c.id), own = new Uint8Array(plain); // its own memory, to move and not to copy
    plain.fill(0);
    return [c.id, own] as [string, Uint8Array];
  });
  dek.fill(0);

  // ---- The snapshot.
  const keySQL = `SELECT k.key_id, k.status, k.expires_at, k.credential_id, k.policy_json, k.generation, c.upstream_id FROM virtual_keys k LEFT JOIN credentials c ON c.id = k.credential_id`;
  const toKey = (r: any): Key => ({ id: r.key_id, status: r.status, expiresAt: r.expires_at ?? 0, credentialId: r.credential_id ?? "", upstreamId: r.upstream_id ?? "", policy: JSON.parse(r.policy_json), gen: r.generation,
    secrets: all("SELECT secret_hash, valid_until FROM key_secrets WHERE key_id = ? AND state IN ('current','previous')", r.key_id).map((s) => ({ hash: s.secret_hash, until: s.valid_until ?? 0 })) });
  const generation = () => all("SELECT generation FROM meta")[0].generation as number;
  const applied = new Map<number, () => void>();
  const publish = (gen: number, m: ToGateway) => new Promise<void>((ok) => { applied.set(gen, ok); send(m); });
  const month = new Date().toISOString().slice(0, 7) + "%";
  const spendStmt = db.prepare("SELECT key_id, day, cost_micro, requests FROM spend_daily WHERE day LIKE ?");
  spendStmt.setReadBigInts(true);
  port.postMessage({ type: "snapshot", gen: generation(), keys: all(keySQL).map(toKey),
    upstreams: all("SELECT * FROM upstreams WHERE deleted_at IS NULL").map((u) => { const a = JSON.parse(u.auth_json); return { id: u.id, name: u.name, preset: u.preset, profile: u.profile, host: u.host, port: u.port, tls: u.tls === 1, serverName: u.server_name, paths: JSON.parse(u.path_allowlist_json), injectUsage: u.inject_usage === 1, header: a.header ?? "Authorization: Bearer {key}", ppm: u.price_multiplier_ppm }; }),
    credentials, spend: (spendStmt.all(month) as any[]).map((s) => ({ keyId: s.key_id, day: s.day, cost: s.cost_micro, requests: Number(s.requests) })) } satisfies ToGateway, credentials.map(([, b]) => b.buffer as ArrayBuffer));

  // ---- Writes from the gateway.
  const insertEvent = db.prepare(`INSERT INTO events (ts, key_id, kind, client_ip, upstream_id, model, operation, status, blocked_code, latency_ms, req_bytes, resp_bytes, tokens_in, tokens_out, tokens_cached, cost_micro, cost_estimated, client)
    VALUES (?, NULLIF(?, ''), ?, ?, NULLIF(?, ''), NULLIF(?, ''), ?, ?, NULLIF(?, ''), ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const addHour = db.prepare(`INSERT INTO usage_hourly (key_id, hour, requests, blocked, tokens_in, tokens_out, cost_micro) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET requests = requests + excluded.requests, blocked = blocked + excluded.blocked, tokens_in = tokens_in + excluded.tokens_in, tokens_out = tokens_out + excluded.tokens_out, cost_micro = cost_micro + excluded.cost_micro`);
  // Bucket starts are worked out here: node:sqlite binds a number as REAL, so a division in SQL would not be whole.
  const addCaller = db.prepare(`INSERT INTO caller_buckets (key_id, span, start, client, country, asn, requests, blocked, first_seen, last_seen) VALUES (?, ?, ?, ?, '', 0, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET requests = requests + excluded.requests, blocked = blocked + excluded.blocked, last_seen = MAX(last_seen, excluded.last_seen)`);
  const addSpend = db.prepare(`INSERT INTO spend_daily (key_id, day, cost_micro, estimated_micro, requests, unmetered_requests) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT DO UPDATE SET cost_micro = cost_micro + excluded.cost_micro, estimated_micro = estimated_micro + excluded.estimated_micro, requests = requests + excluded.requests, unmetered_requests = unmetered_requests + excluded.unmetered_requests`);
  const saveEvents = (list: Event[]) => tx(() => {
    for (const e of list) {
      insertEvent.run(e.ts, e.keyId, e.kind, e.ip, e.upstreamId, e.model, e.op, e.status, e.code, e.latency, e.reqBytes, e.respBytes, e.tokensIn, e.tokensOut, e.cached, e.cost, e.estimated ? 1 : 0, e.client);
      if (!e.keyId) continue;
      const ok = e.kind === "request" ? 1 : 0;
      addHour.run(e.keyId, Math.floor(e.ts / 3_600_000) * 3_600_000, ok, 1 - ok, e.tokensIn, e.tokensOut, e.cost ?? 0n);
      for (const span of [3_600_000, 86_400_000]) addCaller.run(e.keyId, span, Math.floor(e.ts / span) * span, e.client, ok, 1 - ok, e.ts, e.ts);
    }
  });
  const saveSpend = (incs: Increment[]) => tx(() => { for (const i of incs) addSpend.run(i.keyId, i.day, i.cost, i.estimated, i.requests, i.unmetered); });

  const stats = new Map<number, (v: unknown) => void>();
  let statId = 0;
  port.on("message", (m: ToControl) => {
    switch (m.type) {
      case "applied": applied.get(m.gen)?.(); applied.delete(m.gen); break;
      case "events": try { saveEvents(m.list); } catch (e) { console.error("events not saved:", (e as Error).message); } break;
      case "spend": { let ok = true; try { saveSpend(m.incs); } catch (e) { ok = false; console.error("spend not saved:", (e as Error).message); } send({ type: "saved", id: m.id, ok }); break; }
      case "stats": stats.get(m.id)?.(m.stats); stats.delete(m.id); break;
      case "stop": db.close(); process.exit(0); // ends this thread; main ends the process
    }
  });

  // ---- The admin side, as far as the spike needs one.
  const heavy = (keyId: string) => {
    const now = Date.now(), day = 86_400_000;
    return {
      hourly: all("SELECT hour, SUM(requests) r, SUM(blocked) b, SUM(tokens_in) i, SUM(tokens_out) o, SUM(cost_micro) c FROM usage_hourly WHERE hour >= ? GROUP BY hour ORDER BY hour", now - 168 * 3_600_000),
      daily: all("SELECT day, SUM(cost_micro) c, SUM(requests) r FROM spend_daily GROUP BY day ORDER BY day"),
      clients: all(`SELECT client_ip, SUM(kind = 'request') r, SUM(kind = 'blocked') b, MIN(ts) f, MAX(ts) l, MAX(country) c, MAX(asn) a, SUM(cost_micro) m FROM events WHERE key_id = ? AND NOT (kind = 'blocked' AND COALESCE(blocked_code, '') = 'invalid_key') AND client_ip IS NOT NULL GROUP BY client_ip ORDER BY MAX(ts) DESC, client_ip LIMIT 200`, keyId),
      callers: all(`SELECT client, country, asn, SUM(requests) r, SUM(blocked) b, MIN(first_seen) f, MAX(last_seen) l FROM caller_buckets WHERE key_id = ? AND span = 86400000 GROUP BY 1, 2, 3 ORDER BY 7 DESC LIMIT 200`, keyId),
      preview: all("SELECT COALESCE(operation, '') o, COALESCE(model, '') m, COUNT(*) n FROM (SELECT operation, model FROM events WHERE key_id = ? AND ts >= ? AND kind = 'request' ORDER BY ts DESC LIMIT 100001) GROUP BY 1, 2", keyId, now - 7 * day),
      events: all("SELECT e.*, k.name FROM events e LEFT JOIN virtual_keys k ON k.key_id = e.key_id ORDER BY e.id DESC LIMIT 200"),
    };
  };
  let backups = 0, backupWorker: Worker | undefined; // one backup at a time: the harness asks for no more
  const server = http.createServer(async (req, res) => {
    const json = (status: number, v: unknown) => { const b = JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)); res.writeHead(status, { "Content-Type": "application/json" }); res.end(b); };
    try {
      const [, what, id] = req.url!.split("/");
      if (what === "revoke") {
        const now = Date.now();
        const { gen, key } = tx(() => {
          db.prepare("UPDATE meta SET generation = generation + 1").run();
          const gen = generation();
          db.prepare("UPDATE virtual_keys SET status = 'revoked', revoked_at = ?, generation = ? WHERE key_id = ?").run(now, gen, id);
          db.prepare("INSERT INTO audit_log (ts, actor, action, target_kind, target_id) VALUES (?, 'owner', 'key.revoke', 'key', ?)").run(now, id);
          return { gen, key: toKey(all(keySQL + " WHERE k.key_id = ?", id)[0]) };
        });
        await publish(gen, { type: "key", gen, key }); // answered only once the gateway thread has applied it
        return json(200, { gen });
      }
      if (what === "reads") return json(200, heavy(id));
      if (what === "spend") return json(200, all("SELECT COALESCE(SUM(cost_micro), 0) cost, COALESCE(SUM(requests), 0) requests, COALESCE(SUM(estimated_micro), 0) estimated FROM spend_daily WHERE key_id = ?", id)[0]);
      if (what === "backup") {
        const to = path.join(o.dataDir, `backup-${process.pid}-${backups++}.db`);
        const error = await new Promise<string>((ok) => { backupWorker ??= new Worker(workerData.self, { eval: true, workerData: { backups: true, db: file } }); backupWorker.once("message", ok); backupWorker.postMessage(to); });
        if (error) throw new Error(error);
        const size = fs.statSync(to).size; fs.unlinkSync(to);
        return json(200, { size });
      }
      if (what === "stats") { const n = ++statId; const v = await new Promise((ok) => { stats.set(n, ok); send({ type: "stats", id: n }); }); return json(200, v); }
      if (what === "health") return json(200, { ok: true });
      json(404, {});
    } catch (e) { json(500, { error: (e as Error).message }); }
  });
  server.listen(o.listen, o.host, () => console.log("control on", (server.address() as any).port));
}

function readMasterKey(file: string): Buffer {
  const text = fs.readFileSync(file);
  const mk = Buffer.from(text.toString("latin1").trim(), "base64");
  text.fill(0);
  if (mk.length !== 32) throw new Error("the secret file does not hold a master key");
  return mk;
}
