// Sends real streams through the installed unit; then, once it has stopped, checks what it saved.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { call, install, mock, out, PROXY } from "./lib.ts";
const key = install().keys[400], note = path.join(out, "unit.json");
if (process.argv[2] === "saved") {
  const db = new DatabaseSync(process.argv[3], { readOnly: true }), want = JSON.parse(fs.readFileSync(note, "utf8"));
  const e = db.prepare("SELECT COUNT(*) n, SUM(cost_micro) c FROM events WHERE key_id = ? AND ts >= ?").get(key.id, want.from) as any;
  const s = db.prepare("SELECT cost_micro c, requests n FROM spend_daily WHERE key_id = ? ORDER BY day DESC LIMIT 1").get(key.id) as any;
  // 1000 tokens in at $0.15 and 100 out at $0.60 a million is 210 millionths of a dollar.
  const ok = e.n === want.sent && e.c === want.sent * 210 && s.c - want.spend.c === want.sent * 210 && s.n - want.spend.n === want.sent;
  console.log(ok ? "PASS" : "FAIL", `saved ${e.n} of ${want.sent} requests, ${e.c} micro-dollars in events, ${s.c - want.spend.c} in spend`);
  process.exit(ok ? 0 : 1);
}
const m = mock(1); await m.ready;
const db = new DatabaseSync("/var/lib/private/kman/kman.db", { readOnly: true }), day = new Date().toISOString().slice(0, 10);
const spend = (db.prepare("SELECT cost_micro c, requests n FROM spend_daily WHERE key_id = ? AND day = ?").get(key.id, day) as any) ?? { c: 0, n: 0 };
const from = Date.now(), sent = 20, body = JSON.stringify({ model: "gpt-4o-mini", stream: true, stream_options: { include_usage: true }, max_tokens: 200, messages: [{ role: "user", content: "hi" }] });
const rs = await Promise.all(Array.from({ length: sent }, () => call({ port: PROXY, method: "POST", path: "/v1/chat/completions", headers: { Authorization: "Bearer " + key.secret, "Content-Type": "application/json" } }, body)));
const ok = rs.every((r) => r.status === 200 && r.complete && r.body.toString().trimEnd().endsWith("data: [DONE]"));
fs.writeFileSync(note, JSON.stringify({ from, sent, spend }));
console.log(ok ? "PASS" : "FAIL", `${sent} streams through the unit, over TLS to the mock`);
m.stop(); process.exit(ok ? 0 : 1);
