import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import type { Page } from "@playwright/test";
import { attachSecurityGuards, expect, test, type KmanInstance } from "./fixtures.ts";

const TEST_PASSWORD = "correct-horse-battery-2026";

function encodeMMDBString(s: string): Buffer {
  const bytes = Buffer.from(s, "utf8");
  if (bytes.length < 29) {
    return Buffer.concat([Buffer.from([(2 << 5) | bytes.length]), bytes]);
  }
  if (bytes.length < 285) {
    return Buffer.concat([Buffer.from([(2 << 5) | 29, bytes.length - 29]), bytes]);
  }
  throw new Error(`MMDB string too long: ${bytes.length}`);
}

function encodeMMDBUint16(n: number): Buffer {
  if (n === 0) return Buffer.from([5 << 5]);
  if (n <= 0xff) return Buffer.from([(5 << 5) | 1, n]);
  return Buffer.from([(5 << 5) | 2, (n >> 8) & 0xff, n & 0xff]);
}

function encodeMMDBUint32(n: number): Buffer {
  if (n === 0) return Buffer.from([6 << 5]);
  const bytes: number[] = [];
  let v = n >>> 0;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return Buffer.from([(6 << 5) | bytes.length, ...bytes]);
}

function encodeMMDBUint64(n: number): Buffer {
  if (n === 0) return Buffer.from([0, 9 - 7]);
  const bytes: number[] = [];
  let v = BigInt(n);
  while (v > 0n) {
    bytes.unshift(Number(v & 0xffn));
    v >>= 8n;
  }
  return Buffer.from([bytes.length, 9 - 7, ...bytes]);
}

function encodeMMDBMap(entries: Array<[string, Buffer]>): Buffer {
  const parts: Buffer[] = [Buffer.from([(7 << 5) | entries.length])];
  for (const [k, v] of entries) {
    parts.push(encodeMMDBString(k), v);
  }
  return Buffer.concat(parts);
}

function encodeMMDBStringArray(items: string[]): Buffer {
  return Buffer.concat([
    Buffer.from([items.length, 11 - 7]),
    ...items.map(encodeMMDBString),
  ]);
}

function buildMinimalMMDB(opts: {
  databaseType: string;
  record: Buffer;
}): Buffer {
  // Single node (node_count=1, record_size=24): both left and right point to data offset 0 (1 + 16 = 17).
  const tree = Buffer.from([0x00, 0x00, 0x11, 0x00, 0x00, 0x11]);
  const separator = Buffer.alloc(16, 0);
  const metaMarker = Buffer.concat([
    Buffer.from([0xab, 0xcd, 0xef]),
    Buffer.from("MaxMind.com", "ascii"),
  ]);
  const metadata = encodeMMDBMap([
    ["binary_format_major_version", encodeMMDBUint16(2)],
    ["binary_format_minor_version", encodeMMDBUint16(0)],
    ["build_epoch", encodeMMDBUint64(1700000000)],
    ["database_type", encodeMMDBString(opts.databaseType)],
    ["description", encodeMMDBMap([["en", encodeMMDBString("e2e test")]])],
    ["ip_version", encodeMMDBUint16(4)],
    ["languages", encodeMMDBStringArray(["en"])],
    ["node_count", encodeMMDBUint32(1)],
    ["record_size", encodeMMDBUint16(24)],
  ]);
  return Buffer.concat([tree, separator, opts.record, metaMarker, metadata]);
}

