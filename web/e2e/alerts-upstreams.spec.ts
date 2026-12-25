import crypto from "node:crypto";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, type KmanInstance } from "./fixtures.ts";

const TEST_PASSWORD = "correct-horse-battery-2026";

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

interface ReceivedWebhook {
  path: string;
  headers: http.IncomingHttpHeaders;
  rawBody: string;
  json: Record<string, unknown> | null;
}

async function startAlertReceiver(): Promise<{
  port: number;
  requests: ReceivedWebhook[];
  close: () => Promise<void>;
}> {
  const requests: ReceivedWebhook[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        json = null;
      }
      requests.push({
        path: req.url ?? "/",
        headers: req.headers,
        rawBody,
        json,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        // kman may still hold a connection open, and close waits for it.
        server.closeAllConnections();
      }),
  };
}

async function allocateClosedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as AddressInfo;
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function startMockProvider(): Promise<{
  port: number;
  authHeaders: string[];
  close: () => Promise<void>;
}> {
  const authHeaders: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if ((req.url ?? "").startsWith("/v1/chat/completions") && req.method === "POST") {
        authHeaders.push(String(req.headers.authorization ?? ""));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-upstream-e2e",
            object: "chat.completion",
            model: "gpt-4o-mini",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "ok" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    authHeaders,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        // kman may still hold a connection open, and close waits for it.
        server.closeAllConnections();
      }),
  };
}

function verifyWebhookSignature(secret: string, req: ReceivedWebhook): boolean {
  const ts = String(req.headers["x-kman-timestamp"] ?? "");
  const sig = String(req.headers["x-kman-signature"] ?? "");
  const delivery = String(req.headers["x-kman-delivery"] ?? "");
  if (!ts || !sig || !delivery) return false;
  const mac = crypto.createHmac("sha256", secret).update(`${ts}.${req.rawBody}`).digest("hex");
  return sig === `v1=${mac}`;
}

