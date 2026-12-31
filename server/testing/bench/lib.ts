// Shared helpers for the load benchmark harness (ported from the #299 spike).
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { cleanEnv, exe } from "../kman.ts";

export type Kind = "go" | "fast" | "safe";

export interface Install {
  admin: string;
  mockPort: number;
  keys: { id: string; secret: string; name: string }[];
}

export interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export interface Server {
  child: ChildProcess;
  log: () => string;
  stop: () => Promise<number | null>;
  readyMs: number;
  dir: string;
}

export const nodeBin = path.resolve(process.env["KMAN_NODE_BIN"] ?? exe);
export const goBin = process.env["KMAN_GO_BIN"] ? path.resolve(process.env["KMAN_GO_BIN"]) : "";
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const tracked = new Set<ChildProcess>();
process.on("exit", () => {
  for (const child of tracked) child.kill("SIGKILL");
});
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(sig, () => process.exit(1));
}

export function track(child: ChildProcess): void {
  tracked.add(child);
  child.once("exit", () => tracked.delete(child));
}

export function makeBenchDir(custom?: string): { root: string; temporary: boolean } {
  const explicit = custom ?? process.env["KMAN_BENCH_DIR"];
  if (explicit) {
    const root = path.resolve(explicit);
    fs.mkdirSync(root, { recursive: true });
    return { root, temporary: false };
  }
  return { root: fs.mkdtempSync(path.join(os.tmpdir(), "kman-bench-")), temporary: true };
}

export function readInstall(benchRoot: string): Install {
  return JSON.parse(fs.readFileSync(path.join(benchRoot, "base", "install.json"), "utf8")) as Install;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as net.AddressInfo;
      server.close((err) => (err ? reject(err) : resolve(address.port)));
    });
  });
}

// Recursive copy without fs.cp/fs.copyFile, which server/.oxlintrc.json forbids.
export function copyDir(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDir(from, to);
    } else if (entry.isFile()) {
      fs.writeFileSync(to, fs.readFileSync(from), { mode: fs.statSync(from).mode & 0o777 });
    }
  }
}

