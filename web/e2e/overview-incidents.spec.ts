import http from "node:http";
import { expect, test } from "./fixtures.ts";

const TEST_PASSWORD = "correct-horse-battery-2026";

async function startMockOpenAIUpstream(): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
    });
    req.on("end", () => {
      let model = "gpt-4o-mini";
      try {
        const parsed = JSON.parse(body || "{}") as { model?: string };
        if (parsed.model) model = parsed.model;
      } catch {
        // Use default model name.
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-e2e",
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
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("failed to bind mock upstream server");
  }
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function adminAPI<T>(
  adminURL: string,
  ownerToken: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${adminURL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${ownerToken}`,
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

async function proxyChat(
  proxyURL: string,
  virtualKeySecret: string,
  opts: { model?: string; userAgent?: string; xForwardedFor?: string } = {},
): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${virtualKeySecret}`,
    "Content-Type": "application/json",
    "User-Agent": opts.userAgent ?? "openai-python/3",
  };
  if (opts.xForwardedFor) {
    headers["X-Forwarded-For"] = opts.xForwardedFor;
  }
  const res = await fetch(`${proxyURL}/v1/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: opts.model ?? "gpt-4o-mini",
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  return { status: res.status, body: await res.text() };
}

test("Overview charts/warnings and full end-to-end leak response workflow with live SSE", async ({
  page,
  kman,
}) => {
  const mockUpstream = await startMockOpenAIUpstream();
  try {
    // 1. Complete browser onboarding (password only, skip upstream/key/channel wizard steps).
    await page.goto(kman.setupURL!);
    await page.getByLabel(/^operator password$/i).fill(TEST_PASSWORD);
    await page.getByLabel(/^confirm password$/i).fill(TEST_PASSWORD);
    await page.getByRole("button", { name: /save password & continue/i }).click();
    await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
    await page.getByRole("button", { name: /skip setup wizard/i }).click();

    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await expect(page.getByTestId("sse-status")).toHaveText(/Stream: live/);

    // Verify alerts-off warning, all-clear state, and Recharts spend + request charts on Overview.
    await expect(page.getByTestId("overview-alerts-off")).toBeVisible();
    await expect(page.getByTestId("overview-alerts-off").getByRole("link", { name: /add alert channel/i })).toHaveAttribute(
      "href",
      "/ui/alerts",
    );
    await expect(page.getByTestId("overview-spend-chart").locator("svg.recharts-surface")).toBeVisible();
    await expect(page.getByTestId("overview-requests-chart").locator("svg.recharts-surface")).toBeVisible();

    // Switch chart timeframe to 24 hours (hourly) and hover charts to verify zero CSP violations.
    await page.getByRole("button", { name: /24 hours \(hourly\)/i }).click();
    await expect(page.getByTestId("overview-requests-chart").locator("svg.recharts-surface")).toBeVisible();
    await page.getByTestId("overview-requests-chart").locator("svg.recharts-surface").hover();
    await page.getByRole("button", { name: /30 days \(daily\)/i }).click();

    // 2. Mint owner admin token, configure trusted proxy, and create upstream + keys + canary via Admin API.
    await kman.mintOwnerToken(TEST_PASSWORD);
    await adminAPI(kman.adminURL, kman.ownerToken, "PATCH", "/admin/v1/settings", {
      trusted_proxies: ["127.0.0.1"],
    });

    await adminAPI(kman.adminURL, kman.ownerToken, "POST", "/admin/v1/upstreams", {
      name: "openai",
      profile: "openai",
      host: "127.0.0.1",
      port: mockUpstream.port,
      tls: false,
      path_allowlist: ["* /**"],
      sdk_base_path: "/v1",
      sdk_env: "OPENAI_API_KEY",
      credential: { name: "openai-main", secret: "sk-real-provider-secret-111" },
    });

    const prodWeb = await adminAPI<{ key: { id: string }; secret: string }>(
      kman.adminURL,
      kman.ownerToken,
      "POST",
      "/admin/v1/keys",
      {
        name: "prod-web",
        upstream: "openai",
        policy: { learning_period: "0s", daily_cap_micro: 5_000_000 },
      },
    );

    const batchWorker = await adminAPI<{ key: { id: string }; secret: string }>(
      kman.adminURL,
      kman.ownerToken,
      "POST",
      "/admin/v1/keys",
      {
        name: "batch-worker",
        upstream: "openai",
        policy: {
          learning_period: "0s",
          allowed_cidrs: ["127.0.0.1/32"],
          daily_cap_micro: 5_000_000,
        },
      },
    );

    await adminAPI<{ key: { id: string }; secret: string }>(
      kman.adminURL,
      kman.ownerToken,
      "POST",
      "/admin/v1/keys",
      {
        name: "temp-script",
        upstream: "openai",
        policy: { learning_period: "0s" },
      },
    );

    const canary = await adminAPI<{ canary: { id: string }; secret: string }>(
      kman.adminURL,
      kman.ownerToken,
      "POST",
      "/admin/v1/canaries",
      {
        name: "decoy-canary",
        planted: "staging/.env",
      },
    );

    // Trigger baseline + anomaly on prod-web (new client + new network) and an unpriced model refusal.
    const baselineRes = await proxyChat(kman.proxyURL, prodWeb.secret, {
      userAgent: "openai-python/3",
      xForwardedFor: "127.0.0.1",
    });
    expect(baselineRes.status).toBe(200);

    const anomalyRes = await proxyChat(kman.proxyURL, prodWeb.secret, {
      userAgent: "curl/8",
      xForwardedFor: "203.0.113.9",
    });
    expect(anomalyRes.status).toBe(200);

    const unpricedRes = await proxyChat(kman.proxyURL, batchWorker.secret, {
      model: "unpriced-e2e-model",
      userAgent: "openai-python/3",
      xForwardedFor: "127.0.0.1",
    });
    expect(unpricedRes.status).toBeGreaterThanOrEqual(400);

    // Wait for Overview to live-update via SSE (incidents + keys at risk + unpriced model + requests).
    const openIncidentsCard = page.getByTestId("overview-open-incidents");
    await expect(openIncidentsCard.getByText("prod-web")).toBeVisible({ timeout: 15_000 });
    await expect(openIncidentsCard.getByText(/New client|New network/i)).toBeVisible();

    await expect(page.getByTestId("overview-keys-at-risk").getByText("temp-script")).toBeVisible();
    await expect(
      page.getByTestId("overview-keys-at-risk").getByRole("link", { name: /temp-script/ }),
    ).toContainText(/Open to any address/i);
    await expect(page.getByTestId("overview-unpriced-models")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("overview-unpriced-models").getByText("unpriced-e2e-model")).toBeVisible();

    // Ensure zero CLI snippets on Overview.
    const overviewText = (await page.locator("main").textContent()) ?? "";
    expect(overviewText).not.toMatch(/\bkman\s+(key|incident|canary|settings|alerts|prices)\b/i);

    // 3. Open prod-web incident detail and verify layout order (checklist ABOVE evidence & timeline).
    await openIncidentsCard.getByRole("link", { name: /prod-web/i }).click();
    await expect(page).toHaveURL(/\/ui\/incidents\/\d+$/);
    await expect(page.getByTestId("incident-checklist")).toBeVisible();
    await expect(page.getByTestId("incident-evidence")).toBeVisible();
    await expect(page.getByTestId("incident-raw-details").first()).toBeVisible();
    await expect(page.getByTestId("incident-timeline")).toBeVisible();

    const checklistBox = await page.getByTestId("incident-checklist").boundingBox();
    const evidenceBox = await page.getByTestId("incident-evidence").boundingBox();
    const timelineBox = await page.getByTestId("incident-timeline").boundingBox();
    expect(checklistBox && evidenceBox && timelineBox).toBeTruthy();
    // Wide screens: evidence (left) and the checklist (right) start side by side,
    // so who/where is read before "Was this you?"; both sit above the timeline.
    expect(Math.abs(checklistBox!.y - evidenceBox!.y)).toBeLessThan(2);
    expect(evidenceBox!.x + evidenceBox!.width).toBeLessThanOrEqual(checklistBox!.x);
    expect(evidenceBox!.y + evidenceBox!.height).toBeLessThan(timelineBox!.y);
    expect(checklistBox!.y + checklistBox!.height).toBeLessThan(timelineBox!.y);

    // Address withheld notice is displayed while expose_client_addresses is off.
    await expect(page.getByTestId("addresses-withheld-notice")).toBeVisible();

    // Ensure zero CLI snippets on IncidentDetail.
    const incidentText = (await page.locator("main").textContent()) ?? "";
    expect(incidentText).not.toMatch(/\bkman\s+(key|incident|canary|settings|alerts|prices)\b/i);

    // 4. Acknowledge the incident.
    await page.getByTestId("incident-action-acknowledge").click();
    const ackDialog = page.getByTestId("confirm-acknowledge-dialog");
    await expect(ackDialog).toBeVisible();
    await ackDialog.getByRole("button", { name: /confirm acknowledge/i }).click();
    await expect(ackDialog).toBeHidden();
    await expect(page.getByTestId("checklist-step-seen")).toHaveAttribute("data-step-state", "done");
    await expect(page.getByTestId("incident-state-badge")).toHaveText("Acknowledged");

    // 5. Disable virtual key and verify proxy refuses requests; then re-enable.
    await page.getByTestId("incident-action-disable").click();
    const disableDialog = page.getByTestId("confirm-disable-dialog");
    await expect(disableDialog).toBeVisible();
    await disableDialog.getByRole("button", { name: /confirm disable key/i }).click();
    await expect(disableDialog).toBeHidden();
    await expect(page.getByTestId("incident-key-status")).toHaveText("Disabled");
    await expect(page.getByTestId("checklist-step-contain")).toHaveAttribute("data-step-state", "done");

    const disabledProxyRes = await proxyChat(kman.proxyURL, prodWeb.secret, {
      userAgent: "openai-python/3",
      xForwardedFor: "127.0.0.1",
    });
    expect(disabledProxyRes.status).toBe(403);
    expect(disabledProxyRes.body).toContain("key_disabled");

    await page.getByTestId("incident-action-enable").click();
    const enableDialog = page.getByTestId("confirm-enable-dialog");
    await enableDialog.getByRole("button", { name: /confirm enable key/i }).click();
    await expect(enableDialog).toBeHidden();
    await expect(page.getByTestId("incident-key-status")).toHaveText("Active");

    // 6. Rotate virtual key -> displays show-once secret modal, wipes on close, resolves incident,
    //    and leaves "Did the real credential leak?" as current.
    await page.getByTestId("incident-action-rotate").click();
    const rotateDialog = page.getByTestId("confirm-rotate-dialog");
    await expect(rotateDialog).toBeVisible();
    await rotateDialog.getByRole("button", { name: /confirm rotate key/i }).click();
    await expect(rotateDialog).toBeHidden();

    const rotateSecretModal = page.getByTestId("show-once-secret-modal");
    await expect(rotateSecretModal).toBeVisible();
    const rotatedProdSecret =
      (await rotateSecretModal.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
    expect(rotatedProdSecret).toMatch(/^kmn_/);
    expect(rotatedProdSecret).not.toBe(prodWeb.secret);
    await rotateSecretModal.getByRole("button", { name: /done/i }).click();
    await expect(rotateSecretModal).toBeHidden();
    await expect(page.getByText(rotatedProdSecret)).toHaveCount(0);

    // Old secret is now invalid; rotated secret works.
    const oldSecretRes = await proxyChat(kman.proxyURL, prodWeb.secret, {
      userAgent: "openai-python/3",
      xForwardedFor: "127.0.0.1",
    });
    expect(oldSecretRes.status).toBe(401);
    const newSecretRes = await proxyChat(kman.proxyURL, rotatedProdSecret, {
      userAgent: "openai-python/3",
      xForwardedFor: "127.0.0.1",
    });
    expect(newSecretRes.status).toBe(200);

    await expect(page.getByTestId("incident-state-badge")).toHaveText("Resolved: confirmed");
    await expect(page.getByTestId("checklist-step-replace")).toHaveAttribute("data-step-state", "done");
    await expect(page.getByTestId("checklist-step-leaked")).toHaveAttribute("data-step-state", "current");

    // 7. Credential compromise -> displays ALL rotated active virtual key secrets in ShowOnceSecretModal!
    await page.getByTestId("incident-action-compromise").click();
    const compDialog = page.getByTestId("confirm-compromise-dialog");
    await expect(compDialog).toBeVisible();
    await compDialog.getByTestId("compromise-new-secret").fill("sk-replacement-provider-999");
    await compDialog.getByTestId("compromise-confirm-name").fill("openai-main");
    await compDialog.getByRole("button", { name: /replace & rotate/i }).click();
    await expect(compDialog).toBeHidden();

    const compModal = page.getByTestId("show-once-secret-modal");
    await expect(compModal).toBeVisible();
    const allCompSecrets = await compModal.getByTestId("show-once-secret-value").allTextContents();
    expect(allCompSecrets.length).toBeGreaterThanOrEqual(3); // prod-web, batch-worker, temp-script
    for (const s of allCompSecrets) {
      expect(s.trim()).toMatch(/^kmn_/);
    }
    await compModal.getByRole("button", { name: /done/i }).click();
    await expect(compModal).toBeHidden();
    for (const s of allCompSecrets) {
      await expect(page.getByText(s.trim())).toHaveCount(0);
    }
    await expect(page.getByTestId("checklist-step-leaked")).toHaveAttribute("data-step-state", "done");

    // 8. Create two simultaneous open incidents (medium new_client on svc-thiswasme AND critical canary hit)
    //    to verify urgency/severity ordering on Overview, then resolve one via "This was me" (install-wide)
    //    and one via external SSE + UI Resolve dialog.
    const svcKey = await adminAPI<{ key: { id: string }; secret: string }>(
      kman.adminURL,
      kman.ownerToken,
      "POST",
      "/admin/v1/keys",
      {
        name: "svc-thiswasme",
        upstream: "openai",
        policy: { learning_period: "0s" },
      },
    );
    expect((await proxyChat(kman.proxyURL, svcKey.secret, { userAgent: "app-sdk/1" })).status).toBe(200);
    expect((await proxyChat(kman.proxyURL, svcKey.secret, { userAgent: "python-requests/2" })).status).toBe(200);

    const canaryHit = await proxyChat(kman.proxyURL, canary.secret, {
      userAgent: "curl/8",
    });
    expect(canaryHit.status).toBe(401);

    await page.goto(`${kman.dashboardURL}/ui/`);
    const openList = page.getByTestId("overview-open-incidents");
    await expect(openList.getByText("decoy-canary")).toBeVisible({ timeout: 15_000 });
    await expect(openList.getByText("svc-thiswasme")).toBeVisible({ timeout: 15_000 });

    // Critical canary incident must appear BEFORE medium svc-thiswasme incident.
    const incidentLinks = await openList.locator("ul li a").allTextContents();
    const canaryIdx = incidentLinks.findIndex((t) => t.includes("decoy-canary"));
    const svcIdx = incidentLinks.findIndex((t) => t.includes("svc-thiswasme"));
    expect(canaryIdx).toBeGreaterThanOrEqual(0);
    expect(svcIdx).toBeGreaterThan(canaryIdx);

    // Answer svc-thiswasme with "This was me" (checking observed source -> known source created).
    await openList.getByRole("link", { name: /svc-thiswasme/i }).click();
    await expect(page.getByTestId("incident-action-this-was-me")).toBeVisible();
    await page.getByTestId("incident-action-this-was-me").click();

    const twmDialog = page.getByTestId("confirm-this-was-me-dialog");
    await expect(twmDialog).toBeVisible();
    await expect(twmDialog.getByText(/Program python-requests\/2/)).toBeVisible();
    await twmDialog.getByRole("button", { name: /confirm yes, this was me/i }).click();
    await expect(twmDialog).toBeHidden();
    await expect(page.getByTestId("incident-state-badge")).toHaveText("Resolved: false positive");

    const knownSources = await adminAPI<{
      known_sources: Array<{ kind: string; value: string; scope?: string }>;
    }>(kman.adminURL, kman.ownerToken, "GET", "/admin/v1/known-sources");
    expect(
      knownSources.known_sources.some(
        (ks) => ks.kind === "client" && ks.value === "python-requests/2" && ks.scope === svcKey.key.id,
      ),
    ).toBe(true);

    // 9. Revoke key with typed key-name confirmation on a fresh incident.
    const revokeKey = await adminAPI<{ key: { id: string }; secret: string }>(
      kman.adminURL,
      kman.ownerToken,
      "POST",
      "/admin/v1/keys",
      {
        name: "ephemeral-ci",
        upstream: "openai",
        policy: { learning_period: "0s" },
      },
    );
    expect((await proxyChat(kman.proxyURL, revokeKey.secret, { userAgent: "ci-runner/1" })).status).toBe(200);
    expect((await proxyChat(kman.proxyURL, revokeKey.secret, { userAgent: "httpx/0" })).status).toBe(200);

    await page.goto(`${kman.dashboardURL}/ui/`);
    await expect(page.getByTestId("overview-open-incidents").getByText("ephemeral-ci")).toBeVisible({
      timeout: 15_000,
    });
    await page.getByTestId("overview-open-incidents").getByRole("link", { name: /ephemeral-ci/i }).click();
    await page.getByTestId("incident-action-revoke").click();
    const revokeDialog = page.getByTestId("confirm-revoke-dialog");
    await expect(revokeDialog).toBeVisible();
    const revokeSubmit = revokeDialog.getByRole("button", { name: /revoke permanently/i });
    await expect(revokeSubmit).toBeDisabled();
    await revokeDialog.getByTestId("revoke-confirm-input").fill("ephemeral-ci");
    await expect(revokeSubmit).toBeEnabled();
    await revokeSubmit.click();
    await expect(revokeDialog).toBeHidden();
    await expect(page.getByTestId("incident-key-status")).toHaveText("Revoked");
    await expect(page.getByTestId("incident-state-badge")).toHaveText("Resolved: confirmed");

    // 10. Canary incident shorter checklist + live SSE update when acknowledged externally + UI Resolve dialog!
    await page.goto(`${kman.dashboardURL}/ui/`);
    await page.getByTestId("overview-open-incidents").getByRole("link", { name: /decoy-canary/i }).click();

    await expect(page.getByTestId("checklist-step-seen")).toBeVisible();
    await expect(page.getByTestId("checklist-step-planted")).toBeVisible();
    await expect(page.getByTestId("checklist-step-close")).toBeVisible();
    await expect(page.getByTestId("checklist-step-was-this-you")).toHaveCount(0);
    await expect(page.getByTestId("incident-action-this-was-me")).toHaveCount(0);
    await expect(page.getByTestId("checklist-step-planted")).toContainText("staging/.env");

    // Acknowledge the canary incident externally via Admin API -> SSE live-updates DOM!
    const canaryMatch = page.url().match(/\/ui\/incidents\/(\d+)$/);
    expect(canaryMatch).toBeTruthy();
    const canaryIncidentID = Number.parseInt(canaryMatch![1]!, 10);
    await adminAPI(
      kman.adminURL,
      kman.ownerToken,
      "POST",
      `/admin/v1/incidents/${canaryIncidentID}/acknowledge`,
    );

    await expect(page.getByTestId("incident-state-badge")).toHaveText("Acknowledged", {
      timeout: 15_000,
    });
    await expect(page.getByTestId("checklist-step-seen")).toHaveAttribute("data-step-state", "done");

    // Now resolve the canary incident directly through the UI Resolve dialog!
    await page.getByTestId("incident-action-resolve").click();
    const resolveDialog = page.getByTestId("confirm-resolve-dialog");
    await expect(resolveDialog).toBeVisible();
    await resolveDialog.getByRole("button", { name: /resolve as confirmed/i }).click();
    await expect(resolveDialog).toBeHidden();
    await expect(page.getByTestId("incident-state-badge")).toHaveText("Resolved: confirmed");
    await expect(page.getByTestId("checklist-step-close")).toHaveAttribute("data-step-state", "done");

    // 11. Return to Overview via primary navigation: the old-secret test request in step 6 raised a
    //     critical `retired_secret` incident on prod-web! Inspect its specialized checklist and resolve it,
    //     then confirm Overview reaches All Clear + Recently Resolved + Charts + Dark Mode.
    await page
      .getByRole("navigation", { name: "Primary navigation" })
      .getByRole("link", { name: "Overview" })
      .click();
    await expect(page.getByTestId("overview-open-incidents").getByText("Retired secret used")).toBeVisible({
      timeout: 15_000,
    });
    await page
      .getByTestId("overview-open-incidents")
      .getByRole("link", { name: /prod-web/i })
      .click();
    await expect(page.getByTestId("checklist-step-contain")).toHaveAttribute("data-step-state", "skipped");
    await expect(page.getByTestId("checklist-step-replace")).toHaveAttribute("data-step-state", "skipped");
    await page.getByTestId("incident-action-resolve").click();
    const retiredResolveDialog = page.getByTestId("confirm-resolve-dialog");
    await expect(retiredResolveDialog).toBeVisible();
    await retiredResolveDialog.getByRole("button", { name: /resolve as confirmed/i }).click();
    await expect(retiredResolveDialog).toBeHidden();

    await page
      .getByRole("navigation", { name: "Primary navigation" })
      .getByRole("link", { name: "Overview" })
      .click();
    await expect(page.getByTestId("overview-open-incidents").getByText(/all clear/i)).toBeVisible();
    const resolvedCard = page.getByTestId("overview-resolved-incidents");
    await expect(resolvedCard).toBeVisible();
    await expect(resolvedCard.getByText("decoy-canary")).toBeVisible();
    await expect(resolvedCard.getByText("ephemeral-ci")).toBeVisible();
    expect(Number(await page.getByTestId("overview-total-requests").textContent())).toBeGreaterThanOrEqual(6);

    await page.getByRole("button", { name: /switch to dark theme/i }).click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.getByRole("button", { name: /switch to light theme/i }).click();
  } finally {
    await mockUpstream.close();
  }
});