test("alert channels: add Slack & signed webhook with masked destination and show-once signing secret, test delivery, outbox status, pagehide wipe, and typed removal with goodbye alert", async ({
  page,
  kman,
}) => {
  const receiver = await startAlertReceiver();
  const closedPort = await allocateClosedPort();

  try {
    await setupAndSkipWizard(page, kman.setupURL!);

    await page.getByRole("link", { name: "Alert Channels" }).click();
    await expect(page.getByRole("heading", { name: "Alert Channels", exact: true })).toBeVisible();
    await expect(page.getByText(/no alert channels configured/i)).toBeVisible();

    // 1. Add a signed webhook channel with secret query token that must stay masked.
    await page.getByRole("button", { name: /add alert channel/i }).click();
    const addDialog = page.getByTestId("add-channel-dialog");
    await expect(addDialog).toBeVisible();

    await addDialog.getByLabel(/channel name/i).fill("ops-webhook");
    await addDialog
      .getByLabel(/endpoint url/i)
      .fill(`http://127.0.0.1:${receiver.port}/hooks/kman?token=secret-query-token`);
    await addDialog.getByRole("button", { name: /create channel/i }).click();
    await expect(addDialog).toBeHidden();

    // ShowOnceSecretModal reveals kmwhsec_... once and keeps it out of storage/URL.
    const secretModal = page.getByTestId("show-once-secret-modal");
    await expect(secretModal).toBeVisible();
    const signingSecret =
      (await secretModal.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
    expect(signingSecret).toMatch(/^kmwhsec_/);
    const nonThemeLocalKeys = await page.evaluate(() =>
      Object.keys(localStorage).filter((k) => k !== "kman_ui_theme"),
    );
    expect(nonThemeLocalKeys).toEqual([]);
    expect(await page.evaluate(() => Object.keys(sessionStorage).length)).toBe(0);
    expect(page.url()).not.toContain(signingSecret);

    await secretModal.getByRole("button", { name: /done/i }).click();
    await expect(secretModal).toBeHidden();
    await expect(page.getByText(signingSecret)).toHaveCount(0);

    // Card shows masked host only; path, query token, and signing secret never appear.
    const hookCard = page.getByTestId("channel-card-ops-webhook");
    await expect(hookCard).toBeVisible();
    await expect(hookCard).toContainText(`127.0.0.1:${receiver.port}`);
    await expect(hookCard).toContainText("Signed webhook");
    await expect(hookCard).toContainText("Min severity: medium");
    await expect(hookCard).toContainText("Lifecycle alerts on");
    await expect(page.getByText("secret-query-token")).toHaveCount(0);
    await expect(page.getByText("/hooks/kman")).toHaveCount(0);

    // 2. Send test alert and verify immediate delivery feedback + HMAC-signed HTTP payload.
    await hookCard.getByRole("button", { name: /send test alert/i }).click();
    await expect(page.getByTestId("channel-test-result-ops-webhook")).toContainText(
      /test alert delivered/i,
    );

    await expect
      .poll(() =>
        receiver.requests.some(
          (r) => r.path.startsWith("/hooks/kman") && r.rawBody.includes("kman test alert"),
        ),
      )
      .toBe(true);
    const testReq = receiver.requests.find(
      (r) => r.path.startsWith("/hooks/kman") && r.rawBody.includes("kman test alert"),
    )!;
    expect(verifyWebhookSignature(signingSecret, testReq)).toBe(true);

    // Outbox status updates as alert_channel.create audit alert is delivered.
    await expect
      .poll(async () => {
        await page.reload();
        const text = await page.getByTestId("channel-card-ops-webhook").textContent();
        return text ?? "";
      })
      .toMatch(/Delivered:\s*[1-9]/);

    // 3. Add a Slack channel without showing a webhook signing secret modal.
    await page.getByRole("button", { name: /add alert channel/i }).click();
    const slackDialog = page.getByTestId("add-channel-dialog");
    await slackDialog.getByRole("combobox", { name: /channel kind/i }).click();
    await page.getByRole("option", { name: /slack/i }).click();
    await slackDialog.getByLabel(/channel name/i).fill("sec-slack");
    await slackDialog
      .getByLabel(/endpoint url/i)
      .fill(`http://127.0.0.1:${receiver.port}/slack/T000/B000/SECRET`);
    await slackDialog.getByRole("combobox", { name: /minimum severity/i }).click();
    await page.getByRole("option", { name: /^high$/i }).click();
    await slackDialog.getByRole("checkbox", { name: /lifecycle alerts/i }).click();
    await slackDialog.getByRole("button", { name: /create channel/i }).click();
    await expect(slackDialog).toBeHidden();
    await expect(page.getByTestId("show-once-secret-modal")).toBeHidden();

    const slackCard = page.getByTestId("channel-card-sec-slack");
    await expect(slackCard).toBeVisible();
    await expect(slackCard).toContainText("Slack");
    await expect(slackCard).toContainText("Min severity: high");
    await expect(slackCard).toContainText("Security alerts only");
    await expect(page.getByText("T000/B000/SECRET")).toHaveCount(0);

    // 4. Add an unreachable webhook to verify pagehide secret wipe AND test-alert failure status.
    await page.getByRole("button", { name: /add alert channel/i }).click();
    const deadDialog = page.getByTestId("add-channel-dialog");
    await deadDialog.getByLabel(/channel name/i).fill("dead-hook");
    await deadDialog.getByLabel(/endpoint url/i).fill(`http://127.0.0.1:${closedPort}/fail`);
    await deadDialog.getByRole("button", { name: /create channel/i }).click();

    const deadModal = page.getByTestId("show-once-secret-modal");
    await expect(deadModal).toBeVisible();
    const deadSecret =
      (await deadModal.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
    expect(deadSecret).toMatch(/^kmwhsec_/);
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
    });
    await expect(deadModal).toBeHidden();
    await expect(page.getByText(deadSecret)).toHaveCount(0);

    const deadCard = page.getByTestId("channel-card-dead-hook");
    await deadCard.getByRole("button", { name: /send test alert/i }).click();
    await expect(page.getByTestId("channel-test-result-dead-hook")).toContainText(
      /test alert failed:/i,
    );

    // 5. Remove ops-webhook with typed-name confirmation and verify goodbye alert delivered.
    await page.getByTestId("channel-card-ops-webhook").getByRole("button", { name: /^remove$/i }).click();
    const removeDialog = page.getByTestId("remove-channel-dialog");
    await expect(removeDialog).toBeVisible();
    await expect(removeDialog).toContainText(/goodbye alert/i);

    const removeBtn = removeDialog.getByRole("button", { name: /remove channel/i });
    await expect(removeBtn).toBeDisabled();
    await removeDialog.getByLabel(/type.*ops-webhook.*to confirm/i).fill("wrong-channel");
    await expect(removeBtn).toBeDisabled();

    await removeDialog.getByLabel(/type.*ops-webhook.*to confirm/i).fill("ops-webhook");
    await expect(removeBtn).toBeEnabled();
    await removeBtn.click();
    await expect(removeDialog).toBeHidden();
    await expect(page.getByTestId("channel-card-ops-webhook")).toHaveCount(0);

    await expect
      .poll(() =>
        receiver.requests.some(
          (r) =>
            r.path.startsWith("/hooks/kman") &&
            r.rawBody.includes("This alert channel is being removed"),
        ),
      )
      .toBe(true);
    const farewellReq = receiver.requests.find(
      (r) =>
        r.path.startsWith("/hooks/kman") &&
        r.rawBody.includes("This alert channel is being removed"),
    )!;
    expect(verifyWebhookSignature(signingSecret, farewellReq)).toBe(true);
  } finally {
    await receiver.close();
  }
});

