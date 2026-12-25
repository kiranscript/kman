// The checks that give a yes or no, against the built executables. node harness/checks.ts [fast|safe]...
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { ADMIN, PROXY, admin, call, copyInstall, env, install, mock, nodeBin, out, root, sleep, start, type Kind } from "./lib.ts";
import { Prices } from "../src/pricing.ts";

// With no part named, all of them run, side by side: none of these measures time.
const PARTS = ["replay", "cap", "revoke", "harden", "inject"];
const part = process.argv[2], kinds: Kind[] = ["fast", "safe"];
const lap = performance.now(), took = () => ((performance.now() - lap) / 1000).toFixed(0) + " s";
let failed = 0;
if (!part) {
  const m = mock(3);
  await m.ready;
  fs.rmSync(path.join(out, "received"), { force: true });
  await Promise.all(PARTS.map((p, i) => new Promise<void>((ok) => {
    const c = spawn(process.execPath, [import.meta.filename, p], { env: { ...process.env, SPIKE_OFFSET: String(10 * (i + 1)) }, stdio: ["ignore", "pipe", "inherit"], timeout: 60_000 });
    let text = ""; c.stdout.on("data", (d) => { text += d; });
    c.on("close", (code) => { /* null: it was killed */ if (code !== 0) failed++; console.log(`== ${p} (exit ${code})\n${text}`); ok(); });
  })));
  m.stop();
  console.log(failed ? `FAILED PARTS: ${failed}` : "EVERY PART PASSED", "in", took());
  process.exit(failed ? 1 : 0);
}
const say = (ok: boolean, what: string) => { if (!ok) failed++; console.log(ok ? "PASS" : "FAIL", what); };
const inst = install();
const agent = new http.Agent({ keepAlive: true, maxFreeSockets: 512 });
const send = (secret: string, how: string, p = "/v1/chat/completions", body = '{"model":"gpt-4o-mini","max_tokens":1000,"messages":[{"role":"user","content":"hi"}]}') =>
  call({ port: PROXY, method: "POST", path: p, agent, headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json", "X-Mock": how } }, body);
const received = (tag: string) => { try { return fs.readFileSync(path.join(out, "received"), "utf8").split("\n").filter((l) => l === tag).length; } catch { return 0; } };

// ---- Every metered transcript, through each executable; what each saved must be the same.
const dir = path.join(root, "../e2e/testdata/transcripts");
const exchanges = fs.readdirSync(dir).sort().flatMap((f) => { const t = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); return t.profile ? t.exchanges.map((x: any, i: number) => ({ f, i, profile: t.profile, path: x.request.path, x })) : []; });
async function replay(kind: Kind) {
  const d = copyInstall("replay-" + kind), s = await start(kind, d);
  const db0 = new DatabaseSync(path.join(d, "data/kman.db"), { readOnly: true }); const lastId = (db0.prepare("SELECT MAX(id) m FROM events").get() as any).m; db0.close();
  const passed: string[] = [];
  for (const e of exchanges) {
    const model = e.profile === "anthropic" ? "claude-sonnet-4-5" : "gpt-4o-mini";
    const r = await send(inst.replay[e.profile].secret, `replay:${e.f}:${e.i}`, e.path, JSON.stringify({ model, max_tokens: 77, stream: /stream|killed/.test(e.f), messages: [{ role: "user", content: "hi" }] }));
    passed.push(`${e.f}/${e.i} ${r.status} ${r.complete} ${r.body.equals(Buffer.from(e.x.response.chunks.join("")))}`);
  }
  const code = await s.stop(); // straight after the last answer: stopping must save what is unsaved
  const db = new DatabaseSync(path.join(d, "data/kman.db"), { readOnly: true });
  const ids = Object.values(inst.replay).map((k) => k.id);
  const rows = (sql: string, ...a: any[]) => { const st = db.prepare(sql); st.setReadBigInts(true); return (st.all(...a) as any[]).map((r) => JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? String(v) : v))); };
  const v = {
    code, passed,
    events: rows("SELECT key_id, kind, client_ip, upstream_id, model, operation, status, blocked_code, req_bytes, resp_bytes, tokens_in, tokens_out, tokens_cached, cost_micro, cost_estimated, client FROM events WHERE id > ? AND key_id IN (?, ?) ORDER BY id", lastId, ...ids),
    spend: rows("SELECT key_id, cost_micro, estimated_micro, requests, unmetered_requests FROM spend_daily WHERE key_id IN (?, ?) ORDER BY key_id", ...ids),
    hourly: rows("SELECT key_id, SUM(requests) r, SUM(blocked) b, SUM(tokens_in) i, SUM(tokens_out) o, SUM(cost_micro) c FROM usage_hourly WHERE key_id IN (?, ?) GROUP BY key_id ORDER BY key_id", ...ids),
    callers: rows("SELECT key_id, span, client, SUM(requests) r, SUM(blocked) b FROM caller_buckets WHERE key_id IN (?, ?) GROUP BY 1, 2, 3 ORDER BY 1, 2, 3", ...ids),
  };
  db.close();
  return v;
}
if (part === "replay") {
const want = await replay("go");
console.log("Go:", exchanges.length, "exchanges; spend", want.spend.join(" "));
for (const kind of kinds) {
  const got = await replay(kind);
  for (const what of ["code", "passed", "events", "spend", "hourly", "callers"] as const) {
    const a = JSON.stringify(want[what]), b = JSON.stringify(got[what]);
    say(a === b, `${kind}: replayed transcripts, ${what} as Go (${[want[what]].flat().length})`);
    if (a !== b) { const w = [want[what]].flat(), g = [got[what]].flat(); for (let i = 0; i < Math.max(w.length, g.length); i++) if (String(w[i]) !== String(g[i])) console.log("   go  ", w[i], "\n   node", g[i]); }
  }
}
}

