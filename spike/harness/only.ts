// Only this build, for looking at one thing. node harness/only.ts fast|safe STREAMS RUNS
import { spawn } from "node:child_process"; import fs from "node:fs"; import path from "node:path";
import { ADMIN, call, copyInstall, env, install, mock, root, start, type Kind } from "./lib.ts";
const [kind, n, runs, busy] = process.argv.slice(2), inst = install(), m = mock(3); await m.ready;
for (let r = 0; r < Number(runs); r++) {
  const s = await start(kind as Kind, copyInstall("only"), [], process.env.SPIKE_FLAGS ? { SPIKE_PROFILE: "x" } : {});
  let going = Boolean(busy), backups = 0;
  for (const p of ["/backup", "/reads/" + inst.keys[0].id, "/reads/" + inst.keys[0].id]) void (async () => { while (going) { const r = await call({ port: ADMIN, path: p }).catch(() => null); if (r?.status !== 200) break; if (p === "/backup") backups++; } })();
  const sched = () => { const d = `/proc/${s.child.pid}/task`; return new Map(fs.readdirSync(d).map((t) => { try { const [run, wait] = fs.readFileSync(`${d}/${t}/schedstat`, "utf8").split(" ").map(Number), st = fs.readFileSync(`${d}/${t}/stat`, "utf8").split(") ")[1].split(" "); return [t, { name: fs.readFileSync(`${d}/${t}/comm`, "utf8").trim(), run: run / 1e6, wait: wait / 1e6, nice: st[16], faults: Number(st[7]) }] as const; } catch { return [t, { name: "?", run: 0, wait: 0, nice: "", faults: 0 }] as const; } })); };
  const s0 = sched();
  const parts: any[] = await Promise.all([0, 1, 2, 3].map((i) => new Promise((ok) => spawn(process.execPath, [path.join(root, "harness/load.ts"), JSON.stringify({ direct: false, streams: Number(n) / 4, secrets: inst.keys.slice(i * 64, i * 64 + 64).map((k) => k.secret), warmMs: 3000, measureMs: 8000 })], { env, stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced" }).once("message", ok))));
  const s1 = sched();
  going = false; await new Promise((r) => setTimeout(r, 1500));
  const a = parts.flatMap((p) => [...p.delays]).sort((x, y) => x - y);
  for (const [t, b] of s1) { const a = s0.get(t) ?? { run: 0, wait: 0, faults: 0 }; if (b.run - a.run > 50) console.log(`   ${b.name.padEnd(16)} nice ${b.nice.padStart(2)} ran ${(b.run - a.run).toFixed(0).padStart(6)} ms, waited for a CPU ${(b.wait - a.wait).toFixed(0).padStart(5)} ms, ${b.faults - a.faults} page faults`); }
  const f = parts.flatMap((p) => [...p.first]).sort((x, y) => x - y);
  console.log(`first p99 ${f[Math.floor(f.length * 0.99)].toFixed(2)}, ${backups} backups; chunk p50 ${a[a.length >> 1].toFixed(2)} p99 ${a[Math.floor(a.length * 0.99)].toFixed(2)} max ${a.at(-1)!.toFixed(1)}`);
  const st = JSON.parse((await call({ port: ADMIN, path: "/stats" })).body.toString()); console.log(`   gateway thread: ${((st.thread.user + st.thread.system) / st.chunks).toFixed(1)} us a chunk (${(st.thread.system / st.chunks).toFixed(1)} system), ${st.chunks} chunks`);
  await s.stop(); console.log(s.log().split("\n").filter((l) => /stall|gc/.test(l)).map((l) => "   " + l).join("\n"));
}
m.stop();