test("upstreams and credentials: preset/custom create, step-up edit with redirect risk, visual preset sync diff & apply, credential add/edit/compromise multi-key rotation, and dependency-checked deletion", async ({
  page,
  kman,
}) => {
  const mock = await startMockProvider();

  try {
    await setupAndSkipWizard(page, kman.setupURL!);
    await kman.mintOwnerToken(TEST_PASSWORD);

    await page.getByRole("link", { name: "Upstreams" }).click();
    await expect(
      page.getByRole("heading", { name: "Upstreams & Credentials", exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/no upstreams configured yet/i)).toBeVisible();

    // 1. Create upstream from preset (openai) with optional initial credential.
    await page.getByRole("button", { name: /add upstream/i }).click();
    const createDialog = page.getByTestId("create-upstream-dialog");
    await expect(createDialog).toBeVisible();
    await createDialog.getByLabel(/upstream name/i).fill("openai-main");
    await createDialog.getByRole("checkbox", { name: /add initial credential/i }).click();
    await createDialog.getByLabel(/credential name/i).fill("cred-init");
    await createDialog.getByLabel(/credential secret/i).fill("sk-init-secret-0123456789-1111");
    await createDialog.getByRole("button", { name: /create upstream/i }).click();
    await expect(createDialog).toBeHidden();

    const openaiCard = page.getByTestId("upstream-card-openai-main");
    await expect(openaiCard).toBeVisible();
    await expect(openaiCard).toContainText("Preset: openai v1");
    await expect(openaiCard).toContainText("https://api.openai.com/v1");
    await expect(openaiCard.getByTestId("credential-row-cred-init")).toContainText("••••1111");
    await expect(page.getByText("sk-init-secret-0123456789-1111")).toHaveCount(0);

    // 2. Create custom upstream without initial credential.
    await page.getByRole("button", { name: /add upstream/i }).click();
    const customDialog = page.getByTestId("create-upstream-dialog");
    await customDialog.getByRole("button", { name: /^custom$/i }).click();
    await customDialog.getByLabel(/upstream name/i).fill("local-custom");
    await customDialog.getByRole("combobox", { name: /^profile$/i }).click();
    await page.getByRole("option", { name: /^openai$/i }).click();
    await customDialog.getByLabel(/^host$/i).fill("127.0.0.1");
    await customDialog.getByRole("checkbox", { name: /use tls/i }).click();
    await expect(customDialog.getByText(/plain http does not encrypt traffic/i)).toBeVisible();
    await customDialog.getByLabel(/^port$/i).fill(String(mock.port));
    await customDialog.getByLabel(/path allowlist/i).fill("POST /v1/chat/completions");
    await customDialog.getByLabel(/price multiplier/i).fill("1.25");
    await customDialog.getByRole("button", { name: /create upstream/i }).click();
    await expect(customDialog).toBeHidden();

    const customCard = page.getByTestId("upstream-card-local-custom");
    await expect(customCard).toBeVisible();
    await expect(customCard).toContainText("Custom upstream");
    await expect(customCard).toContainText("Plain HTTP");
    await expect(customCard).toContainText("×1.25 (1,250,000 ppm)");

    // 3. Add a second credential to openai-main.
    await openaiCard.getByRole("button", { name: /add credential/i }).click();
    const addCredDialog = page.getByTestId("add-credential-dialog");
    await addCredDialog.getByLabel(/credential name/i).fill("cred-live");
    await addCredDialog.getByLabel(/credential secret/i).fill("sk-live-secret-0123456789-2222");
    await addCredDialog.getByRole("button", { name: /save credential/i }).click();
    await expect(addCredDialog).toBeHidden();

    const liveCredRow = openaiCard.getByTestId("credential-row-cred-live");
    await expect(liveCredRow).toContainText("••••2222");

    // 4. Step-up rename and replace secret on cred-live -> cred-prod.
    await liveCredRow.getByRole("button", { name: /rename \/ replace secret/i }).click();
    const editCredDialog = page.getByTestId("edit-credential-dialog");
    await editCredDialog.getByLabel(/credential name/i).fill("cred-prod");
    await editCredDialog
      .getByLabel(/replacement secret/i)
      .fill("sk-prod-replaced-0123456789-3333");
    await editCredDialog.getByRole("button", { name: /save changes/i }).click();

    const stepUpOverlay = page.getByTestId("step-up-overlay");
    await expect(stepUpOverlay).toBeVisible();
    await stepUpOverlay.getByLabel(/current password/i).fill(TEST_PASSWORD);
    await stepUpOverlay.getByRole("button", { name: /confirm and continue/i }).click();
    await expect(stepUpOverlay).toBeHidden();
    await expect(editCredDialog).toBeHidden();

    const prodCredRow = openaiCard.getByTestId("credential-row-cred-prod");
    await expect(prodCredRow).toBeVisible();
    await expect(prodCredRow).toContainText("••••3333");
    await expect(prodCredRow).not.toContainText(/never rotated/i);

    // 5. Edit upstream endpoint with explicit URL-redirect risk warning -> point openai-main to mock provider.
    await openaiCard.getByRole("button", { name: /^edit$/i }).click();
    const editUpstreamDialog = page.getByTestId("edit-upstream-dialog");
    await expect(editUpstreamDialog.getByTestId("url-redirect-warning")).toBeHidden();

    await editUpstreamDialog.getByLabel(/^host$/i).fill("127.0.0.1");
    await editUpstreamDialog.getByRole("checkbox", { name: /use tls/i }).click();
    await editUpstreamDialog.getByLabel(/^port$/i).fill(String(mock.port));

    const redirectWarning = editUpstreamDialog.getByTestId("url-redirect-warning");
    await expect(redirectWarning).toBeVisible();
    await expect(redirectWarning).toContainText(/url redirect risk/i);
    await expect(redirectWarning).toContainText(`http://127.0.0.1:${mock.port}/v1`);
    await expect(redirectWarning).toContainText(/plain http/i);

    await editUpstreamDialog.getByRole("button", { name: /save changes/i }).click();
    await expect(editUpstreamDialog).toBeHidden();
    await expect(openaiCard).toContainText(`http://127.0.0.1:${mock.port}/v1`);

    // 6. Mint two virtual keys on openai-main / cred-prod and verify proxy forwarding with cred-prod's replaced secret.
    const keyAlpha = await adminAPI<{ key: { id: string }; secret: string }>(
      kman,
      "POST",
      "/admin/v1/keys",
      {
        name: "app-alpha",
        upstream: "openai-main",
        credential: "cred-prod",
        policy: { learning_period: "0s" },
      },
    );
    expect(keyAlpha.status).toBe(201);
    const keyBeta = await adminAPI<{ key: { id: string }; secret: string }>(
      kman,
      "POST",
      "/admin/v1/keys",
      {
        name: "app-beta",
        upstream: "openai-main",
        credential: "cred-prod",
        policy: { learning_period: "0s" },
      },
    );
    expect(keyBeta.status).toBe(201);

    const preCompProxy = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${keyAlpha.data.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(preCompProxy.status).toBe(200);
    expect(mock.authHeaders[0]).toBe("Bearer sk-prod-replaced-0123456789-3333");

    // 7. Visual Preset Sync diff plan & step-up apply:
    //    Stop kman, mark openai-main at preset_version=0 and clear session elevation in SQLite, restart kman.
    await kman.stop();
    const db = new DatabaseSync(path.join(kman.dataDir, "kman.db"));
    try {
      db.prepare("UPDATE upstreams SET preset_version = 0 WHERE name = 'openai-main'").run();
      db.prepare("UPDATE dashboard_sessions SET elevated_until = NULL").run();
    } finally {
      db.close();
    }
    await kman.restart();

    await page.reload();
    const reloadedCard = page.getByTestId("upstream-card-openai-main");
    await expect(reloadedCard).toContainText("Preset: openai v0");
    await expect(reloadedCard).toContainText("Update available");
    await expect(reloadedCard.getByTestId("credential-row-cred-prod")).toContainText(
      "2 dependent keys",
    );

    await reloadedCard.getByRole("button", { name: /review & sync preset/i }).click();
    const syncDialog = page.getByTestId("preset-sync-dialog");
    await expect(syncDialog).toBeVisible();
    await expect(syncDialog).toContainText(/v0.*→.*v1/);
    const diffList = syncDialog.getByTestId("preset-sync-diff-list");
    await expect(diffList).toContainText("- 127.0.0.1");
    await expect(diffList).toContainText("+ api.openai.com");
    await expect(diffList).toContainText("+ 443");
    await expect(diffList).toContainText("+ true");

    await syncDialog.getByRole("button", { name: /apply preset sync/i }).click();
    const syncStepUp = page.getByTestId("step-up-overlay");
    await expect(syncStepUp).toBeVisible();
    await syncStepUp.getByLabel(/current password/i).fill(TEST_PASSWORD);
    await syncStepUp.getByRole("button", { name: /confirm and continue/i }).click();
    await expect(syncStepUp).toBeHidden();
    await expect(syncDialog).toBeHidden();

    await expect(reloadedCard).toContainText("Preset: openai v1");
    await expect(reloadedCard).toContainText("https://api.openai.com/v1");
    await expect(reloadedCard).not.toContainText("Update available");

    // Re-point openai-main back to mock provider so proxy verifies rotated keys after compromise.
    await reloadedCard.getByRole("button", { name: /^edit$/i }).click();
    const repointDialog = page.getByTestId("edit-upstream-dialog");
    await repointDialog.getByLabel(/^host$/i).fill("127.0.0.1");
    await repointDialog.getByRole("checkbox", { name: /use tls/i }).click();
    await repointDialog.getByLabel(/^port$/i).fill(String(mock.port));
    await repointDialog.getByRole("button", { name: /save changes/i }).click();
    await expect(repointDialog).toBeHidden();

    // 8. Dependency check refuses removing cred-prod or openai-main while virtual keys depend on them.
    await reloadedCard
      .getByTestId("credential-row-cred-prod")
      .getByRole("button", { name: /^remove$/i })
      .click();
    const removeCredBlocked = page.getByTestId("remove-credential-dialog");
    await expect(removeCredBlocked).toContainText("2 dependent virtual keys");
    await expect(removeCredBlocked).toContainText("app-alpha");
    await removeCredBlocked.getByRole("button", { name: /remove credential/i }).click();
    await expect(removeCredBlocked).toContainText(/2 virtual keys depend on it/i);
    await removeCredBlocked.getByRole("button", { name: /cancel/i }).click();
    await expect(removeCredBlocked).toBeHidden();

    await reloadedCard.getByRole("button", { name: /^remove$/i }).first().click();
    const removeUpstreamBlocked = page.getByTestId("remove-upstream-dialog");
    await expect(removeUpstreamBlocked).toContainText("2 dependent virtual keys");
    await removeUpstreamBlocked.getByRole("button", { name: /remove upstream/i }).click();
    await expect(removeUpstreamBlocked).toContainText(/2 virtual keys depend on it/i);
    await removeUpstreamBlocked.getByRole("button", { name: /cancel/i }).click();
    await expect(removeUpstreamBlocked).toBeHidden();

    // 9. Run credential compromise on cred-prod -> ShowOnceSecretModal shows BOTH rotated virtual key secrets.
    await reloadedCard
      .getByTestId("credential-row-cred-prod")
      .getByRole("button", { name: /compromise/i })
      .click();
    const compDialog = page.getByTestId("compromise-credential-dialog");
    await expect(compDialog).toBeVisible();
    await expect(compDialog).toContainText(/rotates 2 virtual keys with no grace period/i);
    await expect(compDialog).toContainText("app-alpha");
    await expect(compDialog).toContainText("app-beta");

    const compSubmit = compDialog.getByRole("button", { name: /replace & rotate 2 keys/i });
    await expect(compSubmit).toBeDisabled();
    await compDialog.getByLabel(/new credential secret/i).fill("sk-compromised-new-0123456789-7777");
    await compDialog.getByLabel(/type.*cred-prod.*to confirm/i).fill("wrong-name");
    await expect(compSubmit).toBeDisabled();
    await compDialog.getByLabel(/type.*cred-prod.*to confirm/i).fill("cred-prod");
    await expect(compSubmit).toBeEnabled();
    await compSubmit.click();
    await expect(compDialog).toBeHidden();

    const compModal = page.getByTestId("show-once-secret-modal");
    await expect(compModal).toBeVisible();
    await expect(compModal).toContainText("app-alpha");
    await expect(compModal).toContainText("app-beta");
    const rotatedSecrets = await compModal.getByTestId("show-once-secret-value").allTextContents();
    expect(rotatedSecrets).toHaveLength(2);
    for (const s of rotatedSecrets) {
      expect(s.trim()).toMatch(/^kmn_/);
    }
    const alphaEntry = compModal
      .locator("div", { has: page.getByText("app-alpha", { exact: true }) })
      .filter({ has: page.getByTestId("show-once-secret-value") })
      .last();
    const newAlphaSecret =
      (await alphaEntry.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
    expect(newAlphaSecret).toMatch(/^kmn_/);

    const nonThemeKeys = await page.evaluate(() =>
      Object.keys(localStorage).filter((k) => k !== "kman_ui_theme"),
    );
    expect(nonThemeKeys).toEqual([]);
    expect(await page.evaluate(() => Object.keys(sessionStorage).length)).toBe(0);
    expect(page.url()).not.toContain(newAlphaSecret);
    await compModal.getByRole("button", { name: /done/i }).click();
    await expect(compModal).toBeHidden();
    for (const s of rotatedSecrets) {
      await expect(page.getByText(s.trim())).toHaveCount(0);
    }
    await expect(page.getByText("sk-compromised-new-0123456789-7777")).toHaveCount(0);
    await expect(reloadedCard.getByTestId("credential-row-cred-prod")).toContainText("••••7777");

    // Verify old virtual key secret stopped working immediately and new rotated secret uses new upstream secret!
    const oldProxyRes = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${keyAlpha.data.secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(oldProxyRes.status).toBe(401);

    const newProxyRes = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${newAlphaSecret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
    });
    expect(newProxyRes.status).toBe(200);
    expect(mock.authHeaders.at(-1)).toBe("Bearer sk-compromised-new-0123456789-7777");

    // 10. Revoke dependent virtual keys and step-up remove credential and upstreams cleanly.
    expect((await adminAPI(kman, "POST", `/admin/v1/keys/${keyAlpha.data.key.id}/revoke`)).status).toBe(200);
    expect((await adminAPI(kman, "POST", `/admin/v1/keys/${keyBeta.data.key.id}/revoke`)).status).toBe(200);
    await page.reload();

    const finalOpenaiCard = page.getByTestId("upstream-card-openai-main");
    await finalOpenaiCard
      .getByTestId("credential-row-cred-prod")
      .getByRole("button", { name: /^remove$/i })
      .click();
    const removeCredOk = page.getByTestId("remove-credential-dialog");
    await expect(removeCredOk).toContainText(/no non-revoked virtual keys depend/i);
    await removeCredOk.getByRole("button", { name: /remove credential/i }).click();
    await expect(removeCredOk).toBeHidden();
    await expect(finalOpenaiCard.getByTestId("credential-row-cred-prod")).toHaveCount(0);

    await finalOpenaiCard.getByRole("button", { name: /^remove$/i }).first().click();
    const removeOpenaiOk = page.getByTestId("remove-upstream-dialog");
    await removeOpenaiOk.getByRole("button", { name: /remove upstream/i }).click();
    await expect(removeOpenaiOk).toBeHidden();
    await expect(page.getByTestId("upstream-card-openai-main")).toHaveCount(0);

    await page.getByTestId("upstream-card-local-custom").getByRole("button", { name: /^remove$/i }).first().click();
    const removeCustomOk = page.getByTestId("remove-upstream-dialog");
    await removeCustomOk.getByRole("button", { name: /remove upstream/i }).click();
    await expect(removeCustomOk).toBeHidden();

    await expect(page.getByText(/no upstreams configured yet/i)).toBeVisible();
  } finally {
    await mock.close();
  }
});