// ---- The cap, and revokes under load.
const prices = new Prices(JSON.parse(fs.readFileSync(path.join(root, "../internal/pricing/table.json"), "utf8")));
async function caps(kind: Kind) {
  const d = copyInstall("cap-" + kind), s = await start(kind, d), admitted: number[] = [], b = '{"model":"gpt-4o-mini","max_tokens":1000,"messages":[{"role":"user","content":"hi"}]}';
  const held = prices.estimate("", "gpt-4o-mini", 1_000_000, b.length, 1000, "")!;
  for (const k of inst.capKeys) {
    const rs = await Promise.all(Array.from({ length: 300 }, () => send(k.secret, `slow:400:${kind}-${k.id}`, undefined, b)));
    const got = received(`${kind}-${k.id}`), codes = new Set(rs.map((r) => r.status + " " + (r.headers["x-kman-error"] ?? "")));
    admitted.push(got);
    if (kind !== "go") say(BigInt(got) * held <= 20_000n && got > 0 && rs.filter((r) => r.status === 200).length === got && [...codes].sort().join() === "200 ,403 spend_cap_reached", `${kind}: 300 parallel on a 20000 cap: ${got} reached the upstream x ${held} reserved = ${BigInt(got) * held}`);
  }
  // Now with real spend in it: requests keep coming while others settle, so the cap is held by both together.
  // Three keys, whose first wave above left almost nothing spent.
  const spent: number[] = [], left = inst.capKeys.slice(0, 3);
  for (const k of left) { const rs = (await Promise.all(Array.from({ length: 24 }, async () => { const all = []; for (let i = 0; i < 12; i++) all.push(await send(k.secret, `costly:${kind}-costly-${k.id}`, undefined, b)); return all; }))).flat(); if (!rs.every((r) => r.status === 200 || r.headers["x-kman-error"] === "spend_cap_reached") || !rs.some((r) => r.status === 403)) spent.push(NaN); }
  await s.stop();
  const db = new DatabaseSync(path.join(d, "data/kman.db"), { readOnly: true });
  for (const k of left) spent.push((db.prepare("SELECT SUM(cost_micro) c FROM spend_daily WHERE key_id = ?").get(k.id) as any).c);
  db.close();
  say(spent.length === 3 && spent.every((c) => c <= 20_000 && c > 20_000 - 1006 - 602), `${kind}: 288 more, settling as they go: ${left.map((k) => received(`${kind}-costly-${k.id}`))} let through, and ${spent} spent of 20000`);
  return admitted;
}
if (part === "cap") {
const goCap = await caps("go");
for (const kind of kinds) say(JSON.stringify(await caps(kind)) === JSON.stringify(goCap), `${kind}: admits as many as Go does (${goCap})`);
}

