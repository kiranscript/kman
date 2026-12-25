import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type KmanInstance } from "./fixtures.ts";

const TEST_PASSWORD = "correct-horse-battery-2026";

const XSS_SCRIPT = "<script>window.__xss=1;alert(1)</script>";
const XSS_IMG = `<img src=x onerror="window.__xss=2;alert(1)">`;
const XSS_SVG = `"'><svg onload=alert(1)>javascript:alert(1)`;
const XSS_URI = "javascript:alert(1)";

async function adminAPI<T = unknown>(
  kman: KmanInstance,
  method: string,
  apiPath: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${kman.adminURL}${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${kman.ownerToken}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T) : (undefined as T);
  return { status: res.status, data };
}

function nodeHTTPRequest(
  port: number,
  method: string,
  reqPath: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function setupAndSkipWizard(
  page: import("@playwright/test").Page,
  setupURL: string,
) {
  await page.goto(setupURL);
  await page.getByLabel(/^operator password$/i).fill(TEST_PASSWORD);
  await page.getByLabel(/^confirm password$/i).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: /save password & continue/i }).click();
  await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
  await page.getByRole("button", { name: /skip setup wizard/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
}

async function loginOperator(page: import("@playwright/test").Page, kman: KmanInstance) {
  await page.goto(`${kman.dashboardURL}/ui/login`);
  await page.getByLabel(/operator password/i).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
}

async function startMockUpstream(): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "/";
      if (url.startsWith("/v1/chat/completions") && req.method === "POST") {
        let model = "gpt-4o-mini";
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model?: string;
          };
          if (parsed.model) model = parsed.model;
        } catch {
          // ignore
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-sec-1",
            object: "chat.completion",
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 500,
              total_tokens: 1500,
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        // kman may still hold a connection open, and close waits for it.
        server.closeAllConnections();
      }),
  };
}

async function startStaticHTMLServer(html: string): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        // kman may still hold a connection open, and close waits for it.
        server.closeAllConnections();
      }),
  };
}

async function assertNoXSSAndStrictCSP(page: import("@playwright/test").Page) {
  const result = await page.evaluate(() => {
    const win = window as unknown as { __xss?: unknown };
    const styles = document.querySelectorAll("style").length;
    const inlineOnHandlers = document.querySelectorAll("[onerror],[onload],[onclick]").length;
    const evilImgs = document.querySelectorAll('img[src="x"]').length;
    const evilSvgs = document.querySelectorAll("svg[onload]").length;
    const inlineScripts = Array.from(document.querySelectorAll("script")).filter(
      (s) => !s.src && (s.textContent ?? "").includes("alert(1)"),
    ).length;
    const evilLinks = document.querySelectorAll('a[href^="javascript:"]').length;
    return {
      xssFlag: win.__xss ?? null,
      styles,
      inlineOnHandlers,
      evilImgs,
      evilSvgs,
      inlineScripts,
      evilLinks,
    };
  });
  expect(result.xssFlag, "Injected XSS payload executed").toBeNull();
  expect(result.styles, "Runtime inline <style> tag violates strict style-src CSP").toBe(0);
  expect(result.inlineOnHandlers).toBe(0);
  expect(result.evilImgs).toBe(0);
  expect(result.evilSvgs).toBe(0);
  expect(result.inlineScripts).toBe(0);
  expect(result.evilLinks).toBe(0);
}

