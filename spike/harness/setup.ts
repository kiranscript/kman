// Makes the install every run copies: the unmodified Go build creates it, then its events are seeded.
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { admin, base, call, goBin, ADMIN, MOCK, start, type Install } from "./lib.ts";

const EVENTS = Number(process.argv[2] ?? 400_000);
fs.rmSync(base, { recursive: true, force: true });
fs.mkdirSync(path.join(base, "config"), { recursive: true });
fs.mkdirSync(path.join(base, "data"), { mode: 0o700 });
const ssl = (...a: string[]) => execFileSync("openssl", a, { cwd: base, stdio: ["ignore", "ignore", "pipe"] });
ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=kman spike CA", "-days", "30", "-addext", "basicConstraints=critical,CA:TRUE");
fs.writeFileSync(path.join(base, "ext"), "subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\n");
ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=localhost");
ssl("x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.pem", "-days", "30", "-extfile", "ext");
fs.writeFileSync(path.join(base, "config/master.key"), execFileSync(goBin, ["keygen"]), { mode: 0o600 });

const s = await start("go", base);
let setup = "";
while (!(setup = /url=(\S+\/ui\/setup\/\S+)/.exec(s.log())?.[1] ?? "")) await new Promise((r) => setTimeout(r, 20));
const u = new URL(setup.replace(/"$/, "")), token = u.pathname.split("/").pop()!, password = crypto.randomBytes(18).toString("base64url");
const web = { Host: u.host, Origin: u.origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" };
const ui = async (p: string, body: unknown, cookie = "") => { const r = await call({ port: ADMIN, method: "POST", path: "/ui/api" + p, headers: { ...web, Cookie: cookie } }, JSON.stringify(body)); if (r.status >= 300) throw new Error(`${p}: ${r.status} ${r.body}`); return r; };
const r1 = await ui("/auth/setup/" + token, { password });
const cookie = (r1.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
await ui("/auth/step-up", { password }, cookie);
const made = JSON.parse((await ui("/v1/admin-tokens", { name: "owner" }, cookie)).body.toString());
const adm: string = made.secret;

await admin(adm, "PATCH", "/settings", { expose_client_addresses: true }); // the clients read is one of the heavy ones
const upstream = (name: string, profile: string) => admin(adm, "POST", "/upstreams", { name, profile, host: "localhost", port: MOCK, tls: true, path_allowlist: ["* /**"], credential: { secret: "sk-mock-" + name } });
await upstream("openai-mock", "openai"); await upstream("anthropic-mock", "anthropic");
const key = async (name: string, up: string, policy: any) => { const k = await admin(adm, "POST", "/keys", { name, upstream: up, policy }); return { id: k.id ?? k.key.id, secret: k.secret ?? k.key.secret, name }; };
const big = { daily_cap_micro: 1e12, monthly_cap_micro: 1e13 };
const inst: Install = { admin: adm, keys: [], capKeys: [], replay: {} };
for (let i = 0; i < 520; i++) inst.keys.push(await key("load-" + i, "openai-mock", big));
for (let i = 0; i < 6; i++) inst.capKeys.push(await key("cap-" + i, "openai-mock", { daily_cap_micro: 20_000, monthly_cap_micro: 20_000 }));
for (const p of ["openai", "anthropic"]) inst.replay[p] = await key("replay-" + p, p + "-mock", {});
fs.writeFileSync(path.join(base, "install.json"), JSON.stringify(inst), { mode: 0o600 });
if (await s.stop() !== 0) throw new Error("Go did not stop cleanly");

// Seed: 29 days, 1 key in 5 has most of the traffic, several places and clients each.
const db = new DatabaseSync(path.join(base, "data/kman.db"));
const upId = (db.prepare("SELECT id FROM upstreams WHERE name = 'openai-mock'").get() as any).id, now = Date.now(), day = 86_400_000;
const ins = db.prepare(`INSERT INTO events (ts, key_id, kind, client_ip, country, asn, upstream_id, model, operation, status, blocked_code, latency_ms, req_bytes, resp_bytes, tokens_in, tokens_out, cost_micro, client) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const countries = ["IN", "DE", "US", "GB", "SG"], clients = ["openai-python/2", "node-fetch/3", "curl/8", "none"], models = ["gpt-4o-mini", "gpt-4o", "gpt-5"];
db.exec("BEGIN");
let x = 12345; const rnd = (n: number) => (x = (x * 1103515245 + 12345) % 2147483648) % n;
for (let i = 0; i < EVENTS; i++) {
  const ts = now - 29 * day + Math.floor((29 * day * i) / EVENTS) + 60_000, k = inst.keys[rnd(5) ? rnd(8) : rnd(520)], blocked = rnd(40) === 0, c = rnd(5);
  ins.run(Math.min(ts, now), k.id, blocked ? "blocked" : "request", `198.51.${c}.${rnd(60)}`, countries[c], 64500 + c, upId, models[rnd(3)], "POST /v1/chat/completions", blocked ? 403 : 200, blocked ? "model_not_allowed" : null, 200 + rnd(3000), 4000, 9000, 1000, 100, blocked ? null : 210, clients[rnd(4)]);
}
db.exec(`INSERT INTO usage_hourly (key_id, hour, requests, blocked, tokens_in, tokens_out, cost_micro) SELECT key_id, ts / 3600000 * 3600000, SUM(kind = 'request'), SUM(kind = 'blocked'), SUM(tokens_in), SUM(tokens_out), SUM(COALESCE(cost_micro, 0)) FROM events WHERE key_id IS NOT NULL GROUP BY 1, 2`);
for (const span of [3_600_000, day]) db.prepare(`INSERT INTO caller_buckets (key_id, span, start, client, country, asn, requests, blocked, first_seen, last_seen) SELECT key_id, ?1, ts / ?1 * ?1, COALESCE(client, ''), COALESCE(country, ''), COALESCE(asn, 0), SUM(kind = 'request'), SUM(kind = 'blocked'), MIN(ts), MAX(ts) FROM events WHERE key_id IS NOT NULL GROUP BY 1, 2, 3, 4, 5, 6`).run(BigInt(span));
db.exec(`INSERT INTO spend_daily (key_id, day, cost_micro, estimated_micro, requests, unmetered_requests) SELECT key_id, date(ts / 1000, 'unixepoch'), SUM(COALESCE(cost_micro, 0)), 0, SUM(kind = 'request'), 0 FROM events WHERE key_id IS NOT NULL GROUP BY 1, 2`);
db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
db.close();
console.log("install ready:", inst.keys.length, "keys,", EVENTS, "events,", (fs.statSync(path.join(base, "data/kman.db")).size / 1e6).toFixed(0), "MB");
