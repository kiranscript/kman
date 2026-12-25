// Self-checks the built executable runs where the harness can't: on each platform, and inside the packaged unit.
import { Worker } from "node:worker_threads";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import tls from "node:tls";

export function selftest(_control: string, how: string) {
  const ok = (name: string, v: unknown) => { if (!v) { console.error("FAIL", name); process.exit(1); } console.log("ok", name); };
  console.log("hardened", how);
  ok("argon2id", crypto.argon2Sync("argon2id", { message: "x", nonce: Buffer.alloc(16), parallelism: 1, tagLength: 32, memory: 19456, passes: 2 }).length === 32);
  ok("sqlite", (new DatabaseSync(":memory:").prepare("SELECT sqlite_version() v").get() as any).v);
  ok("system certificates", tls.getCACertificates("system").length > 0);
  new Worker('const {DatabaseSync}=require("node:sqlite");require("node:worker_threads").parentPort.postMessage(new DatabaseSync(":memory:").prepare("SELECT 42 v").get().v)', { eval: true }).once("message", (v) => {
    ok("worker with sqlite", v === 42);
    const s = http.createServer((_q, r) => r.end("hi")).listen(0, "127.0.0.1", () => http.get({ port: (s.address() as any).port, host: "127.0.0.1", agent: false }, (r) => { ok("http", r.statusCode === 200); r.resume(); s.close(); }));
  });
}

/** Every folder this process can write to: each mount point, and what lies a few levels below the root. */
function writable(): string[] {
  const found = new Set<string>(), skip = /^\/(proc|sys)(\/|$)/;
  const look = (dir: string, depth: number) => {
    if (skip.test(dir)) return;
    const f = path.join(dir, ".probe" + process.pid);
    try { fs.writeFileSync(f, ""); fs.unlinkSync(f); found.add(dir); } catch { /* not writable */ }
    if (depth === 0) return;
    try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) look(path.join(dir, e.name), depth - 1); } catch { /* not readable */ }
  };
  for (const l of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) { const p = l.split(" ")[4]; if (p) look(p.replace(/\\040/g, " "), 0); }
  look("/", 4);
  return [...found];
}

/** Tries to run a program and load a library from every folder it can write to, as an attacker who runs code in kman would. */
export function probe(dirs: string[]) {
  let bad = 0;
  const all = [...new Set([...dirs, ...writable()])];
  const lib = ["/lib/x86_64-linux-gnu/libm.so.6", "/lib/aarch64-linux-gnu/libm.so.6", "/lib64/libm.so.6"].find((f) => fs.existsSync(f))!;
  const loader = ["/lib64/ld-linux-x86-64.so.2", "/lib/ld-linux-aarch64.so.1"].find((f) => fs.existsSync(f))!;
  const result = (r: ReturnType<typeof spawnSync>) => (r.error ? "blocked " + (r.error as NodeJS.ErrnoException).code : r.status === 0 ? "RAN" : "blocked, exit " + (r.signal ?? r.status));
  // The mounts an attacker would look for: any that can be written to, or run from.
  for (const l of fs.readFileSync("/proc/self/mountinfo", "utf8").split("\n")) { const p = l.split(" "); if (p[5] && (p[5].startsWith("rw") || !p[5].includes("noexec"))) console.log(`mount ${p[4]} ${p[5]}`); }
  for (const dir of all) {
    const put = (from: string, name: string) => { const to = path.join(dir, name + process.pid); fs.writeFileSync(to, fs.readFileSync(from), { mode: 0o755 }); return to; };
    let p: string, l: string;
    try { p = put("/bin/true", "p"); l = put(lib, "l"); } catch (e) { console.log(`${dir}: not writable (${(e as NodeJS.ErrnoException).code})`); continue; }
    const run = result(spawnSync(p)), via = result(spawnSync(loader, [p])), script = path.join(dir, "s" + process.pid);
    fs.writeFileSync(script, "#!/bin/sh\ntrue\n", { mode: 0o755 });
    const sh = result(spawnSync(script));
    let load: string;
    try { process.dlopen({ exports: {} }, l); load = "LOADED"; } catch (e) { load = /self-register/.test((e as Error).message) ? "LOADED" : "blocked"; }
    for (const f of [p, l, script]) fs.unlinkSync(f);
    if ([run, via, sh].includes("RAN") || load === "LOADED") bad++;
    console.log(`${dir}: run ${run}; through the system loader ${via}; script ${sh}; load ${load}`);
  }
  if (!all.length) { console.log("no writable folder found, so nothing was tried"); bad++; }
  for (const f of ["/bin/sh", "/usr/bin/env"]) { const r = result(spawnSync(f, f === "/bin/sh" ? ["-c", "true"] : ["true"])); if (r === "RAN") bad++; console.log(`${f}: ${r}`); }
  console.log(bad ? `PROBE FAILED: ${bad}` : "PROBE OK");
  process.exitCode = bad ? 1 : 0;
}
