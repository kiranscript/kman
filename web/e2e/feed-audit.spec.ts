import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { expect, test, type KmanInstance } from "./fixtures.ts";

const TEST_PASSWORD = "correct-horse-battery-2026";

async function completePasswordSetup(page: Page, kman: KmanInstance): Promise<void> {
  expect(kman.setupURL).toBeTruthy();
  await page.goto(kman.setupURL!);
  await page.getByLabel(/^operator password$/i).fill(TEST_PASSWORD);
  await page.getByLabel(/^confirm password$/i).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: /save password & continue/i }).click();
  await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
  await page.getByRole("button", { name: /skip setup wizard/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await kman.mintOwnerToken(TEST_PASSWORD);
}

async function adminRequest<T>(
  kman: KmanInstance,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${kman.adminURL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${kman.ownerToken}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Admin API ${method} ${path} failed (${res.status}): ${text}`);
  }
  return text ? (JSON.parse(text) as T) : (undefined as T);
}

async function startMockOpenAIUpstream(): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-e2e-1",
          object: "chat.completion",
          model: "gpt-4o",
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ok" },
              finish_reason: "stop",
            },
          ],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function sendProxyRequest(
  kman: KmanInstance,
  opts: { secret: string; model: string; userAgent?: string },
): Promise<number> {
  const res = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${opts.secret}`,
      "Content-Type": "application/json",
      "User-Agent": opts.userAgent ?? "e2e-client/1.0",
    },
    body: JSON.stringify({
      model: opts.model,
      messages: [{ role: "user", content: "ping" }],
    }),
  });
  await res.text();
  return res.status;
}

