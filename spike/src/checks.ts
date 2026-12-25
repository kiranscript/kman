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

/** Tries to run a program and load a library from each folder, as an attacker who can write files would. */
export function probe(dirs: string[]) {
  let bad = 0;
  const lib = ["/lib/x86_64-linux-gnu/libm.so.6", "/lib/aarch64-linux-gnu/libm.so.6", "/lib64/libm.so.6"].find((f) => fs.existsSync(f))!;
  for (const dir of dirs) {
    const put = (from: string, name: string) => { const to = path.join(dir, name + process.pid); fs.writeFileSync(to, fs.readFileSync(from), { mode: 0o755 }); return to; };
    let run: string, load: string;
    try {
      const p = put("/bin/true", "p"); const r = spawnSync(p); run = r.error ? "blocked " + (r.error as any).code : "RAN"; fs.unlinkSync(p);
      const l = put(lib, "l"); try { process.dlopen({ exports: {} } as any, l); load = "LOADED"; } catch (e) { load = /self-register/.test((e as Error).message) ? "LOADED" : "blocked"; } fs.unlinkSync(l);
    } catch (e) { console.log(`${dir}: not writable (${(e as any).code})`); continue; }
    if (run === "RAN" || load === "LOADED") bad++;
    console.log(`${dir}: run ${run}, load ${load}`);
  }
  const sh = spawnSync("/bin/sh", ["-c", "true"]); if (!sh.error) bad++;
  console.log("/bin/sh:", sh.error ? "blocked " + (sh.error as any).code : "RAN");
  console.log(bad ? `PROBE FAILED: ${bad}` : "PROBE OK");
  process.exitCode = bad ? 1 : 0;
}
