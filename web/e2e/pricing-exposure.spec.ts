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
      if (url.startsWith("/v1/chat/completions") && req.method === "POST") {
        let model = "gpt-4o-mini";
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model?: string;
          };
          if (parsed.model) model = parsed.model;
        } catch {
          // Keep default model.
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-pricing-1",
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

test("pricing search, unpriced-model banner unblocking a capped key, override CRUD, atomic bulk import, and live exposure report resolution", async ({
  page,
  kman,
}) => {
  const mock = await startMockUpstream();

  try {
    // 1. Setup password and enter dashboard.
    await page.goto(kman.setupURL!);
    await page.getByLabel(/^operator password$/i).fill(TEST_PASSWORD);
    await page.getByLabel(/^confirm password$/i).fill(TEST_PASSWORD);
    await page.getByRole("button", { name: /save password & continue/i }).click();
    await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
    await page.getByRole("button", { name: /skip setup wizard/i }).click();
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await kman.mintOwnerToken(TEST_PASSWORD);

    // 2. Provision mock-openai upstream and virtual keys.
    const upstreamRes = await adminAPI(kman, "POST", "/admin/v1/upstreams", {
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
    expect(upstreamRes.status).toBe(201);

    const cappedRes = await adminAPI<{ key: { id: string }; secret: string }>(
      kman,
      "POST",
      "/admin/v1/keys",
      {
        name: "capped-app",
        upstream: "mock-openai",
        policy: {
          daily_cap_micro: 5_000_000,
          allowed_cidrs: ["127.0.0.1/32"],
        },
      },
    );
    expect(cappedRes.status).toBe(201);
    const cappedSecret = cappedRes.data.secret;

    const exposedRes = await adminAPI<{ key: { id: string } }>(
      kman,
      "POST",
      "/admin/v1/keys",
      {
        name: "exposed-app",
        upstream: "mock-openai",
        policy: {
          daily_cap_micro: 5_000_000,
        },
      },
    );
    expect(exposedRes.status).toBe(201);
    const exposedKeyId = exposedRes.data.key.id;

    const tempOpenRes = await adminAPI<{ key: { id: string } }>(
      kman,
      "POST",
      "/admin/v1/keys",
      {
        name: "temp-open-app",
        upstream: "mock-openai",
      },
    );
    expect(tempOpenRes.status).toBe(201);
    const tempOpenKeyId = tempOpenRes.data.key.id;

    // 3. Navigate to Pricing and inspect built-in prices + status.
    await page.getByRole("link", { name: "Pricing" }).click();
    await expect(page.getByRole("heading", { name: /pricing & overrides/i })).toBeVisible();
    await expect(page.getByTestId("price-data-status")).toContainText("Generated");

    await page.getByTestId("builtin-search-input").fill("gpt-4o-mini");
    await expect(page.getByTestId("builtin-prices-table")).toContainText("gpt-4o-mini");
    await expect(page.getByTestId("builtin-prices-table")).toContainText("$0.15");
    await page.getByTestId("builtin-search-input").fill("");

    // 4. Hit capped key with an unpriced model -> proxy refuses -> appears in unpriced-models banner.
    const blockedResp = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cappedSecret}`,
        "Content-Type": "application/json",
        "User-Agent": "openai-python/1.50.0",
      },
      body: JSON.stringify({
        model: "custom-unpriced-model",
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    expect(blockedResp.status).toBe(403);
    expect(await blockedResp.text()).toContain("unknown_model_price");

    const unpricedBanner = page.getByTestId("unpriced-models-banner");
    await expect(unpricedBanner).toBeVisible({ timeout: 10_000 });
    await expect(unpricedBanner).toContainText("custom-unpriced-model");
    await expect(unpricedBanner).toContainText("mock-openai");
    await expect(unpricedBanner).toContainText("capped-app");

    // 5. Click "Set Price" in banner -> pre-fills model & upstream -> save override -> next proxy request succeeds!
    await page.getByTestId("unpriced-set-price-custom-unpriced-model").click();
    const overrideDialog = page.getByTestId("price-override-dialog");
    await expect(overrideDialog).toBeVisible();
    await expect(overrideDialog.getByTestId("override-model-input")).toHaveValue(
      "custom-unpriced-model",
    );

    await overrideDialog.getByTestId("override-input-price").fill("1.50");
    await overrideDialog.getByTestId("override-output-price").fill("6.00");
    await overrideDialog.getByTestId("override-max-output").fill("4096");
    await overrideDialog.getByTestId("override-submit-button").click();

    await expect(overrideDialog).toBeHidden();
    await expect(unpricedBanner).toBeHidden({ timeout: 10_000 });
    await expect(
      page.getByTestId("override-row-mock-openai-custom-unpriced-model"),
    ).toContainText("$1.50");
    await expect(
      page.getByTestId("override-row-mock-openai-custom-unpriced-model"),
    ).toContainText("1,500,000 µ$");

    const unblockedResp = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cappedSecret}`,
        "Content-Type": "application/json",
        "User-Agent": "openai-python/1.50.0",
      },
      body: JSON.stringify({
        model: "custom-unpriced-model",
        messages: [{ role: "user", content: "hello again" }],
      }),
    });
    expect(unblockedResp.status).toBe(200);

    // 6. Edit per-upstream override using microdollar unit toggle, and add an install-wide override.
    await page.getByTestId("edit-override-mock-openai-custom-unpriced-model").click();
    await expect(overrideDialog).toBeVisible();
    await overrideDialog.getByTestId("override-unit-micro").click();
    await overrideDialog.getByTestId("override-input-price").fill("2000000");
    await overrideDialog.getByTestId("override-submit-button").click();
    await expect(overrideDialog).toBeHidden();
    await expect(
      page.getByTestId("override-row-mock-openai-custom-unpriced-model"),
    ).toContainText("$2.00");

    await page.getByTestId("open-set-override").click();
    await expect(overrideDialog).toBeVisible();
    await overrideDialog.getByTestId("override-model-input").fill("gpt-4o-mini");
    await overrideDialog.getByTestId("override-input-price").fill("0.20");
    await overrideDialog.getByTestId("override-output-price").fill("0.80");
    await overrideDialog.getByTestId("override-max-output").fill("16384");
    await overrideDialog.getByTestId("override-submit-button").click();
    await expect(overrideDialog).toBeHidden();

    const installOverrideRow = page.getByTestId("override-row-install-gpt-4o-mini");
    await expect(installOverrideRow).toContainText("Install-wide");
    await expect(installOverrideRow).toContainText("global");

    // 7. Bulk JSON/CSV import: invalid feedback, atomic unknown-upstream rollback, and valid import.
    await page.getByTestId("open-bulk-import").click();
    const importDialog = page.getByTestId("bulk-import-dialog");
    await expect(importDialog).toBeVisible();

    const importTextarea = importDialog.getByTestId("bulk-import-textarea");
    await importTextarea.fill("model,input_micro\nbad-row,100");
    await expect(importDialog.getByTestId("bulk-import-validation-errors")).toBeVisible();
    await expect(importDialog.getByTestId("bulk-import-submit")).toBeDisabled();

    await importTextarea.fill(
      JSON.stringify([
        {
          model: "bulk-atomic-check",
          input_micro: 100_000,
          output_micro: 200_000,
          max_output: 1024,
        },
        {
          upstream: "nonexistent-upstream",
          model: "bulk-bad-upstream",
          input_micro: 100_000,
          output_micro: 200_000,
          max_output: 1024,
        },
      ]),
    );
    await expect(importDialog.getByTestId("bulk-import-preview")).toContainText("bulk-atomic-check");
    await importDialog.getByTestId("bulk-import-submit").click();
    await expect(importDialog.getByTestId("bulk-import-server-error")).toContainText(
      "nonexistent-upstream",
    );

    // Valid CSV import with both install-wide and per-upstream overrides
    await importTextarea.fill(
      [
        "upstream,model,input_usd,output_usd,max_output",
        ",bulk-global-m1,0.50,1.50,4096",
        "mock-openai,bulk-upstream-m2,0,0,2048",
      ].join("\n"),
    );
    await expect(importDialog.getByTestId("bulk-import-preview")).toContainText("bulk-global-m1");
    await importDialog.getByTestId("bulk-import-submit").click();
    await expect(importDialog).toBeHidden();

    // Ensure rolled-back row was NOT persisted, while valid batch WAS persisted.
    await expect(page.getByTestId("overrides-table")).not.toContainText("bulk-atomic-check");
    await expect(page.getByTestId("override-row-install-bulk-global-m1")).toContainText("$0.50");
    await expect(page.getByTestId("override-row-mock-openai-bulk-upstream-m2")).toContainText(
      "$0.00",
    );

    // Remove override
    await page.getByTestId("remove-override-install-bulk-global-m1").click();
    const removeDialog = page.getByTestId("remove-override-dialog");
    await expect(removeDialog).toBeVisible();
    await removeDialog.getByTestId("confirm-remove-override").click();
    await expect(removeDialog).toBeHidden();
    await expect(page.getByTestId("override-row-install-bulk-global-m1")).toHaveCount(0);

    // 8. Navigate to Exposure report, verify findings, zero CLI snippets, live SSE update, and direct fix flow.
    await page.getByRole("link", { name: "Exposure" }).click();
    await expect(page.getByRole("heading", { name: "Exposure Report" })).toBeVisible();
    await expect(page.getByTestId("exposure-keys-checked")).toHaveText("3");
    await expect(page.getByTestId("exposure-findings-count")).toHaveText("2");
    await expect(page.getByTestId("exposure-affected-keys")).toHaveText("2");

    const exposureBodyText = (await page.locator("main").textContent()) ?? "";
    expect(exposureBodyText).not.toMatch(/kman\s+key/i);
    expect(exposureBodyText).not.toContain("--policy");

    await expect(page.getByTestId(`exposure-key-${exposedKeyId}`)).toContainText("exposed-app");
    await expect(page.getByTestId(`exposure-key-${tempOpenKeyId}`)).toContainText("temp-open-app");

    // Revoke temp-open-app out-of-band and verify Exposure updates live via SSE invalidation!
    const revokeRes = await adminAPI(kman, "POST", `/admin/v1/keys/${tempOpenKeyId}/revoke`, {});
    expect(revokeRes.status).toBe(200);

    await expect(page.getByTestId(`exposure-key-${tempOpenKeyId}`)).toHaveCount(0, {
      timeout: 10_000,
    });
    await expect(page.getByTestId("exposure-keys-checked")).toHaveText("2");
    await expect(page.getByTestId("exposure-findings-count")).toHaveText("1");

    // Navigate directly from finding link into /ui/keys/:id, tighten CIDR lock, and verify clean Exposure!
    await page
      .getByTestId(`exposure-finding-${exposedKeyId}-open_to_every_address`)
      .getByRole("link", { name: /lock to addresses/i })
      .click();
    await expect(page).toHaveURL(new RegExp(`/ui/keys/${exposedKeyId}#policy$`));
    await expect(page.getByTestId("key-detail-heading")).toHaveText("exposed-app");

    await page.getByLabel(/allowed networks/i).fill("127.0.0.1/32");
    await page.getByTestId("policy-save-button").click();
    await expect(page.getByTestId("policy-saved-alert")).toBeVisible();

    await page.getByRole("link", { name: "Exposure" }).click();
    await expect(page.getByTestId("exposure-clean-state")).toBeVisible();
    await expect(page.getByTestId("exposure-findings-count")).toHaveText("0");
    await expect(page.getByTestId("exposure-keys-checked")).toHaveText("2");
  } finally {
    await mock.close();
  }
});