test("live event feed streams SSE requests, pauses/resumes, auto-pauses on hover, filters, badges, and respects expose_client_addresses", async ({
  page,
  kman,
}) => {
  const upstream = await startMockOpenAIUpstream();
  try {
    await completePasswordSetup(page, kman);

    await adminRequest(kman, "POST", "/admin/v1/upstreams", {
      name: "mock-openai",
      host: "127.0.0.1",
      port: upstream.port,
      tls: false,
      profile: "openai",
      path_allowlist: ["POST /v1/chat/completions"],
      credential: { name: "main", secret: "sk-mock-upstream-secret" },
    });

    const alpha = await adminRequest<{
      key: { id: string };
      secret: string;
    }>(kman, "POST", "/admin/v1/keys", {
      name: "alpha-app",
      upstream: "mock-openai",
      policy: { allowed_models: ["gpt-4o"] },
    });

    const beta = await adminRequest<{
      key: { id: string };
      secret: string;
    }>(kman, "POST", "/admin/v1/keys", {
      name: "beta-app",
      upstream: "mock-openai",
    });

    const canary = await adminRequest<{
      canary: { id: string };
      secret: string;
    }>(kman, "POST", "/admin/v1/canaries", {
      name: "trap-canary",
      planted: "ci-secrets.env",
    });

    // Navigate to Live Feed and wait for SSE feed stream to connect.
    await page.getByRole("link", { name: "Live Feed" }).click();
    await expect(page.getByRole("heading", { name: "Live Event Feed" })).toBeVisible();
    await expect(page.getByTestId("feed-stream-status")).toHaveText(/Feed live/);

    // Client addresses are off by default -> no Client address column.
    await expect(page.getByRole("columnheader", { name: /client address/i })).toHaveCount(0);

    // 1. Live forwarded request appears via SSE.
    const status1 = await sendProxyRequest(kman, {
      secret: alpha.secret,
      model: "gpt-4o",
      userAgent: "live-client/1.0",
    });
    expect(status1).toBe(200);
    await expect(page.getByTestId("feed-row").first()).toContainText("alpha-app");
    await expect(page.getByTestId("feed-row").first()).toContainText("200 Forwarded");

    // 2. Manual Pause -> refused request is buffered (never drawn until Resume).
    await page.getByTestId("feed-pause-toggle").click();
    await expect(page.getByTestId("feed-pause-toggle")).toHaveText(/Resume/);

    const statusRefused = await sendProxyRequest(kman, {
      secret: alpha.secret,
      model: "claude-3-5-sonnet",
      userAgent: "paused-refusal/1.0",
    });
    expect(statusRefused).toBe(403);
    await expect(page.getByTestId("feed-paused-held")).toHaveText(/1 new while paused/);
    await expect(page.getByText("model_not_allowed")).toHaveCount(0);

    await page.getByTestId("feed-pause-toggle").click();
    await expect(page.getByTestId("feed-row").first()).toContainText("model_not_allowed");

    // 3. Hover auto-pause -> incoming request waits in pill until pointer leaves rows.
    await page.getByTestId("feed-row").first().hover();
    const statusHover = await sendProxyRequest(kman, {
      secret: beta.secret,
      model: "gpt-4o",
      userAgent: "hover-hold-agent/2.0",
    });
    expect(statusHover).toBe(200);
    await expect(page.getByTestId("feed-buffered-pill")).toHaveText(/1 new/);
    await expect(page.getByText("hover-hold-agent")).toHaveCount(0);

    // Move pointer away from table -> buffered row flushes automatically.
    await page.mouse.move(1, 1);
    await expect(page.getByTestId("feed-row").first()).toContainText("beta-app");

    // 4. Canary hit -> shows Canary hit badge and links to /ui/incidents/:id.
    const statusCanary = await sendProxyRequest(kman, {
      secret: canary.secret,
      model: "gpt-4o",
      userAgent: "canary-leak/1.0",
    });
    expect(statusCanary).toBe(401);
    const canaryRow = page.getByTestId("feed-row").first();
    await expect(canaryRow).toContainText("Canary hit");
    await expect(canaryRow.getByRole("link", { name: /Incident #/ })).toHaveAttribute(
      "href",
      /\/ui\/incidents\/\d+/,
    );

    // 5. Open non-canary incident via retired secret rotation and verify /ui/incidents/:id badge.
    await adminRequest(kman, "POST", `/admin/v1/keys/${beta.key.id}/rotate`, {
      grace_seconds: 0,
    });
    const statusRetired = await sendProxyRequest(kman, {
      secret: beta.secret,
      model: "gpt-4o",
      userAgent: "retired-secret-caller/1.0",
    });
    expect(statusRetired).toBe(401);
    const retiredRow = page.getByTestId("feed-row").first();
    await expect(retiredRow).toContainText("beta-app");
    await expect(retiredRow).toContainText("invalid_key");
    await expect(retiredRow.getByRole("link", { name: /Incident #/ })).toHaveAttribute(
      "href",
      /\/ui\/incidents\/\d+/,
    );

    // 6. Key and outcome filters.
    await page.getByLabel(/^key$/i).click();
    await page.getByRole("option", { name: /alpha-app/ }).click();
    await expect(page.getByTestId("feed-row")).toHaveCount(2);

    await page.getByLabel(/outcome/i).click();
    await page.getByRole("option", { name: /^Refused$/ }).click();
    await expect(page.getByTestId("feed-row")).toHaveCount(1);
    await expect(page.getByTestId("feed-row").first()).toContainText("model_not_allowed");

    await page.getByRole("button", { name: /clear filters/i }).click();

    // 7. Enable expose_client_addresses -> Client address column renders real IP.
    await adminRequest(kman, "PATCH", "/admin/v1/settings", {
      expose_client_addresses: true,
    });
    await expect(page.getByRole("columnheader", { name: /client address/i })).toBeVisible();
    const statusExposed = await sendProxyRequest(kman, {
      secret: alpha.secret,
      model: "gpt-4o",
      userAgent: "exposed-ip/1.0",
    });
    expect(statusExposed).toBe(200);
    await expect(page.getByTestId("feed-row").first()).toContainText("127.0.0.1");
  } finally {
    await upstream.close();
  }
});

test("audit log supports pagination, actor/action/search filtering, live SSE updates, XSS-safe diffs, and JSON/CSV export", async ({
  page,
  kman,
}) => {
  await completePasswordSetup(page, kman);

  await adminRequest(kman, "POST", "/admin/v1/upstreams", {
    name: "openai",
    preset: "openai",
    credential: { name: "main", secret: "sk-test-credential-123" },
  });

  // Seed 26 audited key mutations so pagination (> default 25) is exercised.
  let targetKeyId = "";
  for (let i = 0; i < 26; i++) {
    const created = await adminRequest<{ key: { id: string } }>(
      kman,
      "POST",
      "/admin/v1/keys",
      {
        name: `audit-key-${String(i).padStart(2, "0")}`,
        upstream: "openai",
      },
    );
    if (i === 25) {
      targetKeyId = created.key.id;
    }
  }

  // Update the latest key with a hostile XSS payload to verify safe diff rendering.
  const xssPayload = '<script>window.__xssRan=true</script>';
  await adminRequest(kman, "PATCH", `/admin/v1/keys/${targetKeyId}`, {
    note: xssPayload,
  });

  // Navigate to Audit Log.
  await page.getByRole("link", { name: "Audit Log" }).click();
  await expect(page.getByRole("heading", { name: "Audit Log" })).toBeVisible();
  await expect(page.getByTestId("audit-live-badge")).toBeVisible();

  // Page 1 shows 25 newest entries, with key.update at the top.
  await expect(page.getByTestId("audit-row")).toHaveCount(25);
  await expect(page.getByTestId("audit-row").first()).toContainText("key.update");

  // Expand diff on the newest entry and verify literal XSS text is safely escaped.
  const expandBtn = page
    .getByTestId("audit-row")
    .first()
    .getByRole("button", { name: /inspect diff/i });
  await expandBtn.click();
  await expect(page.getByText(xssPayload).first()).toBeVisible();
  expect(await page.evaluate(() => Boolean((window as { __xssRan?: boolean }).__xssRan))).toBe(
    false,
  );

  // Cursor pagination: click "Older entries" -> loads older entries, then "Back to newest".
  await page.getByRole("button", { name: /older entries/i }).click();
  await expect(page.getByTestId("audit-cursor-status")).toBeVisible();
  await expect(page.getByTestId("audit-row").first()).not.toContainText("key.update");

  await page.getByRole("button", { name: /back to newest/i }).click();
  await expect(page.getByTestId("audit-live-badge")).toBeVisible();
  await expect(page.getByTestId("audit-row").first()).toContainText("key.update");

  // Live SSE update: create two admin tokens via Admin API while viewing /ui/audit.
  await adminRequest(kman, "POST", "/admin/v1/admin-tokens", {
    name: "e2e-second-token",
  });
  await adminRequest(kman, "POST", "/admin/v1/admin-tokens", {
    name: "e2e-live-token",
  });
  await expect(page.getByTestId("audit-row").first()).toContainText("admin_token.create");
  await expect(page.getByTestId("audit-row").first()).toContainText("e2e-live-token");

  // Filter by actor and action -> both admin_token.create entries appear.
  await page.getByLabel(/^actor$/i).click();
  await page.getByRole("option", { name: "owner" }).click();
  await page.getByLabel(/^action$/i).click();
  await page.getByRole("option", { name: /admin_token\.create/i }).click();
  await expect(page.getByTestId("audit-row")).toHaveCount(2);

  // Search narrows filtered entries to e2e-live-token only.
  await page.getByLabel(/^search$/i).fill("e2e-live-token");
  await expect(page.getByTestId("audit-row")).toHaveCount(1);
  await expect(page.getByTestId("audit-row").first()).toContainText("e2e-live-token");

  // Export filtered entries as JSON and verify downloaded file content.
  const [jsonDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("audit-export-json").click(),
  ]);
  expect(jsonDownload.suggestedFilename()).toMatch(/^kman-audit-.*\.json$/);
  const jsonPath = await jsonDownload.path();
  expect(jsonPath).toBeTruthy();
  const exportedJson = JSON.parse(fs.readFileSync(jsonPath!, "utf8")) as Array<{
    actor: string;
    action: string;
    target_id: string;
  }>;
  expect(exportedJson).toHaveLength(1);
  expect(exportedJson[0]).toMatchObject({
    actor: "owner",
    action: "admin_token.create",
    target_id: "e2e-live-token",
  });

  // Export filtered entries as CSV and verify downloaded file content.
  const [csvDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByTestId("audit-export-csv").click(),
  ]);
  expect(csvDownload.suggestedFilename()).toMatch(/^kman-audit-.*\.csv$/);
  const csvPath = await csvDownload.path();
  expect(csvPath).toBeTruthy();
  const exportedCsv = fs.readFileSync(csvPath!, "utf8");
  const csvLines = exportedCsv.split("\r\n");
  expect(csvLines[0]).toBe(
    "id,time,actor,action,target_kind,target_id,incident_id,client_ip,before_json,after_json",
  );
  expect(csvLines).toHaveLength(2);
  expect(csvLines[1]).toContain("owner,admin_token.create,admin_token,e2e-live-token");
});
