import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test as base, expect, type Page } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const defaultBin = path.resolve(repoRoot, "web/.vite/kman-e2e");

async function getFreePorts(count: number): Promise<number[]> {
  const servers: net.Server[] = [];
  const ports: number[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const srv = net.createServer();
      srv.unref();
      await new Promise<void>((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = srv.address();
      if (!addr || typeof addr === "string") throw new Error("failed to allocate port");
      servers.push(srv);
      ports.push(addr.port);
    }
    return ports;
  } finally {
    await Promise.all(
      servers.map(
        (srv) => new Promise<void>((resolve) => srv.close(() => resolve())),
      ),
    );
  }
}

export interface CSPViolationRecord {
  violatedDirective: string;
  effectiveDirective: string;
  blockedURI: string;
  sourceFile: string;
  lineNumber: number;
}

export class KmanInstance {
  readonly binPath: string;
  readonly rootDir: string;
  readonly configDir: string;
  readonly dataDir: string;
  readonly proxyPort: number;
  readonly adminPort: number;
  readonly proxyURL: string;
  readonly adminURL: string;
  readonly dashboardURL: string;

  private proc: ChildProcess | null = null;
  private logLines: string[] = [];
  private currentSetupURL: string | null = null;
  private currentSetupToken: string | null = null;
  private mintedOwnerToken = "";

  private constructor(opts: {
    binPath: string;
    rootDir: string;
    configDir: string;
    dataDir: string;
    proxyPort: number;
    adminPort: number;
  }) {
    this.binPath = opts.binPath;
    this.rootDir = opts.rootDir;
    this.configDir = opts.configDir;
    this.dataDir = opts.dataDir;
    this.proxyPort = opts.proxyPort;
    this.adminPort = opts.adminPort;
    this.proxyURL = `http://127.0.0.1:${opts.proxyPort}`;
    this.adminURL = `http://127.0.0.1:${opts.adminPort}`;
    this.dashboardURL = `http://kman.localhost:${opts.adminPort}`;
  }

  static async start(): Promise<KmanInstance> {
    const binPath = process.env.KMAN_BIN || defaultBin;
    if (!fs.existsSync(binPath)) {
      throw new Error(`Compiled kman binary not found at ${binPath}`);
    }

    const masterKey = execFileSync(binPath, ["keygen"], {
      encoding: "utf8",
      env: cleanEnv(),
    });

    for (let attempt = 1; ; attempt++) {
      const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kman-pw-"));
      const configDir = path.join(rootDir, "config");
      const dataDir = path.join(rootDir, "data");
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const masterKeyPath = path.join(configDir, "master.key");
      fs.writeFileSync(masterKeyPath, masterKey, { mode: 0o600 });

      const [proxyPort, adminPort] = await getFreePorts(2);
      const instance = new KmanInstance({
        binPath,
        rootDir,
        configDir,
        dataDir,
        proxyPort,
        adminPort,
      });

      try {
        await instance.spawnServe({
          KMAN_MASTER_KEY_FILE: masterKeyPath,
          KMAN_DATA_DIR: dataDir,
          KMAN_PROXY_LISTEN: `127.0.0.1:${proxyPort}`,
          KMAN_ADMIN_LISTEN: `127.0.0.1:${adminPort}`,
        });
        return instance;
      } catch (err) {
        await instance.cleanup();
        if (attempt < 4 && err instanceof Error && err.message.includes("address already in use")) {
          continue;
        }
        throw err;
      }
    }
  }

  get ownerToken(): string {
    if (!this.mintedOwnerToken) {
      throw new Error("KmanInstance.mintOwnerToken(password) must be called before reading ownerToken");
    }
    return this.mintedOwnerToken;
  }

  async mintOwnerToken(password: string, name = "owner"): Promise<string> {
    if (this.mintedOwnerToken) {
      return this.mintedOwnerToken;
    }
    const login = await this.uiRequest<{ ok?: boolean }>("POST", "/ui/api/auth/login", { password });
    if (login.status !== 200 || !login.cookie) {
      throw new Error(`mintOwnerToken login failed (${login.status}): ${login.raw}`);
    }
    try {
      const stepUp = await this.uiRequest("POST", "/ui/api/auth/step-up", { password }, login.cookie);
      if (stepUp.status !== 200) {
        throw new Error(`mintOwnerToken step-up failed (${stepUp.status}): ${stepUp.raw}`);
      }
      const created = await this.uiRequest<{ secret?: string }>(
        "POST",
        "/ui/api/v1/admin-tokens",
        { name },
        login.cookie,
      );
      if (created.status !== 201 || !created.data?.secret) {
        throw new Error(`mintOwnerToken create token failed (${created.status}): ${created.raw}`);
      }
      this.mintedOwnerToken = created.data.secret;
      return this.mintedOwnerToken;
    } finally {
      await this.uiRequest("POST", "/ui/api/auth/logout", undefined, login.cookie).catch(() => {});
    }
  }

  private uiRequest<T = unknown>(
    method: string,
    reqPath: string,
    body?: unknown,
    cookie?: string,
  ): Promise<{ status: number; data: T; raw: string; cookie?: string }> {
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const req = http.request(
        {
          host: "127.0.0.1",
          port: this.adminPort,
          method,
          path: reqPath,
          headers: {
            Host: `kman.localhost:${this.adminPort}`,
            Origin: this.dashboardURL,
            "Sec-Fetch-Site": "same-origin",
            ...(cookie ? { Cookie: cookie } : {}),
            ...(payload !== undefined
              ? {
                  "Content-Type": "application/json",
                  "Content-Length": String(Buffer.byteLength(payload)),
                }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            const setCookies = res.headers["set-cookie"] ?? [];
            const firstPair = setCookies[0]?.split(";", 1)[0];
            let data = undefined as T;
            if (raw) {
              try {
                data = JSON.parse(raw) as T;
              } catch {
                // Keep raw text when response is non-JSON.
              }
            }
            resolve({ status: res.statusCode ?? 0, data, raw, cookie: firstPair });
          });
        },
      );
      req.on("error", reject);
      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    });
  }

  get setupURL(): string | null {
    return this.currentSetupURL;
  }

  get setupToken(): string | null {
    return this.currentSetupToken;
  }

  logs(): string {
    return this.logLines.join("\n");
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.spawnServe();
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      proc.once("exit", done);
      proc.kill("SIGTERM");
      setTimeout(() => {
        if (!settled) {
          proc.kill("SIGKILL");
          done();
        }
      }, 5000).unref();
    });
  }

  async cleanup(): Promise<void> {
    await this.stop();
    fs.rmSync(this.rootDir, { recursive: true, force: true });
  }

  private async spawnServe(extraEnv?: Record<string, string>): Promise<void> {
    this.currentSetupURL = null;
    this.currentSetupToken = null;
    const proc = spawn(
      this.binPath,
      ["serve", "--config-dir", this.configDir, "--allow-debug"],
      {
        env: { ...cleanEnv(), ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    this.proc = proc;

    const setupRe = /msg="dashboard setup required" url=(http:\/\/kman\.localhost:\d+\/ui\/setup\/(\S+))/;

    await new Promise<void>((resolve, reject) => {
      let buffer = "";
      let ready = false;
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for kman serve.\nLogs:\n${this.logs()}`));
      }, 15_000);

      const handleLine = (line: string) => {
        this.logLines.push(line);
        const setupMatch = line.match(setupRe);
        if (setupMatch) {
          this.currentSetupURL = setupMatch[1]!;
          this.currentSetupToken = setupMatch[2]!;
        }
        if (
          !ready &&
          (line.includes('msg="dashboard setup required"') || line.includes('msg="dashboard ready"'))
        ) {
          ready = true;
          clearTimeout(timer);
          resolve();
        }
      };

      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (line.trim()) handleLine(line);
        }
      };

      proc.stderr?.on("data", onData);
      proc.stdout?.on("data", onData);
      proc.once("exit", (code) => {
        if (!ready) {
          clearTimeout(timer);
          reject(new Error(`kman serve exited early with code ${code}.\nLogs:\n${this.logs()}`));
        }
      });
    });
  }
}

function cleanEnv(): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith("KMAN_")) {
      out[k] = v;
    }
  }
  return out;
}

declare global {
  interface Window {
    __kmanCSPViolations?: CSPViolationRecord[];
  }
}

export async function attachSecurityGuards(
  page: Page,
  allowedOrigin: string,
): Promise<{
  assertClean: () => Promise<void>;
}> {
  const pageErrors: string[] = [];
  const consoleCSPErrors: string[] = [];
  const externalRequests: string[] = [];

  await page.addInitScript(() => {
    window.__kmanCSPViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.__kmanCSPViolations?.push({
        violatedDirective: event.violatedDirective,
        effectiveDirective: event.effectiveDirective,
        blockedURI: event.blockedURI,
        sourceFile: event.sourceFile,
        lineNumber: event.lineNumber,
      });
    });
  });

  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  page.on("console", (msg) => {
    if (msg.type() === "error" && msg.text().toLowerCase().includes("content security policy")) {
      consoleCSPErrors.push(msg.text());
    }
  });

  page.on("request", (req) => {
    const url = req.url();
    if (
      url.startsWith(allowedOrigin) ||
      url.startsWith("http://127.0.0.1:") ||
      url.startsWith("data:") ||
      url.startsWith("blob:") ||
      url === "about:blank"
    ) {
      return;
    }
    externalRequests.push(url);
  });

  return {
    assertClean: async () => {
      const domViolations = await page
        .evaluate(() => window.__kmanCSPViolations ?? [])
        .catch(() => [] as CSPViolationRecord[]);
      expect(domViolations, "Unexpected securitypolicyviolation events").toEqual([]);
      expect(consoleCSPErrors, "Unexpected CSP console errors").toEqual([]);
      expect(pageErrors, "Unexpected uncaught page errors").toEqual([]);
      expect(externalRequests, "Unexpected external network requests").toEqual([]);
    },
  };
}

export const test = base.extend<{
  kman: KmanInstance;
}>({
  kman: async ({}, use) => {
    const instance = await KmanInstance.start();
    try {
      await use(instance);
    } finally {
      await instance.cleanup();
    }
  },
  page: async ({ page, kman }, use) => {
    const guard = await attachSecurityGuards(page, kman.dashboardURL);
    await use(page);
    await guard.assertClean();
  },
});

export { expect };
