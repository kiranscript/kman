import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test as base, expect, type Page } from "@playwright/test";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
const defaultBin = path.resolve(repoRoot, "web/.vite/kman-e2e");

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("failed to allocate port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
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
  readonly ownerToken: string;

  private proc: ChildProcess | null = null;
  private logLines: string[] = [];
  private currentSetupURL: string | null = null;
  private currentSetupToken: string | null = null;

  private constructor(opts: {
    binPath: string;
    rootDir: string;
    configDir: string;
    dataDir: string;
    proxyPort: number;
    adminPort: number;
    ownerToken: string;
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
    this.ownerToken = opts.ownerToken;
  }

  static async start(): Promise<KmanInstance> {
    const binPath = process.env.KMAN_BIN || defaultBin;
    if (!fs.existsSync(binPath)) {
      throw new Error(`Compiled kman binary not found at ${binPath}`);
    }

    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kman-pw-"));
    const configDir = path.join(rootDir, "config");
    const dataDir = path.join(rootDir, "data");
    const proxyPort = await getFreePort();
    const adminPort = await getFreePort();

    const initOut = execFileSync(
      binPath,
      [
        "init",
        "--config-dir",
        configDir,
        "--data-dir",
        dataDir,
        "--proxy-listen",
        `127.0.0.1:${proxyPort}`,
        "--admin-listen",
        `127.0.0.1:${adminPort}`,
        "--allow-debug",
        "--no-save-token",
      ],
      {
        encoding: "utf8",
        env: cleanEnv(),
      },
    );

    const tokenMatch = initOut.match(/The owner admin token, shown only this once:\s+(\S+)/);
    if (!tokenMatch) {
      throw new Error(`Could not parse owner admin token from kman init output:\n${initOut}`);
    }

    const instance = new KmanInstance({
      binPath,
      rootDir,
      configDir,
      dataDir,
      proxyPort,
      adminPort,
      ownerToken: tokenMatch[1]!,
    });

    await instance.spawnServe();
    return instance;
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

  private async spawnServe(): Promise<void> {
    this.currentSetupURL = null;
    this.currentSetupToken = null;
    const proc = spawn(
      this.binPath,
      ["serve", "--config-dir", this.configDir, "--allow-debug"],
      {
        env: {
          ...cleanEnv(),
          KMAN_REACT_DASHBOARD: "1",
        },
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
