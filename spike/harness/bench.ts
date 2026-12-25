// Added latency, Node against Go. node harness/bench.ts fast|safe STREAMS idle|busy [ROUNDS] [MEASURE_MS]
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { ADMIN, admin, call, copyInstall, env, install, mock, out, root, sleep, start, type Kind } from "./lib.ts";

const [mode, n, how, rounds = "5", ms] = process.argv.slice(2), streams = Number(n), busy = how === "busy" || how === "paced", quick = how === "quick";
const measureMs = Number(ms ?? (streams >= 128 ? 10_000 : 20_000)), warmMs = 3000, LOADERS = 4, inst = install();
const pct = (a: Float64Array, p: number) => (a.length ? a[Math.min(a.length - 1, Math.ceil(a.length * p) - 1)] : NaN);
const sum = (a: Float64Array) => ({ n: a.length, p50: pct(a, 0.5), p99: pct(a, 0.99), p999: pct(a, 0.999), max: a.at(-1) ?? NaN });
interface Result { kind: string; chunk: ReturnType<typeof sum>; first: ReturnType<typeof sum>; bad: string[]; done: number; cpuS?: number; peakMB?: number; readyMs?: number; idleMB?: number; backups: number; reads: number }

async function load(direct: boolean) {
  const parts = await Promise.all(Array.from({ length: LOADERS }, (_, i) => new Promise<any>((ok, bad) => {
    const mine = Math.floor(streams / LOADERS) + (i < streams % LOADERS ? 1 : 0), from = i * 64;
    const c = spawn(process.execPath, ["--max-semi-space-size=32", path.join(root, "harness/load.ts"), JSON.stringify({ direct, streams: mine, secrets: inst.keys.slice(from, from + 64).map((k) => k.secret), warmMs, measureMs, quick })], { env, stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced" });
    c.once("message", ok); c.once("exit", (code) => { if (code) bad(new Error("load failed")); });
  })));
  const join = (k: "delays" | "first") => { const a = new Float64Array(parts.reduce((t, p) => t + p[k].length, 0)); let at = 0; for (const p of parts) { a.set(p[k], at); at += p[k].length; } return a.sort(); };
  return { chunk: sum(join("delays")), first: sum(join("first")), bad: parts.flatMap((p) => p.bad), done: parts.reduce((t, p) => t + p.done, 0) };
}
const cpu = (pid: number) => { const f = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" "); return (Number(f[11]) + Number(f[12])) / 100; };

async function run(kind: Kind): Promise<Result> {
  const s = await start(kind, copyInstall("bench-" + kind)), pid = s.child.pid!;
  await sleep(500);
  const agent = new http.Agent({ keepAlive: true }), id = inst.keys[0].id;
  const idleMB = Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))![1]) / 1024;
  let going = busy, backups = 0, reads = 0;
  const policy = { allowed_models: ["gpt-4o"] };
  const goReads = ["/usage?granularity=daily&days=400", "/usage?granularity=hourly&hours=168", `/keys/${id}/clients`, `/keys/${id}/callers`, "/events?limit=200"];
  const loops = [
    async () => { while (going) { if (kind === "go") await admin(inst.admin, "POST", "/backup"); else if ((await call({ port: ADMIN, method: "POST", path: "/backup", agent })).status !== 200) throw new Error("backup"); backups++; if (how === "paced") await sleep(5000); } },
    ...[1, 2].map(() => async () => { while (going) { if (kind === "go") { for (const p of goReads) await admin(inst.admin, "GET", p); await admin(inst.admin, "POST", `/keys/${id}/policy-preview`, { policy }); } else if ((await call({ port: ADMIN, path: "/reads/" + id, agent })).status !== 200) throw new Error("reads"); reads++; if (how === "paced") await sleep(2000); } }),
  ].map((f) => f());
  const c0 = cpu(pid), r = await load(false), cpuS = cpu(pid) - c0;
  going = false; await Promise.all(loops);
  if (process.env.SPIKE_STATS && kind !== "go") console.log((await call({ port: ADMIN, path: "/stats", agent })).body.toString());
  const peakMB = Number(/VmHWM:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))![1]) / 1024;
  await s.stop();
  return { kind, ...r, cpuS, peakMB, readyMs: s.readyMs, idleMB, backups, reads };
}

const m = mock(3); await m.ready;
const f = (x: number) => x.toFixed(2).padStart(7), all: Result[][] = [];
const line = (r: Result) => console.log(`  ${r.kind.padEnd(6)} chunk p50 ${f(r.chunk.p50)} p99 ${f(r.chunk.p99)} p99.9 ${f(r.chunk.p999)} max ${f(r.chunk.max)} (${r.chunk.n}) | first p50 ${f(r.first.p50)} p99 ${f(r.first.p99)} (${r.first.n})${r.cpuS === undefined ? "" : ` | cpu ${r.cpuS.toFixed(1)} s, memory idle ${r.idleMB!.toFixed(0)}, peak ${r.peakMB!.toFixed(0)} MB, up in ${r.readyMs!.toFixed(0)} ms`}${busy ? `, ${r.backups} backups, ${r.reads} reads` : ""}${quick ? `, ${(r.done / measureMs * 1000).toFixed(0)} requests/s` : ""}${r.bad.length ? ` VOID: ${r.bad.length} bad, ${[...new Set(r.bad)].slice(0, 3)}` : ""}`);
console.log(`# ${mode} mode, ${streams} streams, ${how}, ${measureMs / 1000} s a run, ${new Date().toISOString()}`);
const direct: Result = { kind: "direct", ...(await load(true)), backups: 0, reads: 0 }; line(direct);
for (let i = 0; i < Number(rounds); i++) {
  const order: Kind[] = i % 2 ? [mode as Kind, "go"] : ["go", mode as Kind], got: Record<string, Result> = {};
  console.log(`round ${i + 1} (${order.join(" then ")})`);
  for (const k of order) line((got[k] = await run(k)));
  all.push([got.go, got[mode]]);
}
m.stop();
if (all.flat().some((r) => r.bad.length)) { console.log("VOID: a run had incomplete responses, so nothing is judged"); process.exit(1); }
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const diffs = (k: "chunk" | "first") => all.map(([g, x]) => x[k].p99 - g[k].p99);
for (const k of ["chunk", "first"] as const) { const d = diffs(k); console.log(`${k} p99, ${mode} - go: median ${f(median(d))} ms, worst ${f(Math.max(...d))} ms  [${d.map((x) => x.toFixed(2)).join(", ")}]`); }
fs.mkdirSync(path.join(out, "bench"), { recursive: true });
fs.writeFileSync(path.join(out, "bench", `${mode}-${streams}-${how}.json`), JSON.stringify({ mode, streams, how, measureMs, direct, all }, null, 1));
