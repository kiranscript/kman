import http from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type KmanInstance } from "./fixtures.ts";

const TEST_PASSWORD = "correct-horse-battery-2026";

async function adminAPI<T = unknown>(
  kman: KmanInstance,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${kman.adminURL}${path}`, {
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

async function startMockUpstream(): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "/";
      if (url.startsWith("/v1/models") && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: [
              { id: "gpt-4o-mini", object: "model" },
              { id: "custom-unpriced-model", object: "model" },
            ],
          }),
        );
        return;
      }

      if (url.startsWith("/v1/chat/completions") && req.method === "POST") {
        let model = "gpt-4o-mini";
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model?: string;
          };
          if (parsed.model) model = parsed.model;
        } catch {
          // Keep fallback model.
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-pw-1",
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
              prompt_tokens: 100_000,
              completion_tokens: 50_000,
              total_tokens: 150_000,
            },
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
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

test("virtual keys list, create with $5 default cap & snippets, gauges, charts, callers/places, lifecycle, live policy preview, observed CIDR suggestion, and 409 conflict", async ({
  page,
  kman,
}) => {
  const mock = await startMockUpstream();

  try {
    // 1. Complete first-run password setup and skip setup wizard into dashboard.
    await page.goto(kman.setupURL!);
    await page.getByLabel(/^operator password$/i).fill(TEST_PASSWORD);
    await page.getByLabel(/^confirm password$/i).fill(TEST_PASSWORD);
    await page.getByRole("button", { name: /save password & continue/i }).click();
    await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
    await page.getByRole("button", { name: /skip setup wizard/i }).click();
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await kman.mintOwnerToken(TEST_PASSWORD);

    // 2. Provision meterable ("mock-openai") and unmetered ("mock-generic") upstreams + price override for gpt-4o-mini.
    const openaiRes = await adminAPI(kman, "POST", "/admin/v1/upstreams", {
      name: "mock-openai",
      profile: "openai",
      host: "127.0.0.1",
      port: mock.port,
      tls: false,
      path_allowlist: ["* /**"],
      sdk_base_path: "/v1",
      sdk_env: "OPENAI_API_KEY",
      credential: { name: "openai-main", secret: "sk-mock-openai" },
    });
    expect(openaiRes.status).toBe(201);

    const genericRes = await adminAPI(kman, "POST", "/admin/v1/upstreams", {
      name: "mock-generic",
      profile: "generic",
      host: "127.0.0.1",
      port: mock.port,
      tls: false,
      path_allowlist: ["* /**"],
      sdk_env: "GENERIC_KEY",
      credential: { name: "generic-main", secret: "sk-mock-generic" },
    });
    expect(genericRes.status).toBe(201);

    const priceRes = await adminAPI(kman, "PUT", "/admin/v1/price-overrides", {
      upstream: "mock-openai",
      model: "gpt-4o-mini",
      input_micro: 1_000_000,
      output_micro: 2_000_000,
      max_output: 4096,
    });
    expect(priceRes.status).toBe(200);

    // Create an extra disabled key on mock-generic to test search/filter across upstreams & statuses.
    const disabledKeyRes = await adminAPI<{ key: { id: string } }>(
      kman,
      "POST",
      "/admin/v1/keys",
      {
        upstream: "mock-generic",
        name: "generic-relay",
        tags: ["env:staging"],
      },
    );
    expect(disabledKeyRes.status).toBe(201);
    const genericKeyId = disabledKeyRes.data.key.id;
    await adminAPI(kman, "POST", `/admin/v1/keys/${genericKeyId}/disable`, {});

    // 3. Navigate to Virtual Keys list and create a metered key via UI modal ($5.00 prefilled).
    await page.getByRole("link", { name: "Virtual Keys" }).click();
    await expect(page.getByRole("heading", { name: "Virtual Keys", exact: true })).toBeVisible();

    await page.getByTestId("open-create-key").click();
    const createDialog = page.getByTestId("create-key-dialog");
    await expect(createDialog).toBeVisible();

    // Verify $5.00 prefilled on meterable upstream, clears when switching to generic, returns on openai.
    await expect(createDialog.getByLabel(/daily spend cap/i)).toHaveValue("5.00");
    await createDialog.getByLabel(/^upstream$/i).click();
    await page.getByRole("option", { name: /mock-generic/i }).click();
    await expect(createDialog.getByLabel(/daily spend cap/i)).toBeDisabled();
    await expect(createDialog.getByLabel(/daily spend cap/i)).toHaveValue("");

    await createDialog.getByLabel(/^upstream$/i).click();
    await page.getByRole("option", { name: /mock-openai/i }).click();
    await expect(createDialog.getByLabel(/daily spend cap/i)).toBeEnabled();
    await expect(createDialog.getByLabel(/daily spend cap/i)).toHaveValue("5.00");

    await createDialog.getByLabel(/key name/i).fill("billing-worker");
    await createDialog.getByLabel(/tags/i).fill("team:payments, env:prod");
    await createDialog.getByLabel(/note/i).fill("Invoice batch worker");
    await createDialog.getByTestId("create-key-submit").click();

    // Show-once secret modal opens with curl/Python/Node SDK snippets.
    const secretModal = page.getByTestId("show-once-secret-modal");
    await expect(secretModal).toBeVisible();
    const billingSecret =
      (await page.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
    expect(billingSecret).toMatch(/^kmn_/);

    await secretModal.getByRole("tab", { name: "Python" }).click();
    await expect(secretModal.getByText(/from openai import OpenAI/)).toBeVisible();
    await secretModal.getByRole("tab", { name: "Node.js" }).click();
    await expect(secretModal.getByText(/import OpenAI from "openai"/)).toBeVisible();
    await secretModal.getByRole("tab", { name: "curl" }).click();
    await expect(secretModal.getByText(/Authorization: Bearer/)).toBeVisible();

    expect(await page.evaluate(() => Object.keys(localStorage).length)).toBe(0);
    expect(await page.evaluate(() => Object.keys(sessionStorage).length)).toBe(0);
    expect(page.url()).not.toContain(billingSecret);

    await secretModal.getByRole("button", { name: /done/i }).click();
    await expect(secretModal).toBeHidden();
    await expect(page.getByText(billingSecret)).toHaveCount(0);

    // 4. Create an uncapped key via UI modal (clearing $5.00 cap) for Policy Preview testing.
    await page.getByTestId("open-create-key").click();
    await createDialog.getByLabel(/key name/i).fill("uncapped-worker");
    await createDialog.getByLabel(/daily spend cap/i).fill("");
    await createDialog.getByTestId("create-key-submit").click();
    await expect(secretModal).toBeVisible();
    const uncappedSecret =
      (await page.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
    await secretModal.getByRole("button", { name: /done/i }).click();

    // 5. Verify Search and Status/Upstream filtering in Keys list.
    await expect(page.getByTestId("keys-table")).toContainText("billing-worker");
    await expect(page.getByTestId("keys-table")).toContainText("generic-relay");
    await expect(page.getByTestId("keys-table")).toContainText("uncapped-worker");

    await page.getByTestId("keys-search-input").fill("team:payments");
    await expect(page.getByTestId("keys-table")).toContainText("billing-worker");
    await expect(page.getByTestId("keys-table")).not.toContainText("generic-relay");
    await page.getByTestId("keys-search-input").fill("");

    await page.getByTestId("keys-status-filter").click();
    await page.getByRole("option", { name: "Disabled" }).click();
    await expect(page.getByTestId("keys-table")).toContainText("generic-relay");
    await expect(page.getByTestId("keys-table")).not.toContainText("billing-worker");

    await page.getByTestId("keys-status-filter").click();
    await page.getByRole("option", { name: "All statuses" }).click();
    await page.getByTestId("keys-upstream-filter").click();
    await page.getByRole("option", { name: "mock-openai" }).click();
    await expect(page.getByTestId("keys-table")).toContainText("billing-worker");
    await expect(page.getByTestId("keys-table")).not.toContainText("generic-relay");

    await page.getByTestId("keys-upstream-filter").click();
    await page.getByRole("option", { name: "All upstreams" }).click();

    // 6. Send real proxy traffic through kman using both keys.
    for (let i = 0; i < 2; i++) {
      const chatResp = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${billingSecret}`,
          "Content-Type": "application/json",
          "User-Agent": "openai-python/1.50.0",
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      expect(chatResp.status).toBe(200);
    }

    // Uncapped worker forwards priced, unpriced-model, and unmetered GET /v1/models requests.
    const uncappedPriced = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${uncappedSecret}`,
        "Content-Type": "application/json",
        "User-Agent": "curl/8.5.0",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(uncappedPriced.status).toBe(200);

    const uncappedUnpriced = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${uncappedSecret}`,
        "Content-Type": "application/json",
        "User-Agent": "curl/8.5.0",
      },
      body: JSON.stringify({
        model: "custom-unpriced-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    expect(uncappedUnpriced.status).toBe(200);

    const uncappedModels = await fetch(`${kman.proxyURL}/v1/models`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${uncappedSecret}`,
        "User-Agent": "curl/8.5.0",
      },
    });
    expect(uncappedModels.status).toBe(200);

    // Resolve key IDs and wait until buffered proxy events flush to store.
    const keysList = await adminAPI<{ keys: Array<{ id: string; name?: string }> }>(
      kman,
      "GET",
      "/admin/v1/keys",
    );
    const billingKeyId = keysList.data.keys.find((k) => k.name === "billing-worker")!.id;
    const uncappedKeyId = keysList.data.keys.find((k) => k.name === "uncapped-worker")!.id;

    await expect(async () => {
      const callers = await adminAPI<{ total: number }>(
        kman,
        "GET",
        `/admin/v1/keys/${uncappedKeyId}/callers`,
      );
      expect(callers.data.total).toBeGreaterThan(0);
    }).toPass({ timeout: 10_000 });

    // 7. Inspect billing-worker Key detail: gauges, Recharts (daily/hourly + hover), callers, places, settings links.
    await page.getByRole("link", { name: "billing-worker" }).click();
    await expect(page.getByTestId("key-detail-heading")).toHaveText("billing-worker");
    await expect(page.getByTestId("gauge-daily-spend")).toContainText("$0.40");
    await expect(page.getByTestId("gauge-daily-spend")).toContainText("$5.00 cap");
    await expect(page.getByTestId("gauge-monthly-spend")).toContainText("$0.40");
    await expect(page.getByTestId("monthly-projected-spend")).toBeVisible();

    const spendChart = page.getByTestId("key-spend-chart").locator("svg.recharts-surface");
    const reqChart = page.getByTestId("key-requests-chart").locator("svg.recharts-surface");
    await expect(spendChart).toBeVisible();
    await expect(reqChart).toBeVisible();
    await spendChart.hover();
    await page.getByTestId("usage-granularity-hourly").click();
    await expect(page.getByTestId("key-usage-section")).toContainText("Last 24 hours");
    await page.getByTestId("usage-granularity-daily").click();

    // Callers & Places show inline GeoIP and client-address prompts linking directly into Settings.
    await expect(page.getByTestId("geoip-missing-prompt")).toBeVisible();
    await expect(
      page.getByTestId("geoip-missing-prompt").getByRole("link", { name: /configure geoip/i }),
    ).toHaveAttribute("href", "/ui/settings/geoip");
    await expect(page.getByTestId("client-addresses-off-prompt")).toBeVisible();
    await expect(
      page.getByTestId("client-addresses-off-prompt").getByRole("link", { name: /enable in settings/i }),
    ).toHaveAttribute("href", "/ui/settings");
    await expect(page.getByTestId("callers-table")).toContainText("openai-python/1");

    await page.getByRole("tab", { name: /places/i }).click();
    await expect(page.getByTestId("places-grid")).toContainText("openai-python/1");

    // 8. Enable expose_client_addresses and test uncapped-worker Policy Preview, observed network suggestion, and 409 conflict.
    const settingsPatch = await adminAPI(kman, "PATCH", "/admin/v1/settings", {
      expose_client_addresses: true,
    });
    expect(settingsPatch.status).toBe(200);

    await page.goto(`${kman.dashboardURL}/ui/keys/${uncappedKeyId}`);
    await expect(page.getByTestId("key-detail-heading")).toHaveText("uncapped-worker");

    // Callers & clients table now show 127.0.0.1!
    await expect(page.getByTestId("callers-table")).toContainText("127.0.0.1");
    await expect(page.getByTestId("clients-table")).toContainText("127.0.0.1");

    // One-click observed network suggestion populates Allowed CIDRs!
    const suggestionsBox = page.getByTestId("observed-network-suggestions");
    await expect(suggestionsBox).toBeVisible();
    const firstSuggestBtn = suggestionsBox.locator("button").first();
    await expect(firstSuggestBtn).toBeVisible();
    await firstSuggestBtn.click();
    await expect(page.getByLabel(/allowed networks/i)).not.toHaveValue("");

    // Live 7-day Policy Preview flags both unpriced model (unknown_model_price) and GET /v1/models (unmetered_request).
    await page.getByLabel(/^daily cap/i).fill("5");
    await expect(page.getByTestId("policy-preview-warning")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("policy-preview-warning")).toContainText(
      "would refuse 2 forwarded requests from the last 7 days",
    );
    await expect(page.getByTestId("policy-preview-warning")).toContainText(
      "custom-unpriced-model",
    );
    await expect(page.getByTestId("policy-preview-warning")).toContainText(
      "unknown_model_price",
    );
    await expect(
      page.getByTestId("policy-preview-warning").getByRole("link", { name: /set price in pricing/i }),
    ).toHaveAttribute("href", "/ui/pricing");
    await expect(page.getByTestId("policy-preview-warning")).toContainText("GET /v1/models");
    await expect(page.getByTestId("policy-preview-warning")).toContainText("unmetered_request");

    // 9. Optimistic revision concurrency: out-of-band update triggers 409 Conflict -> Reload -> Save cleanly.
    await page.getByLabel(/requests per minute/i).fill("45");
    const concurrentUpdate = await adminAPI(
      kman,
      "PATCH",
      `/admin/v1/keys/${uncappedKeyId}`,
      {
        policy: { rpm_limit: 99, daily_cap_micro: 7_000_000 },
      },
    );
    expect(concurrentUpdate.status).toBe(200);

    await page.getByTestId("policy-save-button").click();
    await expect(page.getByTestId("policy-conflict-alert")).toBeVisible();
    await page.getByTestId("policy-conflict-reload").click();
    await expect(page.getByTestId("policy-conflict-alert")).toBeHidden();
    await expect(page.getByLabel(/requests per minute/i)).toHaveValue("99");
    await expect(page.getByLabel(/^daily cap/i)).toHaveValue("7");

    // Apply observed network lock and save cleanly on current revision.
    await page.getByTestId("observed-network-suggestions").locator("button").first().click();
    await page.getByTestId("policy-save-button").click();
    await expect(page.getByTestId("policy-saved-alert")).toBeVisible();

    // 10. Lifecycle actions on billing-worker: Edit metadata, Disable, Enable, Rotate (grace period + history), Revoke (typed confirmation).
    await page.goto(`${kman.dashboardURL}/ui/keys/${billingKeyId}`);
    await expect(page.getByTestId("key-detail-heading")).toHaveText("billing-worker");

    // Edit metadata
    await page.getByTestId("key-action-edit").click();
    const editDialog = page.getByTestId("edit-metadata-dialog");
    await expect(editDialog).toBeVisible();
    await editDialog.getByLabel(/^note$/i).fill("Updated invoice batch worker");
    await editDialog.getByTestId("edit-metadata-submit").click();
    await expect(editDialog).toBeHidden();
    await expect(page.getByTestId("key-detail-note")).toHaveText("Updated invoice batch worker");

    // Disable -> Enable
    await page.getByTestId("key-action-disable").click();
    await page.getByTestId("confirm-disable-key").click();
    await expect(page.getByTestId("key-status-badge")).toHaveText("Disabled");

    await page.getByTestId("key-action-enable").click();
    await page.getByTestId("confirm-enable-key").click();
    await expect(page.getByTestId("key-status-badge")).toHaveText("Active");

    // Rotate with 1 hour grace period -> ShowOnceSecretModal + Rotations history
    await page.getByTestId("key-action-rotate").click();
    const rotateDialog = page.getByTestId("rotate-key-dialog");
    await expect(rotateDialog).toBeVisible();
    await rotateDialog.getByLabel(/grace period/i).click();
    await page.getByRole("option", { name: "1 hour grace period" }).click();
    await rotateDialog.getByTestId("confirm-rotate-key").click();

    await expect(secretModal).toBeVisible();
    const rotatedSecret =
      (await page.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
    expect(rotatedSecret).toMatch(/^kmn_/);
    expect(rotatedSecret).not.toBe(billingSecret);
    await secretModal.getByRole("button", { name: /done/i }).click();
    await expect(secretModal).toBeHidden();
    await expect(page.getByText(rotatedSecret)).toHaveCount(0);

    await page.getByRole("tab", { name: /rotations/i }).click();
    await expect(page.getByTestId("rotations-table")).toContainText("1 hour");
    await expect(page.getByTestId("rotations-table")).toContainText("operator");

    // Revoke with typed key-name confirmation
    await page.getByTestId("key-action-revoke").click();
    const revokeDialog = page.getByTestId("revoke-key-dialog");
    await expect(revokeDialog).toBeVisible();
    await expect(revokeDialog.getByTestId("confirm-revoke-key")).toBeDisabled();
    await revokeDialog.getByTestId("revoke-confirm-input").fill("wrong-name");
    await expect(revokeDialog.getByTestId("confirm-revoke-key")).toBeDisabled();
    await revokeDialog.getByTestId("revoke-confirm-input").fill("billing-worker");
    await expect(revokeDialog.getByTestId("confirm-revoke-key")).toBeEnabled();
    await revokeDialog.getByTestId("confirm-revoke-key").click();

    await expect(revokeDialog).toBeHidden();
    await expect(page.getByTestId("key-status-badge")).toHaveText("Revoked");
    await expect(page.getByTestId("key-action-rotate")).toHaveCount(0);

    // Verify revoked key filter & key ID search in Keys list.
    await page.getByRole("link", { name: /back to virtual keys/i }).click();
    await page.getByTestId("keys-status-filter").click();
    await page.getByRole("option", { name: "Revoked" }).click();
    await expect(page.getByTestId("keys-table")).toContainText("billing-worker");
    await page.getByTestId("keys-search-input").fill(billingKeyId);
    await expect(page.getByTestId("keys-table")).toContainText("billing-worker");
  } finally {
    await mock.close();
  }
});