export function copyInstall(benchRoot: string, name: string, proxyPort: number, adminPort: number): string {
  const base = path.join(benchRoot, "base");
  const dir = path.join(benchRoot, "runs", name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  copyDir(path.join(base, "data"), path.join(dir, "data"));
  copyDir(path.join(base, "config"), path.join(dir, "config"));
  const yaml = path.join(dir, "config", "kman.yaml");
  const text = fs.readFileSync(yaml, "utf8");
  const moved = text
    .replaceAll(path.join(base, "data"), path.join(dir, "data"))
    .replaceAll(path.join(base, "config", "master.key"), path.join(dir, "config", "master.key"))
    .replace(/^proxy_listen: .*$/m, `proxy_listen: 127.0.0.1:${proxyPort}`)
    .replace(/^admin_listen: .*$/m, `admin_listen: 127.0.0.1:${adminPort}`);
  if (moved === text) throw new Error("kman.yaml does not name the base data directory");
  fs.writeFileSync(yaml, moved, { mode: 0o600 });
  return dir;
}

function isReady(proxyPort: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port: proxyPort, path: "/kman/readyz", agent: false, timeout: 250 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.once("error", () => resolve(false));
    req.once("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

export async function startServer(
  kind: Kind,
  dir: string,
  proxyPort: number,
  certFile: string,
  extraEnv: Record<string, string> = {},
): Promise<Server> {
  const binary = kind === "go" ? goBin : nodeBin;
  if (!binary || !fs.existsSync(binary)) {
    throw new Error(`missing ${kind} binary: ${binary || "(unset)"}`);
  }
  const args = [...(kind === "safe" ? ["--node-options=--jitless"] : []), "serve", "--config-dir", path.join(dir, "config")];
  const logFile = path.join(dir, `${kind}.log`);
  const fd = fs.openSync(logFile, "w");
  const t0 = performance.now();
  const child = spawn(binary, args, {
    env: cleanEnv({ HOME: dir, SSL_CERT_FILE: certFile, ...extraEnv }),
    stdio: ["ignore", fd, fd],
  });
  fs.closeSync(fd);
  track(child);
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const log = () => fs.readFileSync(logFile, "utf8");
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${kind} stopped early:\n${log().slice(-2000)}`);
    }
    if (await isReady(proxyPort)) break;
    if (performance.now() - t0 > 20_000) {
      child.kill("SIGKILL");
      throw new Error(`${kind} did not become ready:\n${log().slice(-2000)}`);
    }
    await sleep(5);
  }
  return {
    child,
    log,
    dir,
    readyMs: performance.now() - t0,
    stop: async () => {
      child.kill("SIGTERM");
      return exited;
    },
  };
}

export function call(options: Omit<http.RequestOptions, "headers"> & { headers?: http.OutgoingHttpHeaders }, body?: string | Buffer): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        ...options,
        headers: {
          ...(body !== undefined ? { "Content-Length": Buffer.byteLength(body) } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
        res.once("error", reject);
      },
    );
    req.once("error", reject);
    req.end(body);
  });
}

export async function adminRequest(
  adminPort: number,
  token: string,
  method: string,
  reqPath: string,
  body?: unknown,
  agent?: http.Agent,
): Promise<unknown> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const res = await call(
    {
      port: adminPort,
      method,
      path: `/admin/v1${reqPath}`,
      agent,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(payload !== undefined ? { "Content-Type": "application/json" } : {}),
      },
    },
    payload,
  );
  if (res.status >= 300) {
    throw new Error(`${method} ${reqPath}: ${res.status} ${res.body.toString("utf8")}`);
  }
  if (res.body.length > 0 && /json/.test(res.headers["content-type"] ?? "")) {
    return JSON.parse(res.body.toString("utf8")) as unknown;
  }
  return res.body;
}

const sqliteHeader = Buffer.from("SQLite format 3\0", "latin1");

// Streams POST /admin/v1/backup, checks the SQLite magic header on the first bytes, and discards the rest.
export function drainBackup(adminPort: number, token: string, agent: http.Agent): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: adminPort,
        method: "POST",
        path: "/admin/v1/backup",
        agent,
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        if (res.statusCode !== 200) {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.once("end", () => reject(new Error(`POST /backup: ${res.statusCode} ${Buffer.concat(chunks).toString("utf8")}`)));
          res.once("error", reject);
          return;
        }
        let head: Buffer = Buffer.alloc(0);
        let checked = false;
        res.on("data", (chunk: Buffer) => {
          if (checked) return;
          head = head.length === 0 ? chunk : Buffer.concat([head, chunk]);
          if (head.length >= sqliteHeader.length) {
            checked = true;
            if (!head.subarray(0, sqliteHeader.length).equals(sqliteHeader)) {
              res.destroy(new Error("backup response is not a SQLite database"));
            }
          }
        });
        res.once("end", () => {
          if (!checked) reject(new Error("backup response was shorter than SQLite header"));
          else resolve();
        });
        res.once("error", reject);
      },
    );
    req.once("error", reject);
    req.end();
  });
}

export async function startMocks(count: number, port: number, keyFile: string, certFile: string): Promise<{ stop: () => void }> {
  const payload = JSON.stringify({ port, keyFile, certFile });
  const children = Array.from({ length: count }, () =>
    spawn(process.execPath, [path.join(import.meta.dirname, "mock.ts"), payload], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    }),
  );
  for (const child of children) track(child);
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve, reject) => {
          child.once("message", () => resolve());
          child.once("error", reject);
          child.once("exit", (code) => {
            if (code !== 0) reject(new Error(`mock exited with code ${String(code)}`));
          });
        }),
    ),
  );
  return {
    stop: () => {
      for (const child of children) child.kill("SIGKILL");
    },
  };
}

export function readCpuSeconds(pid: number): number | undefined {
  try {
    const rest = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1];
    if (!rest) return undefined;
    const fields = rest.split(" ");
    return (Number(fields[11]) + Number(fields[12])) / 100;
  } catch {
    return undefined;
  }
}

export function readStatusMB(pid: number, field: "VmRSS" | "VmHWM"): number | undefined {
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const match = new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(status);
    return match ? Number(match[1]) / 1024 : undefined;
  } catch {
    return undefined;
  }
}