test("XSS defense-in-depth and strict zero-violation CSP across all dashboard routes", async ({
  page,
  kman,
}) => {
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });

  const mock = await startMockUpstream();
  try {
    await setupAndSkipWizard(page, kman.setupURL!);
    await kman.mintOwnerToken(TEST_PASSWORD);

    // Seed entities via Admin API first, including arbitrary UTF-8 fields that accept hostile strings directly.
    const upRes = await adminAPI<{ id: string }>(kman, "POST", "/admin/v1/upstreams", {
      name: "sec-upstream",
      profile: "openai",
      host: "127.0.0.1",
      port: mock.port,
      tls: false,
      path_allowlist: ["* /**"],
      sdk_base_path: "/v1",
      sdk_env: "OPENAI_API_KEY",
      credential: { name: "sec-cred", secret: "sk-sec-provider-1234" },
    });
    expect(upRes.status).toBe(201);
    const upstreamsRes = await adminAPI<{
      upstreams: Array<{ id: string; credentials: Array<{ id: string; name: string }> }>;
    }>(kman, "GET", "/admin/v1/upstreams");
    expect(upstreamsRes.status).toBe(200);
    const credId = upstreamsRes.data.upstreams[0]!.credentials[0]!.id;

    const keyRes = await adminAPI<{ key: { id: string }; secret: string }>(
      kman,
      "POST",
      "/admin/v1/keys",
      {
        upstream: upRes.data.id,
        credential: credId,
        name: "sec-key",
        note: `Hostile note ${XSS_SCRIPT} ${XSS_SVG}`,
        tags: ["sec"],
        policy: { daily_budget_micro: 5_000_000 },
      },
    );
    expect(keyRes.status).toBe(201);
    const keyId = keyRes.data.key.id;
    const keySecret = keyRes.data.secret;

    const canaryRes = await adminAPI<{ canary: { id: string }; secret: string }>(
      kman,
      "POST",
      "/admin/v1/canaries",
      {
        name: "sec-canary",
        planted: `CI config ${XSS_IMG}`,
        tags: ["sec-canary"],
        ignore: ["198.51.100.0/24"],
      },
    );
    expect(canaryRes.status).toBe(201);
    const canaryId = canaryRes.data.canary.id;
    const canarySecret = canaryRes.data.secret;

    const ksRes = await adminAPI<{ id: number }>(kman, "POST", "/admin/v1/known-sources", {
      kind: "client",
      value: "sec-client/1",
      label: `Source ${XSS_IMG}`,
    });
    expect(ksRes.status).toBe(201);

    const chRes = await adminAPI<{ channel: { id: string } }>(
      kman,
      "POST",
      "/admin/v1/channels",
      {
        name: "sec-channel",
        kind: "webhook",
        url: "http://127.0.0.1:19999/webhook",
        min_severity: "low",
      },
    );
    expect(chRes.status).toBe(201);

    // Trigger real proxy traffic + canary fire with hostile User-Agent strings so events and detections carry them.
    const proxyOk = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${keySecret}`,
        "Content-Type": "application/json",
        "User-Agent": `${XSS_IMG}/1.0`,
      },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
    });
    expect(proxyOk.status).toBe(200);

    const canaryFire = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${canarySecret}`,
        "Content-Type": "application/json",
        "User-Agent": `${XSS_SCRIPT}/2.0`,
      },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
    });
    expect(canaryFire.status).toBe(401);

    // Update note via API to record another hostile audit entry; store hostile tags_json, names,
    // and evidence directly in SQLite and restart so kman reloads in-memory state cleanly.
    const patchRes = await adminAPI(kman, "PATCH", `/admin/v1/keys/${keyId}`, {
      note: `Updated ${XSS_IMG}`,
      tags: ["sec-updated"],
    });
    expect(patchRes.status).toBe(200);

    // kman is still running: wait for its writes, as its own connections do, or
    // an overlapping one fails this with "database is locked".
    const db = new DatabaseSync(path.join(kman.dataDir, "kman.db"), { timeout: 5000 });
    try {
      db.prepare("UPDATE upstreams SET name = ? WHERE id = ?").run(XSS_SCRIPT, upRes.data.id);
      db.prepare("UPDATE credentials SET name = ? WHERE id = ?").run(XSS_IMG, credId);
      db.prepare("UPDATE virtual_keys SET name = ?, tags_json = ? WHERE key_id = ?").run(
        `key-${XSS_SCRIPT}`,
        JSON.stringify([XSS_IMG, XSS_URI]),
        keyId,
      );
      db.prepare("UPDATE virtual_keys SET name = ? WHERE key_id = ?").run(
        `can-${XSS_SVG}`,
        canaryId,
      );
      db.prepare("UPDATE alert_channels SET name = ? WHERE id = ?").run(
        XSS_SVG,
        chRes.data.channel.id,
      );
      db.prepare("UPDATE known_sources SET value = ? WHERE id = ?").run(
        XSS_SVG,
        ksRes.data.id,
      );
    } finally {
      db.close();
    }

    await kman.restart();
    await page.goto(`${kman.dashboardURL}/ui/`);
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

    // Find the fired canary incident ID.
    const incidentsRes = await adminAPI<{ incidents: Array<{ id: number; key_id: string }> }>(
      kman,
      "GET",
      "/admin/v1/incidents?open=true",
    );
    expect(incidentsRes.status).toBe(200);
    const canaryInc = incidentsRes.data.incidents.find((i) => i.key_id === canaryId);
    expect(canaryInc).toBeTruthy();

    // Verify CSP response header has strict defaults (no unsafe-inline / unsafe-eval / frame-ancestors 'none').
    const headRes = await nodeHTTPRequest(kman.adminPort, "GET", "/ui/", {
      Host: `kman.localhost:${kman.adminPort}`,
    });
    const csp = String(headRes.headers["content-security-policy"] ?? "");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");

    // 1. Overview (attention cards + Recharts daily/hourly toggle + dark theme toggle)
    await expect(page.getByText(`can-${XSS_SVG}`, { exact: false }).first()).toBeVisible();
    await assertNoXSSAndStrictCSP(page);
    await page.getByRole("button", { name: /24 hours \(hourly\)/i }).click();
    await assertNoXSSAndStrictCSP(page);
    await page.getByRole("button", { name: /switch to dark theme/i }).click();
    await assertNoXSSAndStrictCSP(page);
    await page.getByRole("button", { name: /switch to light theme/i }).click();

    // 2. Incident Detail
    await page.goto(`${kman.dashboardURL}/ui/incidents/${canaryInc!.id}`);
    await expect(page.getByText(XSS_SVG, { exact: false }).first()).toBeVisible();
    await assertNoXSSAndStrictCSP(page);

    // 3. Keys List
    await page.goto(`${kman.dashboardURL}/ui/keys`);
    await expect(page.getByText(`key-${XSS_SCRIPT}`).first()).toBeVisible();
    await expect(page.getByText(XSS_IMG).first()).toBeVisible();
    await expect(page.getByText(XSS_URI).first()).toBeVisible();
    await assertNoXSSAndStrictCSP(page);

    // 4. Key Detail (Policy Editor preview, Recharts charts, Radix tabs, dialog)
    await page.goto(`${kman.dashboardURL}/ui/keys/${keyId}`);
    await expect(page.getByText(`Updated ${XSS_IMG}`).first()).toBeVisible();
    await page.getByTestId("policy-preview-button").click();
    await page.getByTestId("usage-granularity-hourly").click();
    await page.getByRole("tab", { name: /places/i }).click();
    await page.getByRole("tab", { name: /incidents/i }).click();
    await page.getByRole("tab", { name: /rotations/i }).click();
    await page.getByTestId("key-action-rotate").click();
    await expect(page.getByTestId("rotate-key-dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await assertNoXSSAndStrictCSP(page);

    // 5. Canaries
    await page.goto(`${kman.dashboardURL}/ui/canaries`);
    await expect(page.getByText(`can-${XSS_SVG}`).first()).toBeVisible();
    await expect(page.getByText(`CI config ${XSS_IMG}`).first()).toBeVisible();
    await assertNoXSSAndStrictCSP(page);

    // 6. Known Sources
    await page.goto(`${kman.dashboardURL}/ui/known-sources`);
    await expect(page.getByText(`Source ${XSS_IMG}`).first()).toBeVisible();
    await assertNoXSSAndStrictCSP(page);

    // 7. Live Feed
    await page.goto(`${kman.dashboardURL}/ui/feed`);
    await expect(page.getByTestId("feed-tbody")).toBeVisible();
    await assertNoXSSAndStrictCSP(page);

    // 8. Audit Log (expand diff drawer showing hostile strings)
    await page.goto(`${kman.dashboardURL}/ui/audit`);
    const expandBtns = page.locator('[data-testid^="audit-expand-"]');
    if ((await expandBtns.count()) > 0) {
      await expandBtns.first().click();
    }
    await assertNoXSSAndStrictCSP(page);

    // 9. Alerts & Upstreams & Pricing & Exposure & Settings tabs
    await page.goto(`${kman.dashboardURL}/ui/alerts`);
    await expect(page.getByText(XSS_SVG).first()).toBeVisible();
    await assertNoXSSAndStrictCSP(page);

    await page.goto(`${kman.dashboardURL}/ui/upstreams`);
    await expect(page.getByText(XSS_SCRIPT).first()).toBeVisible();
    await expect(page.getByText(XSS_IMG).first()).toBeVisible();
    await assertNoXSSAndStrictCSP(page);

    for (const route of [
      "/ui/pricing",
      "/ui/exposure",
      "/ui/settings/general",
      "/ui/settings/tokens",
      "/ui/settings/security",
      "/ui/settings/geoip",
      "/ui/settings/maintenance",
    ]) {
      await page.goto(`${kman.dashboardURL}${route}`);
      await expect(page.locator("main")).toBeVisible();
      await assertNoXSSAndStrictCSP(page);
    }

    expect(dialogs, "Unexpected JS alert/confirm/prompt dialogs").toEqual([]);
  } finally {
    await mock.close();
  }
});