async function startMockDBIPServer(): Promise<{
  baseURL: string;
  requests: string[];
  close: () => Promise<void>;
}> {
  const countryDB = buildMinimalMMDB({
    databaseType: "DBIP-Country-Lite",
    record: encodeMMDBMap([
      ["country", encodeMMDBMap([["iso_code", encodeMMDBString("US")]])],
    ]),
  });
  const asnDB = buildMinimalMMDB({
    databaseType: "DBIP-ASN-Lite",
    record: encodeMMDBMap([
      ["autonomous_system_number", encodeMMDBUint32(64500)],
      ["autonomous_system_organization", encodeMMDBString("Test Network")],
    ]),
  });

  const countryGz = zlib.gzipSync(countryDB);
  const asnGz = zlib.gzipSync(asnDB);
  const requests: string[] = [];

  const server = http.createServer((req, res) => {
    const reqPath = req.url ?? "";
    requests.push(reqPath);
    if (/^\/free\/dbip-country-lite-\d{4}-\d{2}\.mmdb\.gz$/.test(reqPath)) {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(countryGz);
      return;
    }
    if (/^\/free\/dbip-asn-lite-\d{4}-\d{2}\.mmdb\.gz$/.test(reqPath)) {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(asnGz);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${addr.port}/free`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function adminRequest<T>(
  kman: KmanInstance,
  method: string,
  reqPath: string,
  body?: unknown,
): Promise<{ status: number; data: T; raw: string }> {
  const res = await fetch(`${kman.adminURL}${reqPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${kman.ownerToken}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  return {
    status: res.status,
    data: (raw ? JSON.parse(raw) : undefined) as T,
    raw,
  };
}

async function completePasswordSetup(page: Page, setupURL: string): Promise<void> {
  await page.goto(setupURL);
  await page.getByLabel(/^operator password$/i).fill(TEST_PASSWORD);
  await page.getByLabel(/^confirm password$/i).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: /save password & continue/i }).click();
  await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
  await page.getByRole("button", { name: /skip setup wizard/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
}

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

test("GeoIP hot reload and Maintenance (backup, prune, online restore, online file rekey) end-to-end", async ({
  page,
  kman,
}, testInfo) => {
  const dbipMock = await startMockDBIPServer();
  try {
    await completePasswordSetup(page, kman.setupURL!);
    await kman.mintOwnerToken(TEST_PASSWORD);

    // Seed pre-backup upstream, credential, and virtual key.
    const upRes = await adminRequest<{ id: string }>(kman, "POST", "/admin/v1/upstreams", {
      name: "pre-backup-openai",
      host: "127.0.0.1",
      port: 18080,
      tls: false,
      profile: "openai",
      path_allowlist: ["POST /v1/chat/completions"],
      credential: { name: "main", secret: "sk-pre-backup-secret-123456" },
    });
    expect(upRes.status).toBe(201);

    const keyRes = await adminRequest<{ key: { id: string } }>(kman, "POST", "/admin/v1/keys", {
      upstream: "pre-backup-openai",
      name: "geoip-lock-key",
    });
    expect(keyRes.status).toBe(201);
    const keyId = keyRes.data.key.id;

    // Before GeoIP download, setting allowed_countries is refused.
    const preCountryLock = await adminRequest(kman, "PATCH", `/admin/v1/keys/${keyId}`, {
      policy: { allowed_countries: ["US"] },
    });
    expect(preCountryLock.status).toBe(400);

    // 1. GeoIP tab: initial status + one-click DB-IP Lite download + hot reload.
    await page.goto(`${kman.dashboardURL}/ui/settings/geoip`);
    await expect(page.getByTestId("geoip-country-status")).toHaveText(/not loaded/i);
    await expect(page.getByTestId("geoip-asn-status")).toHaveText(/not loaded/i);
    await expect(page.getByTestId("geoip-attribution")).toContainText(/DB-IP/i);
    await expect(page.getByTestId("geoip-attribution")).toContainText(/CC BY 4\.0/i);

    await page.getByText(/mirror url override/i).click();
    await page.getByLabel(/db-ip lite mirror base url/i).fill(dbipMock.baseURL);
    await page.getByTestId("geoip-update-btn").click();

    await expect(page.getByTestId("geoip-update-success")).toBeVisible();
    await expect(page.getByTestId("geoip-country-status")).toContainText(/loaded/i);
    await expect(page.getByTestId("geoip-country-status")).toContainText("dbip-country-lite.mmdb");
    await expect(page.getByTestId("geoip-asn-status")).toContainText(/loaded/i);
    await expect(page.getByTestId("geoip-asn-status")).toContainText("dbip-asn-lite.mmdb");
    await expect(page.getByTestId("geoip-age-days")).toHaveText("0 days");
    expect(dbipMock.requests.length).toBeGreaterThanOrEqual(2);

    // Prove hot reload without restarting kman: country lock now succeeds immediately!
    const postCountryLock = await adminRequest(kman, "PATCH", `/admin/v1/keys/${keyId}`, {
      policy: { allowed_countries: ["US"] },
    });
    expect(postCountryLock.status).toBe(200);

    // 2. Maintenance tab: Encrypted Backup Download (step-up protected).
    await page.getByRole("tab", { name: "Maintenance" }).click();
    await expect(page.getByTestId("maintenance-backup-btn")).toBeVisible();

    const downloadPromise = page.waitForEvent("download");
    await page.getByTestId("maintenance-backup-btn").click();

    const stepUp = page.getByTestId("step-up-overlay");
    await expect(stepUp).toBeVisible();
    await stepUp.getByLabel(/current password/i).fill(TEST_PASSWORD);
    await stepUp.getByRole("button", { name: /confirm and continue/i }).click();
    await expect(stepUp).toBeHidden();

    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^kman-backup-\d{8}T\d{6}Z\.db$/);
    const backupPath = testInfo.outputPath(download.suggestedFilename());
    await download.saveAs(backupPath);
    const backupHeader = fs.readFileSync(backupPath).subarray(0, 15).toString("ascii");
    expect(backupHeader).toBe("SQLite format 3");
    await expect(page.getByTestId("backup-success")).toContainText(download.suggestedFilename());

    // Mutate state AFTER taking backup so restore rollback is observable.
    const postUp = await adminRequest(kman, "POST", "/admin/v1/upstreams", {
      name: "post-backup-anthropic",
      host: "127.0.0.1",
      port: 18081,
      tls: false,
      profile: "anthropic",
      sdk_base_path: "/anthropic",
      path_allowlist: ["POST /v1/messages"],
      credential: { name: "anthropic-main", secret: "sk-ant-post-backup-999" },
    });
    expect(postUp.status, postUp.raw).toBe(201);

    // 3. Data Prune: future-date validation + audit_log typed PRUNE AUDIT confirmation.
    const cutoffInput = page.getByLabel(/prune records older than/i);
    const pruneBtn = page.getByTestId("maintenance-prune-btn");
    await cutoffInput.fill("2099-01-01T00:00");
    await pruneBtn.click();
    await expect(page.getByTestId("prune-error")).toContainText(/future/i);

    await page.waitForTimeout(1200);
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const past = new Date(Date.now() - 500);
    const pastLocal = `${past.getFullYear()}-${pad2(past.getMonth() + 1)}-${pad2(past.getDate())}T${pad2(past.getHours())}:${pad2(past.getMinutes())}:${pad2(past.getSeconds())}`;
    await cutoffInput.fill(pastLocal);
    await page.getByLabel(/also prune audit log entries/i).click();
    await expect(pruneBtn).toBeDisabled();
    await page.getByLabel(/type PRUNE AUDIT/i).fill("PRUNE AUDIT");
    await expect(pruneBtn).toBeEnabled();
    await pruneBtn.click();

    const pruneResult = page.getByTestId("prune-result");
    await expect(pruneResult).toBeVisible();
    await expect(pruneResult).toContainText(/events/i);
    await expect(pruneResult).toContainText(/hourly usage/i);
    await expect(pruneResult).toContainText(/delivered alerts/i);
    await expect(pruneResult).toContainText(/audit log entries/i);
    const auditDeleted = Number(
      (await pruneResult.locator("dd").nth(3).textContent())?.trim() ?? "0",
    );
    expect(auditDeleted).toBeGreaterThanOrEqual(1);

    // 4. Online Restore: invalid file refused without disrupting session, then valid backup restores & redirects to /ui/login.
    const corruptPath = testInfo.outputPath("corrupt.db");
    fs.writeFileSync(corruptPath, "not-a-valid-kman-backup-file");
    await page.getByTestId("restore-file-input").setInputFiles(corruptPath);
    await expect(page.getByTestId("restore-selected-file")).toContainText("corrupt.db");
    await page.getByTestId("maintenance-restore-btn").click();
    await expect(page.getByTestId("restore-error")).toBeVisible();

    // Session must still be intact after refused restore.
    await page.reload();
    await expect(page.getByTestId("sse-status")).toHaveText(/Stream: live/);

    // Upload valid backup -> succeeds, clears sessions, redirects to /ui/login without reauth modal.
    await page.getByTestId("restore-file-input").setInputFiles(backupPath);
    await expect(page.getByTestId("restore-selected-file")).toContainText(download.suggestedFilename());
    await page.getByTestId("maintenance-restore-btn").click();

    await expect(page).toHaveURL(/\/ui\/login$/);
    await expect(page.getByTestId("session-expired-overlay")).toBeHidden();
    await expect(page.getByRole("heading", { name: /sign in to dashboard/i })).toBeVisible();

    // Re-login after restore and verify post-backup upstream was rolled back.
    await page.getByLabel(/operator password/i).fill(TEST_PASSWORD);
    await page.getByRole("button", { name: /^sign in$/i }).click();
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

    const afterRestoreUps = await adminRequest<{ upstreams: Array<{ name: string }> }>(
      kman,
      "GET",
      "/admin/v1/upstreams",
    );
    expect(afterRestoreUps.data.upstreams.map((u) => u.name)).toEqual(["pre-backup-openai"]);

    // 5. Online File Rekey: backup reminder + confirmation + step-up + result summary.
    await page.goto(`${kman.dashboardURL}/ui/settings/maintenance`);
    await expect(page.getByTestId("rekey-key-source")).toContainText("file");
    await expect(page.getByTestId("rekey-backup-reminder")).toBeVisible();

    const rekeyBtn = page.getByTestId("maintenance-rekey-btn");
    await expect(rekeyBtn).toBeDisabled();
    await page.getByLabel(/i have downloaded a backup/i).click();
    await expect(rekeyBtn).toBeEnabled();
    await rekeyBtn.click();

    const rekeyStepUp = page.getByTestId("step-up-overlay");
    await expect(rekeyStepUp).toBeVisible();
    await rekeyStepUp.getByLabel(/current password/i).fill(TEST_PASSWORD);
    await rekeyStepUp.getByRole("button", { name: /confirm and continue/i }).click();
    await expect(rekeyStepUp).toBeHidden();

    const rekeyResult = page.getByTestId("rekey-result");
    await expect(rekeyResult).toBeVisible();
    await expect(rekeyResult).toContainText(/dek_/);
    await expect(rekeyResult).toContainText("1");
  } finally {
    await dbipMock.close();
  }
});

test("external env key source displays read-only rekey guidance and disables online rekey", async ({
  browser,
}) => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const binPath = process.env.KMAN_BIN || path.resolve(here, "../.vite/kman-e2e");
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kman-pw-env-"));
  const configDir = path.join(rootDir, "config");
  const dataDir = path.join(rootDir, "data");
  const proxyPort = await getFreePort();
  const adminPort = await getFreePort();
  const dashboardURL = `http://kman.localhost:${adminPort}`;

  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith("KMAN_")) {
      cleanEnv[k] = v;
    }
  }

  let proc: ChildProcess | null = null;
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  try {
    const masterKey = execFileSync(binPath, ["keygen"], { encoding: "utf8", env: cleanEnv }).trim();
    const envWithKey = {
      ...cleanEnv,
      KMAN_MASTER_KEY: masterKey,
      KMAN_DATA_DIR: dataDir,
      KMAN_PROXY_LISTEN: `127.0.0.1:${proxyPort}`,
      KMAN_ADMIN_LISTEN: `127.0.0.1:${adminPort}`,
    };

    let setupURL: string | null = null;
    proc = spawn(binPath, ["serve", "--config-dir", configDir, "--allow-debug"], {
      env: envWithKey,
      stdio: ["ignore", "pipe", "pipe"],
    });

    await new Promise<void>((resolve, reject) => {
      let buffer = "";
      let ready = false;
      const timer = setTimeout(() => reject(new Error("Timed out starting env-key kman")), 15_000);
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const m = line.match(/msg="dashboard setup required" url=(http:\/\/kman\.localhost:\d+\/ui\/setup\/\S+)/);
          if (m) setupURL = m[1]!;
          if (!ready && line.includes('msg="dashboard setup required"')) {
            ready = true;
            clearTimeout(timer);
            resolve();
          }
        }
      };
      proc!.stderr?.on("data", onData);
      proc!.stdout?.on("data", onData);
      proc!.once("exit", (code) => {
        if (!ready) {
          clearTimeout(timer);
          reject(new Error(`env-key kman exited early with code ${code}`));
        }
      });
    });

    const guard = await attachSecurityGuards(page, dashboardURL);
    await completePasswordSetup(page, setupURL!);
    await page.goto(`${dashboardURL}/ui/settings/maintenance`);

    await expect(page.getByTestId("rekey-key-source")).toContainText("env");
    await expect(page.getByTestId("rekey-guidance")).toContainText("KMAN_MASTER_KEY");
    await expect(page.getByTestId("maintenance-rekey-btn")).toBeDisabled();
    await guard.assertClean();
  } finally {
    await ctx.close();
    if (proc) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        proc!.once("exit", done);
        proc!.kill("SIGTERM");
        setTimeout(() => {
          if (!settled) {
            proc!.kill("SIGKILL");
            done();
          }
        }, 5000).unref();
      });
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("restoring a pre-v0.4.0 v0.3.1 backup redirects to /ui/setup/<token> and completes onboarding", async ({
  browser,
}) => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../..");
  const binPath = process.env.KMAN_BIN || path.resolve(here, "../.vite/kman-e2e");
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "kman-pw-v031-restore-"));
  const configDir = path.join(rootDir, "config");
  const dataDir = path.join(rootDir, "data");
  const proxyPort = await getFreePort();
  const adminPort = await getFreePort();
  const dashboardURL = `http://kman.localhost:${adminPort}`;

  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith("KMAN_")) {
      cleanEnv[k] = v;
    }
  }

  let proc: ChildProcess | null = null;
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  try {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const fixtureKeyPath = path.join(
      repoRoot,
      "internal",
      "store",
      "fixturegen",
      "test-master.key",
    );
    const masterKeyPath = path.join(configDir, "master.key");
    fs.copyFileSync(fixtureKeyPath, masterKeyPath);
    fs.chmodSync(masterKeyPath, 0o600);

    let setupURL: string | null = null;
    proc = spawn(binPath, ["serve", "--config-dir", configDir, "--allow-debug"], {
      env: {
        ...cleanEnv,
        KMAN_MASTER_KEY_FILE: masterKeyPath,
        KMAN_DATA_DIR: dataDir,
        KMAN_PROXY_LISTEN: `127.0.0.1:${proxyPort}`,
        KMAN_ADMIN_LISTEN: `127.0.0.1:${adminPort}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    await new Promise<void>((resolve, reject) => {
      let buffer = "";
      let ready = false;
      const timer = setTimeout(() => reject(new Error("Timed out starting v0.3.1 test kman")), 15_000);
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const m = line.match(
            /msg="dashboard setup required" url=(http:\/\/kman\.localhost:\d+\/ui\/setup\/\S+)/,
          );
          if (m) setupURL = m[1]!;
          if (!ready && line.includes('msg="dashboard setup required"')) {
            ready = true;
            clearTimeout(timer);
            resolve();
          }
        }
      };
      proc!.stderr?.on("data", onData);
      proc!.stdout?.on("data", onData);
      proc!.once("exit", (code) => {
        if (!ready) {
          clearTimeout(timer);
          reject(new Error(`v0.3.1 test kman exited early with code ${code}`));
        }
      });
    });

    const guard = await attachSecurityGuards(page, dashboardURL);
    await completePasswordSetup(page, setupURL!);
    await page.goto(`${dashboardURL}/ui/settings/maintenance`);

    const v031Path = path.join(repoRoot, "internal", "store", "fixtures", "v0.3.1.db");
    await page.getByTestId("restore-file-input").setInputFiles(v031Path);
    await expect(page.getByTestId("restore-selected-file")).toContainText("v0.3.1.db");
    await page.getByTestId("maintenance-restore-btn").click();

    const stepUp = page.getByTestId("step-up-overlay");
    await expect(stepUp).toBeVisible();
    await stepUp.getByLabel(/current password/i).fill(TEST_PASSWORD);
    await stepUp.getByRole("button", { name: /confirm and continue/i }).click();
    await expect(stepUp).toBeHidden();

    // Post-restore redirect lands directly on /ui/setup/<token> for the passwordless v0.3.1 DB.
    await expect(page).toHaveURL(/\/ui\/setup\/[A-Za-z0-9_-]+$/);
    await expect(page.getByRole("heading", { name: /set operator password/i })).toBeVisible();

    await page.getByLabel(/^operator password$/i).fill("restored-operator-pw-2026");
    await page.getByLabel(/^confirm password$/i).fill("restored-operator-pw-2026");
    await page.getByRole("button", { name: /save password & continue/i }).click();
    await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
    await page.getByRole("button", { name: /skip setup wizard/i }).click();
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

    // Preserved v0.3.1 upstream data is live after restore + onboarding.
    await page.getByRole("link", { name: "Upstreams" }).click();
    await expect(page.getByRole("heading", { name: /upstreams & credentials/i })).toBeVisible();
    await expect(page.getByTestId("upstream-card-openai")).toBeVisible();
    await guard.assertClean();
  } finally {
    await ctx.close();
    if (proc) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        proc!.once("exit", done);
        proc!.kill("SIGTERM");
        setTimeout(() => {
          if (!settled) {
            proc!.kill("SIGKILL");
            done();
          }
        }, 5000).unref();
      });
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});