if (part === "revoke") for (const kind of kinds) {
  const d = copyInstall("revoke-" + kind), s = await start(kind, d);
  const load = spawn(process.execPath, [path.join(root, "harness/load.ts"), JSON.stringify({ direct: false, streams: 64, secrets: inst.keys.slice(0, 64).map((k) => k.secret), warmMs: 0, measureMs: 12_000 })], { env, stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const loadDone = new Promise<any>((r) => load.once("message", r));
  await sleep(2500);
  const victims = inst.keys.slice(270, 520);
  let late = 0, refused = 0, before = 0, wrong: string[] = [];
  const times: number[] = [];
  await Promise.all(Array.from({ length: 5 }, async (_, w) => {
    for (let i = w; i < victims.length; i += 5) {
      const k = victims[i];
      if ((await send(k.secret, "quick")).status !== 200) wrong.push("before: not 200"); else before++;
      let answered = false;
      // Requests keep coming on the key all the way through; each notes whether the revoke was answered before it was sent.
      const stream = (async () => { const all: Promise<void>[] = []; for (let n = 0; n < 40 && !(answered && n > 10); n++) { const after = answered; all.push(send(k.secret, "quick").then((r) => { if (after) { late++; if (r.status === 401 && r.headers["x-kman-error"] === "key_revoked") refused++; else wrong.push("after: " + r.status); } })); await sleep(0); } await Promise.all(all); })();
      const t = performance.now();
      const r = await call({ port: ADMIN, method: "POST", path: "/revoke/" + k.id, agent });
      answered = true; times.push(performance.now() - t);
      if (r.status !== 200) wrong.push("revoke: " + r.status + r.body);
      const now = await Promise.all([1, 2, 3].map(() => send(k.secret, "quick")));
      for (const x of now) { late++; if (x.status === 401 && x.headers["x-kman-error"] === "key_revoked") refused++; else wrong.push("at once: " + x.status); }
      await stream;
    }
  }));
  const l = await loadDone;
  times.sort((a, b) => a - b);
  say(late === refused && !wrong.length && late >= 600 && l.bad.length === 0, `${kind}: ${victims.length} keys revoked under 64 streams: ${refused} of ${late} later requests refused; revoke answered in p50 ${times[125].toFixed(1)} ms, max ${times.at(-1)!.toFixed(1)} ms ${[...new Set(wrong)]} ${[...new Set(l.bad)]}`);
  await s.stop();
}

// ---- Hardening: the secret file is a FIFO, so the process waits at the moment it asks for the secret.
const mode = (kind: Kind) => (kind === "safe" ? ["--node-options=--jitless"] : []);
const canRead = (pid: number, f: string) => { try { fs.readFileSync(`/proc/${pid}/${f}`); return true; } catch { return false; } };
if (part === "harden") for (const kind of kinds) {
  const d = copyInstall("fifo-" + kind), fifo = path.join(d, "fifo");
  spawnSync("mkfifo", [fifo]);
  const c = spawn(nodeBin, [...mode(kind), "serve", "--proxy", "127.0.0.1:" + PROXY, "--control", "127.0.0.1:" + ADMIN, "--data-dir", path.join(d, "data"), "--secret-file", fifo], { env, stdio: "ignore" });
  // Opening the write end without blocking works only once the process has the read end open.
  let fd = -1;
  for (let i = 0; i < 1000 && fd < 0; i++) { try { fd = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK); } catch { await sleep(5); } }
  const limits = fs.readFileSync(`/proc/${c.pid}/limits`, "utf8").split("\n").find((l) => l.startsWith("Max core"))!.replace(/\s+/g, " ").trim();
  const owner = fs.statSync(`/proc/${c.pid}/mem`).uid, control = spawn("sleep", ["5"]);
  await sleep(50);
  const gdbless = canRead(c.pid!, "environ"), sane = canRead(control.pid!, "environ") && fs.statSync(`/proc/${control.pid}/mem`).uid === process.getuid!();
  say(fd >= 0 && /size 0 0 /.test(limits) && owner === 0 && !gdbless && sane, `${kind}: waiting on the secret: "${limits}", /proc owner uid ${owner}, same-user ptrace-checked read ${gdbless ? "allowed" : "refused"} (an ordinary process: ${sane ? "allowed" : "?"})`);
  control.kill(); c.kill("SIGKILL"); if (fd >= 0) fs.closeSync(fd);
}

// ---- Injection.
const evil = path.join(out, "evil.cjs"), mark = path.join(out, "evil.mark");
fs.writeFileSync(evil, `require("fs").writeFileSync(${JSON.stringify(mark)}, "loaded")`);
if (part === "inject") for (const kind of kinds) {
  const d = copyInstall("inject-" + kind);
  fs.rmSync(mark, { force: true });
  const s = await start(kind, d, [], { NODE_OPTIONS: `--require=${evil} --inspect=127.0.0.1:29229`, NODE_PATH: out });
  // A hardened process hides which sockets are its own, so look for the debugger's ports on the whole machine.
  const debugging = () => /:(9229|29229)\s/.test(spawnSync("ss", ["-ltnH"], { encoding: "utf8" }).stdout);
  say(!fs.existsSync(mark) && !debugging(), `${kind}: NODE_OPTIONS (preload, inspector) ignored`);
  s.child.kill("SIGUSR1"); await sleep(700);
  say(!debugging(), `${kind}: SIGUSR1 opens no debugger (the process ${s.child.signalCode ? "ends, as Go's does" : "carries on"})`);
  if (!s.child.signalCode) await s.stop();
  const sane = spawnSync(process.execPath, ["-e", ""], { env: { ...env, NODE_OPTIONS: `--require=${evil}` } });
  say(sane.status === 0 && fs.existsSync(mark), "the preload does load in plain Node, so the test can fail");
  const plain = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
  await sleep(300); plain.kill("SIGUSR1"); await sleep(300);
  say(debugging(), "SIGUSR1 does open one in plain Node, so the test can fail");
  plain.kill("SIGKILL"); await sleep(100);
  fs.rmSync(mark, { force: true });
  for (const bad of ["--node-options=--inspect", `--node-options=--require=${evil}`]) { const r = spawnSync(nodeBin, [bad, "version"], { env, encoding: "utf8" }); const ran = fs.existsSync(mark); fs.rmSync(mark, { force: true }); console.log(`     ${kind}: ${bad.slice(0, 32)} (${ran ? "its preload HAD RUN" : "no preload ran"}) on the command line: exit ${r.status} ${r.stderr.trim().split("\n").pop()!.slice(0, 90)}`); }
}
console.log("took", took());
process.exit(failed ? 1 : 0);