test("show-once secrets wipe from DOM and memory on close and pagehide/pageshow across all 6 flows", async ({
  page,
  kman,
}) => {
  const mock = await startMockUpstream();
  try {
    await setupAndSkipWizard(page, kman.setupURL!);
    await kman.mintOwnerToken(TEST_PASSWORD);

    const upRes = await adminAPI<{ id: string }>(kman, "POST", "/admin/v1/upstreams", {
      name: "secret-upstream",
      profile: "openai",
      host: "127.0.0.1",
      port: mock.port,
      tls: false,
      path_allowlist: ["* /**"],
      sdk_base_path: "/v1",
      sdk_env: "OPENAI_API_KEY",
      credential: { name: "secret-cred", secret: "sk-initial-provider-secret" },
    });
    expect(upRes.status).toBe(201);

    const assertWiped = async (secretValue: string) => {
      await expect(page.getByTestId("show-once-secret-modal")).toBeHidden();
      const state = await page.evaluate((sec) => {
        const lsKeys = Object.keys(window.localStorage);
        const ssKeys = Object.keys(window.sessionStorage);
        const lsDump = lsKeys.map((k) => `${k}:${window.localStorage.getItem(k)}`).join("\n");
        const ssDump = ssKeys.map((k) => `${k}:${window.sessionStorage.getItem(k)}`).join("\n");
        return {
          inBody: (document.body.textContent ?? "").includes(sec),
          inURL: window.location.href.includes(sec),
          inLocalStorage: lsDump.includes(sec),
          inSessionStorage: ssDump.includes(sec),
        };
      }, secretValue);
      expect(state).toEqual({
        inBody: false,
        inURL: false,
        inLocalStorage: false,
        inSessionStorage: false,
      });
    };

    // 1. Virtual key create -> wipe on Done close
    await page.goto(`${kman.dashboardURL}/ui/keys`);
    await page.getByTestId("open-create-key").click();
    const createDialog = page.getByTestId("create-key-dialog");
    await createDialog.getByLabel(/key name/i).fill("secret-flow-key");
    await createDialog.getByTestId("create-key-submit").click();
    const modal = page.getByTestId("show-once-secret-modal");
    await expect(modal).toBeVisible();
    const keySecret = (await modal.getByTestId("show-once-secret-value").textContent())!.trim();
    expect(keySecret).toMatch(/^kmn_/);
    await modal.getByRole("button", { name: /^done$/i }).click();
    await assertWiped(keySecret);

    // 2. Virtual key rotate -> wipe on pagehide (bfcache / leaving page)
    await page.getByRole("link", { name: "secret-flow-key" }).click();
    await page.getByTestId("key-action-rotate").click();
    await page.getByTestId("confirm-rotate-key").click();
    await expect(modal).toBeVisible();
    const rotatedKeySecret = (
      await modal.getByTestId("show-once-secret-value").textContent()
    )!.trim();
    expect(rotatedKeySecret).toMatch(/^kmn_/);
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    });
    await assertWiped(rotatedKeySecret);

    // 3. Canary create -> wipe on persisted pageshow (bfcache restore)
    await page.goto(`${kman.dashboardURL}/ui/canaries`);
    await page.getByRole("button", { name: /new canary/i }).click();
    const canaryDialog = page.getByTestId("create-canary-dialog");
    await canaryDialog.getByLabel(/where will you plant it/i).fill("staging .env");
    await canaryDialog.getByRole("button", { name: /create canary/i }).click();
    await expect(modal).toBeVisible();
    const canarySecret = (await modal.getByTestId("show-once-secret-value").textContent())!.trim();
    expect(canarySecret).toMatch(/^kmn_/);
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await assertWiped(canarySecret);

    // 4. Webhook channel create -> wipe on Done + navigation back
    await page.goto(`${kman.dashboardURL}/ui/alerts`);
    await page.getByRole("button", { name: /add alert channel/i }).click();
    const channelDialog = page.getByTestId("add-channel-dialog");
    await channelDialog.getByLabel(/channel name/i).fill("sec-webhook");
    await channelDialog.getByLabel(/endpoint url/i).fill("https://alerts.example.com/kman");
    await channelDialog.getByRole("button", { name: /create channel/i }).click();
    await expect(modal).toBeVisible();
    const webhookSecret = (
      await modal.getByTestId("show-once-secret-value").textContent()
    )!.trim();
    expect(webhookSecret).toMatch(/^kmwhsec_/);
    await modal.getByRole("button", { name: /^done$/i }).click();
    await assertWiped(webhookSecret);
    await page.goto(`${kman.dashboardURL}/ui/`);
    await page.goBack();
    await assertWiped(webhookSecret);

    // 5. Admin token create (with step-up) -> wipe on pagehide, and Admin token rotate -> wipe on Done
    await page.goto(`${kman.dashboardURL}/ui/settings/tokens`);
    await page.getByLabel(/token name/i).fill("sec-admin-tok");
    await page.getByRole("button", { name: /create admin token/i }).click();
    const stepUpOverlay = page.getByTestId("step-up-overlay");
    await expect(stepUpOverlay).toBeVisible();
    await stepUpOverlay.getByLabel(/current password/i).fill(TEST_PASSWORD);
    await stepUpOverlay.getByRole("button", { name: /confirm and continue/i }).click();
    await expect(stepUpOverlay).toBeHidden();

    await expect(modal).toBeVisible();
    const adminSecret1 = (await modal.getByTestId("show-once-secret-value").textContent())!.trim();
    expect(adminSecret1).toMatch(/^kma_/);
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide"));
    });
    await assertWiped(adminSecret1);

    const tokRow = page.getByTestId("admin-token-row-sec-admin-tok");
    await tokRow.getByRole("button", { name: /rotate/i }).click();
    await tokRow.getByRole("button", { name: /confirm rotate/i }).click();
    await expect(modal).toBeVisible();
    const adminSecret2 = (await modal.getByTestId("show-once-secret-value").textContent())!.trim();
    expect(adminSecret2).toMatch(/^kma_/);
    await modal.getByRole("button", { name: /^done$/i }).click();
    await assertWiped(adminSecret2);

    // 6. Compromise credential (with dependent virtual key) -> wipe on pageshow
    await page.goto(`${kman.dashboardURL}/ui/upstreams`);
    const credRow = page.getByTestId("credential-row-secret-cred");
    await credRow.getByRole("button", { name: /compromise/i }).click();
    const compromiseDialog = page.getByTestId("compromise-credential-dialog");
    await compromiseDialog.getByLabel(/new credential secret/i).fill("sk-replacement-secret");
    await compromiseDialog.getByLabel(/type .*secret-cred.* to confirm/i).fill("secret-cred");
    await compromiseDialog.getByRole("button", { name: /replace & rotate/i }).click();
    await expect(modal).toBeVisible();
    const compKeySecret = (
      await modal.getByTestId("show-once-secret-value").textContent()
    )!.trim();
    expect(compKeySecret).toMatch(/^kmn_/);
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await assertWiped(compKeySecret);
  } finally {
    await mock.close();
  }
});

