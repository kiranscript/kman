// Only this build, for looking at one thing. node harness/only.ts fast|safe STREAMS RUNS
import { spawn } from "node:child_process"; import path from "node:path";
import { ADMIN, call, copyInstall, env, install, mock, root, start, type Kind } from "./lib.ts";
const [kind, n, runs] = process.argv.slice(2), inst = install(), m = mock(3); await m.ready;
for (let r = 0; r < Number(runs); r++) {
  const s = await start(kind as Kind, copyInstall("only"), [], process.env.SPIKE_FLAGS ? { SPIKE_PROFILE: "x" } : {});
  const parts: any[] = await Promise.all([0, 1, 2, 3].map((i) => new Promise((ok) => spawn(process.execPath, [path.join(root, "harness/load.ts"), JSON.stringify({ direct: false, streams: Number(n) / 4, secrets: inst.keys.slice(i * 64, i * 64 + 64).map((k) => k.secret), warmMs: 3000, measureMs: 8000 })], { env, stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced" }).once("message", ok))));
  const a = parts.flatMap((p) => [...p.delays]).sort((x, y) => x - y);
  console.log(`p50 ${a[a.length >> 1].toFixed(2)} p99 ${a[Math.floor(a.length * 0.99)].toFixed(2)} max ${a.at(-1)!.toFixed(1)}`);
  const st = JSON.parse((await call({ port: ADMIN, path: "/stats" })).body.toString()); console.log(`   gateway thread: ${((st.thread.user + st.thread.system) / st.chunks).toFixed(1)} us a chunk (${(st.thread.system / st.chunks).toFixed(1)} system), ${st.chunks} chunks`);
  await s.stop(); console.log(s.log().split("\n").filter((l) => /stall|gc/.test(l)).map((l) => "   " + l).join("\n"));
}
m.stop();
