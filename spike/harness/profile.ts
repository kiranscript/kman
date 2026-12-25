// Where the gateway thread's time goes: self time by function. node harness/profile.ts fast|safe STREAMS
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { copyInstall, env, install, mock, out, root, sleep, start, type Kind } from "./lib.ts";
const [kind, n] = process.argv.slice(2), file = path.join(out, "cpu.json"), inst = install();
fs.rmSync(file, { force: true });
const m = mock(3); await m.ready;
const s = await start(kind as Kind, copyInstall("profile"), [], { SPIKE_PROFILE: file });
const loads = Promise.all([0, 1, 2, 3].map((i) => new Promise((ok) => spawn(process.execPath, [path.join(root, "harness/load.ts"), JSON.stringify({ direct: false, streams: Number(n) / 4, secrets: inst.keys.slice(i * 64, i * 64 + 64).map((k) => k.secret), warmMs: 1000, measureMs: 7000 })], { env, stdio: ["ignore", "inherit", "inherit", "ipc"] }).once("exit", ok))));
await sleep(Number(process.env.FROM ?? 3000)); s.child.kill("SIGUSR2"); await sleep(4000); s.child.kill("SIGUSR2");
for (let i = 0; i < 200 && !fs.existsSync(file); i++) await sleep(50);
await loads; await s.stop(); m.stop();
const p = JSON.parse(fs.readFileSync(file, "utf8")), self = new Map<string, number>(), nodes = new Map<number, any>(p.nodes.map((x: any) => [x.id, x]));
let total = 0;
p.samples.forEach((id: number, i: number) => { const f = nodes.get(id).callFrame, k = `${f.functionName || "(anonymous)"} ${f.url.split("/").pop()}:${f.lineNumber + 1}`; self.set(k, (self.get(k) ?? 0) + p.timeDeltas[i]); total += p.timeDeltas[i]; });
for (const [k, v] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(((v / total) * 100).toFixed(1).padStart(5) + "%", k);
// What ran in the long stretches without a rest: those are what a stream feels.
const slow = new Map<string, number>(), lines: string[] = [];
let run: [string, number][] = [], length = 0, at = 0;
const stack = new Map<number, string>();
for (const x of p.nodes) for (const c of x.children ?? []) stack.set(c, x.id);
const up = (id: number) => { const names: string[] = []; for (let i: any = id; i !== undefined && names.length < 5; i = stack.get(i)) names.push(nodes.get(i).callFrame.functionName || "(anon " + nodes.get(i).callFrame.lineNumber + ")"); return names.join(" < "); };
p.samples.forEach((id: number, i: number) => {
  at += p.timeDeltas[i];
  if (nodes.get(id).callFrame.functionName !== "(idle)") { run.push([up(id), p.timeDeltas[i + 1] ?? 0]); length += p.timeDeltas[i + 1] ?? 0; return; }
  if (length > 12_000) { lines.push(`${(length / 1000).toFixed(0)} ms at ${(at / 1000).toFixed(0)}`); for (const [k, v] of run) slow.set(k, (slow.get(k) ?? 0) + v); }
  run = []; length = 0;
});
console.log("long stretches:", lines.join(", "));
const all = [...slow.values()].reduce((a, b) => a + b, 0);
for (const [k, v] of [...slow].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(((v / all) * 100).toFixed(1).padStart(5) + "%", k);