test("CSRF protection, host isolation, framing denial, admin cookie boundary, SW & Clear-Site-Data", async ({
  page,
  kman,
  browser,
}) => {
  await setupAndSkipWizard(page, kman.setupURL!);

  // Capture session cookie string & verify /ui/api/auth/me works on dashboard origin.
  const cookies = await page.context().cookies(kman.dashboardURL);
  const sessionCookie = cookies.find((c) => c.name.includes("kman"));
  expect(sessionCookie).toBeTruthy();
  const cookieHeader = `${sessionCookie!.name}=${sessionCookie!.value}`;

  // 1. Admin API rejects dashboard session cookies without Bearer admin token.
  const adminRejectRes = await fetch(`${kman.adminURL}/admin/v1/keys`, {
    headers: { Cookie: cookieHeader },
  });
  expect(adminRejectRes.status).toBe(401);

  // 2. Host allowlist & origin checks reject spoofed Host/Origin/Sec-Fetch-Site headers on all UI APIs.
  const dashHost = `kman.localhost:${kman.adminPort}`;
  const uiApiTargets = [
    { method: "POST", path: "/ui/api/auth/logout" },
    { method: "POST", path: "/ui/api/v1/keys" },
    { method: "GET", path: "/ui/api/system/status" },
  ];
  for (const target of uiApiTargets) {
    const evilOriginRes = await nodeHTTPRequest(kman.adminPort, target.method, target.path, {
      Host: dashHost,
      Cookie: cookieHeader,
      Origin: "https://evil.example",
      "Sec-Fetch-Site": "cross-site",
    });
    expect(evilOriginRes.status).toBe(403);

    const sameSiteOtherOriginRes = await nodeHTTPRequest(kman.adminPort, target.method, target.path, {
      Host: dashHost,
      Cookie: cookieHeader,
      Origin: "http://evil.localhost",
      "Sec-Fetch-Site": "same-site",
    });
    expect(sameSiteOtherOriginRes.status).toBe(403);

    const badHostRes = await nodeHTTPRequest(kman.adminPort, target.method, target.path, {
      Host: "evil.example",
      Cookie: cookieHeader,
    });
    expect(badHostRes.status).toBe(421);
  }

  // 3. Service-Worker: script intercepts worker updates with a self-unregistering worker.
  const swHeaderRes = await nodeHTTPRequest(kman.adminPort, "GET", "/ui/", {
    Host: dashHost,
    "Service-Worker": "script",
  });
  expect(swHeaderRes.status).toBe(200);
  expect(String(swHeaderRes.headers["service-worker-allowed"] ?? "")).toBe("/");
  expect(swHeaderRes.body).toContain("self.registration.unregister()");

  // 4. Logout sends Clear-Site-Data header.
  const logoutRes = await nodeHTTPRequest(kman.adminPort, "POST", "/ui/api/auth/logout", {
    Host: dashHost,
    Cookie: cookieHeader,
    Origin: kman.dashboardURL,
    "Sec-Fetch-Site": "same-origin",
  });
  expect(logoutRes.status).toBe(200);
  expect(String(logoutRes.headers["clear-site-data"] ?? "")).toContain("cache");

  // Log back in so primary page ends authenticated & guard-clean; open separate browser context
  // for real cross-origin attacker tests & iframe framing denial (which intentionally cause browser console errors).
  await loginOperator(page, kman);

  const attacker = await startStaticHTMLServer(`<!doctype html>
    <html><body>
      <iframe id="victim-frame" src="${kman.dashboardURL}/ui/"></iframe>
      <form id="csrf-form" method="POST" action="${kman.dashboardURL}/ui/api/auth/logout"></form>
    </body></html>`);

  const attackerCtx = await browser.newContext();
  try {
    const attPage = await attackerCtx.newPage();
    // Sign in inside attackerCtx so browser has session cookie for kman.localhost:<adminPort>.
    await attPage.goto(`${kman.dashboardURL}/ui/login`);
    await attPage.getByLabel(/operator password/i).fill(TEST_PASSWORD);
    await attPage.getByRole("button", { name: /^sign in$/i }).click();
    await expect(attPage.getByRole("heading", { name: "Overview" })).toBeVisible();

    // Navigate to attacker origin on same host (kman.localhost:<attPort>) -> tests exact port-aware SameSite bypass defense.
    const attackerOrigin = `http://kman.localhost:${attacker.port}`;
    await attPage.goto(attackerOrigin);

    const csrfStatuses = await attPage.evaluate(async (dashURL) => {
      const fetchLogout = await fetch(`${dashURL}/ui/api/auth/logout`, {
        method: "POST",
        credentials: "include",
      }).then(
        (r) => r.status,
        () => 0,
      );
      const fetchV1 = await fetch(`${dashURL}/ui/api/v1/keys`, {
        method: "POST",
        credentials: "include",
        body: "{}",
      }).then(
        (r) => r.status,
        () => 0,
      );
      const fetchSys = await fetch(`${dashURL}/ui/api/system/status`, {
        method: "GET",
        credentials: "include",
      }).then(
        (r) => r.status,
        () => 0,
      );
      const sseBlocked = await new Promise<boolean>((resolve) => {
        const es = new EventSource(`${dashURL}/ui/api/stream`, { withCredentials: true });
        es.onopen = () => {
          es.close();
          resolve(false);
        };
        es.onerror = () => {
          es.close();
          resolve(true);
        };
      });
      return { fetchLogout, fetchV1, fetchSys, sseBlocked };
    }, kman.dashboardURL);

    // Cross-port origin either gets 403 from server or network-blocked by browser CORS.
    expect([0, 403]).toContain(csrfStatuses.fetchLogout);
    expect([0, 403]).toContain(csrfStatuses.fetchV1);
    expect([0, 403]).toContain(csrfStatuses.fetchSys);
    expect(csrfStatuses.sseBlocked).toBe(true);

    // HTML <form method="POST"> CSRF attempt is rejected by server Origin/Sec-Fetch-Site guard.
    const [formResp] = await Promise.all([
      attPage.waitForResponse((res) => res.url().includes("/ui/api/auth/logout")),
      attPage.waitForURL("**/ui/api/auth/logout"),
      attPage.evaluate(() => {
        (document.getElementById("csrf-form") as HTMLFormElement).submit();
      }),
    ]);
    expect(formResp.status()).toBe(403);

    // Session is STILL alive on dashboard origin (form & fetch CSRF could not log out victim).
    await attPage.goto(`${kman.dashboardURL}/ui/`);
    await expect(attPage.getByRole("heading", { name: "Overview" })).toBeVisible();

    // 127.0.0.1 loopback alias shows origin-isolation notice and refuses dashboard APIs with 421.
    await attPage.goto(`${kman.adminURL}/ui/`);
    await expect(
      attPage.getByRole("heading", { name: /open kman at its dashboard origin/i }),
    ).toBeVisible();
    const aliasApiStatus = await attPage.evaluate(async () => {
      const r = await fetch("/ui/api/auth/status");
      return r.status;
    });
    expect(aliasApiStatus).toBe(421);

    // Iframe embedding denied via X-Frame-Options: DENY + CSP frame-ancestors 'none'.
    const frameRes = await nodeHTTPRequest(kman.adminPort, "GET", "/ui/", {
      Host: dashHost,
    });
    expect(frameRes.headers["x-frame-options"]).toBe("DENY");
  } finally {
    await attackerCtx.close();
    await attacker.close();
  }
});

