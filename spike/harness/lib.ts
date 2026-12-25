// Shared by the harness: where things are, how each build is started, and small helpers.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export const root = path.resolve(import.meta.dirname, "..");
export const out = path.join(root, "out"), base = path.join(out, "base");
export const goBin = path.join(root, "build/kman-go"), nodeBin = path.join(root, "build/kman-spike");
export const offset = Number(process.env.SPIKE_OFFSET ?? 0), PROXY = 28080 + offset, ADMIN = 28081 + offset, MOCK = 28443;
export type Kind = "go" | "fast" | "safe";
export interface Install { admin: string; keys: { id: string; secret: string; name: string }[]; capKeys: { id: string; secret: string }[]; replay: Record<string, { id: string; secret: string }> }
export const install = (): Install => JSON.parse(fs.readFileSync(path.join(base, "install.json"), "utf8"));
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const env = { ...process.env, SSL_CERT_FILE: path.join(base, "ca.pem") };

/** A copy of the install, so that no run sees what another one wrote. */
export function copyInstall(name: string): string {
  const dir = path.join(out, "runs", name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(base, "data"), path.join(dir, "data"), { recursive: true });
  fs.cpSync(path.join(base, "config"), path.join(dir, "config"), { recursive: true });
  // Go takes its data folder from here, over the environment: left alone, it would write to the shared install.
  const yaml = path.join(dir, "config/kman.yaml"), text = fs.readFileSync(yaml, "utf8"), moved = text.replaceAll(path.join(base, "data"), path.join(dir, "data"));
  if (moved === text) throw new Error("kman.yaml does not name the data folder");
  fs.writeFileSync(yaml, moved.replace(/^proxy_listen: .*$/m, "proxy_listen: 127.0.0.1:" + PROXY).replace(/^admin_listen: .*$/m, "admin_listen: 127.0.0.1:" + ADMIN));
  return dir;
}

export interface Server { child: ChildProcess; log: () => string; stop: () => Promise<number | null>; readyMs: number; dir: string }
export async function start(kind: Kind, dir: string, extra: string[] = [], extraEnv: Record<string, string> = {}): Promise<Server> {
  const logFile = path.join(dir, kind + ".log"), fd = fs.openSync(logFile, "w");
  if (await up()) throw new Error(`something else already answers on ${PROXY}`);
  const t0 = performance.now();
  const child = kind === "go"
    ? spawn(goBin, ["serve", "--config-dir", path.join(dir, "config")], { env: { ...env, ...extraEnv, KMAN_MASTER_KEY_FILE: path.join(dir, "config/master.key"), KMAN_DATA_DIR: path.join(dir, "data"), KMAN_PROXY_LISTEN: "127.0.0.1:" + PROXY, KMAN_ADMIN_LISTEN: "127.0.0.1:" + ADMIN }, stdio: ["ignore", fd, fd] })
    : spawn(extraEnv.SPIKE_PROFILE ? process.execPath : nodeBin, [...(extraEnv.SPIKE_PROFILE ? [...(process.env.SPIKE_FLAGS ?? "").split(" ").filter(Boolean), "--disable-warning=ExperimentalWarning", ...(kind === "safe" ? ["--jitless"] : []), path.join(root, "build/main.cjs")] : kind === "safe" ? ["--node-options=--jitless"] : []), "serve", "--proxy", "127.0.0.1:" + PROXY, "--control", "127.0.0.1:" + ADMIN, "--data-dir", path.join(dir, "data"), "--secret-file", path.join(dir, "config/master.key"), ...extra], { env: { ...env, ...extraEnv }, stdio: ["ignore", fd, fd] });
  fs.closeSync(fd);
  all.add(child);
  const exited = new Promise<number | null>((r) => child.once("exit", (c) => r(c)));
  const log = () => fs.readFileSync(logFile, "utf8");
  for (;;) {
    if (child.exitCode !== null || child.signalCode) throw new Error(`${kind} stopped: ${log().slice(-2000)}`);
    if (await up()) break;
    if (performance.now() - t0 > 10_000) { child.kill("SIGKILL"); throw new Error(kind + " did not start: " + log().slice(-2000)); }
    await sleep(2);
  }
  return { child, log, dir, readyMs: performance.now() - t0, stop: async () => { child.kill("SIGTERM"); return exited; } };
}
/** Up when it answers the proxy with its own refusal. */
const up = () => new Promise<boolean>((ok) => { const q = http.get({ host: "127.0.0.1", port: PROXY, path: "/v1/x", agent: false, timeout: 250 }, (r) => { r.resume(); ok(r.statusCode === 401); }).on("error", () => ok(false)).on("timeout", () => q.destroy()); }); // WSL leaves a connect to some closed ports hanging

// However the harness ends, nothing it started is left behind.
const all = new Set<ChildProcess>();
process.on("exit", () => all.forEach((c) => c.kill("SIGKILL")));
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(s, () => process.exit(1));

export interface Reply { status: number; headers: http.IncomingHttpHeaders; body: Buffer; complete: boolean }
export function call(o: http.RequestOptions, body?: string | Buffer): Promise<Reply> {
  return new Promise((ok, bad) => {
    const req = http.request({ host: "127.0.0.1", ...o, headers: { ...(body ? { "Content-Length": Buffer.byteLength(body) } : {}), ...o.headers } }, (r) => {
      const c: Buffer[] = [];
      const done = () => ok({ status: r.statusCode!, headers: r.headers, body: Buffer.concat(c), complete: r.complete });
      r.on("data", (d) => c.push(d)); r.on("end", done); r.on("error", done);
    });
    req.on("error", bad);
    req.end(body);
  });
}
const agent = new http.Agent({ keepAlive: true });
export async function admin(token: string, method: string, p: string, body?: unknown): Promise<any> {
  const r = await call({ port: ADMIN, method, path: "/admin/v1" + p, agent, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" } }, body === undefined ? undefined : JSON.stringify(body));
  if (r.status >= 300) throw new Error(`${method} ${p}: ${r.status} ${r.body}`);
  return r.body.length && /json/.test(r.headers["content-type"] ?? "") ? JSON.parse(r.body.toString()) : r.body;
}

export function mock(n = 3): { stop: () => void; ready: Promise<void>; children: ChildProcess[] } {
  const children = Array.from({ length: n }, () => spawn(process.execPath, [path.join(root, "harness/mock.ts")], { env, stdio: ["ignore", "inherit", "inherit", "ipc"] }));
  for (const c of children) all.add(c);
  return { children, stop: () => children.forEach((c) => c.kill("SIGKILL")), ready: Promise.all(children.map((c) => new Promise((r) => c.once("message", r)))).then(() => {}) };
}
