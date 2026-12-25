// On any platform: Go makes an install, then the built executable opens it, answers, and stops. Both modes.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, ".."), exe = process.platform === "win32" ? ".exe" : "";
const go = path.join(root, "build/kman-go" + exe), bin = process.argv[2] ?? path.join(root, "build/kman-spike" + exe);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-")), key = path.join(dir, "master.key"), data = path.join(dir, "data");
fs.writeFileSync(key, execFileSync(go, ["keygen"]), { mode: 0o600 });
const get = (port: number, p: string) => new Promise<number>((ok) => { const q = http.get({ host: "127.0.0.1", port, path: p, agent: false, timeout: 500 }, (r) => { r.resume(); ok(r.statusCode!); }).on("error", () => ok(0)).on("timeout", () => q.destroy()); });
async function run(name: string, file: string, args: string[], env: Record<string, string>, check: () => Promise<boolean>) {
  const t0 = performance.now(), c = spawn(file, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let log = ""; for (const s of [c.stdout, c.stderr]) s.on("data", (d) => { log += d; });
  while (!(await check())) { if (c.exitCode !== null || performance.now() - t0 > 60_000) { console.log(log); console.error("FAIL", name); process.exit(1); } await new Promise((r) => setTimeout(r, 20)); }
  const up = performance.now() - t0, gone = new Promise((r) => c.once("exit", (code, sig) => r(code ?? sig)));
  c.kill("SIGTERM");
  console.log(`PASS ${name}: up in ${up.toFixed(0)} ms, stopped with ${await gone}`);
}
await run("go makes the install", go, ["serve", "--config-dir", path.join(dir, "config")], { KMAN_MASTER_KEY_FILE: key, KMAN_DATA_DIR: data, KMAN_PROXY_LISTEN: "127.0.0.1:28080", KMAN_ADMIN_LISTEN: "127.0.0.1:28081" }, async () => (await get(28080, "/v1/x")) === 401);
for (const mode of ["fast", "safe"])
  await run(`${process.platform}/${process.arch} ${mode} mode serves it`, bin, [...(mode === "safe" ? ["--node-options=--jitless"] : []), "serve", "--proxy", "127.0.0.1:28080", "--control", "127.0.0.1:28081", "--data-dir", data, "--secret-file", key], {}, async () => (await get(28080, "/v1/x")) === 401 && (await get(28081, "/health")) === 200);