test("all 13 high-risk operations enforce 403 step_up_required and step-up overlay unlocks actions", async ({
  page,
  kman,
}) => {
  await setupAndSkipWizard(page, kman.setupURL!);

  // Authenticate cleanly without step-up by restarting session? CompleteSetup only sets auth session,
  // or sign out & sign back in cleanly to guarantee elevated_until is empty.
  await page.getByRole("button", { name: /sign out/i }).click();
  await page.getByLabel(/operator password/i).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(page.getByTestId("step-up-badge")).toBeHidden();

  // Hit all 13 step-up-protected routes directly from browser context without step-up elevation.
  const results = await page.evaluate(async () => {
    const cases: Array<{ name: string; method: string; path: string; body?: string }> = [
      { name: "createAdminToken", method: "POST", path: "/ui/api/v1/admin-tokens", body: '{"name":"x"}' },
      { name: "rotateAdminToken", method: "POST", path: "/ui/api/v1/admin-tokens/default/rotate" },
      { name: "revokeAdminToken", method: "POST", path: "/ui/api/v1/admin-tokens/default/revoke" },
      { name: "updateUpstream", method: "PATCH", path: "/ui/api/v1/upstreams/up_none", body: "{}" },
      { name: "syncUpstream", method: "POST", path: "/ui/api/v1/upstreams/up_none/sync", body: "{}" },
      { name: "removeUpstream", method: "DELETE", path: "/ui/api/v1/upstreams/up_none" },
      { name: "updateCredential", method: "PATCH", path: "/ui/api/v1/credentials/cr_none", body: "{}" },
      { name: "removeCredential", method: "DELETE", path: "/ui/api/v1/credentials/cr_none" },
      { name: "createBackup", method: "POST", path: "/ui/api/v1/backup" },
      { name: "pruneData", method: "POST", path: "/ui/api/v1/prune", body: "{}" },
      {
        name: "changeOperatorPassword",
        method: "POST",
        path: "/ui/api/auth/password",
        body: '{"current_password":"a","new_password":"long-password-here"}',
      },
      { name: "restoreDatabase", method: "POST", path: "/ui/api/system/restore" },
      { name: "rekeyMasterKey", method: "POST", path: "/ui/api/system/rekey" },
    ];

    const out: Array<{ name: string; status: number; code: string | null }> = [];
    for (const c of cases) {
      const res = await fetch(c.path, {
        method: c.method,
        credentials: "same-origin",
        headers: c.body !== undefined ? { "Content-Type": "application/json" } : {},
        body: c.body,
      });
      let code: string | null = null;
      try {
        const json = (await res.json()) as { error?: { code?: string }; code?: string };
        code = json.error?.code ?? json.code ?? null;
      } catch {
        // ignore
      }
      out.push({ name: c.name, status: res.status, code });
    }
    return out;
  });

  for (const r of results) {
    expect(r.status, `${r.name} should return 403 before step-up`).toBe(403);
    expect(r.code, `${r.name} should return step_up_required`).toBe("step_up_required");
  }

  // Trigger backup in Maintenance UI -> verify inline step-up modal prompts and unlocks backup.
  await page.goto(`${kman.dashboardURL}/ui/settings/maintenance`);
  await page.getByTestId("maintenance-backup-btn").click();
  const stepUpOverlay = page.getByTestId("step-up-overlay");
  await expect(stepUpOverlay).toBeVisible();
  await stepUpOverlay.getByLabel(/current password/i).fill(TEST_PASSWORD);
  await stepUpOverlay.getByRole("button", { name: /confirm and continue/i }).click();
  await expect(stepUpOverlay).toBeHidden();
  await expect(page.getByTestId("step-up-badge")).toBeVisible();
  await expect(page.getByTestId("backup-success")).toBeVisible();
});
