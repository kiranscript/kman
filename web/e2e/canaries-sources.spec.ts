import { expect, test } from "./fixtures.ts";

const TEST_PASSWORD = "correct-horse-battery-2026";

async function completeOnboardingWithKey(
  page: import("@playwright/test").Page,
  setupURL: string,
  keyName = "app-prod",
) {
  await page.goto(setupURL);
  await page.getByLabel(/^operator password$/i).fill(TEST_PASSWORD);
  await page.getByLabel(/^confirm password$/i).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: /save password & continue/i }).click();

  await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
  await page.getByLabel(/credential secret/i).fill("sk-upstream-provider-secret-999");
  await page.getByRole("button", { name: /connect upstream & continue/i }).click();

  await expect(page.getByRole("heading", { name: /create first virtual key/i })).toBeVisible();
  await page.getByLabel(/virtual key name/i).fill(keyName);
  await page.getByRole("button", { name: /create virtual key/i }).click();

  const keyModal = page.getByTestId("show-once-secret-modal");
  await expect(keyModal).toBeVisible();
  await keyModal.getByRole("button", { name: /continue/i }).click();
  await expect(keyModal).toBeHidden();

  await expect(page.getByRole("heading", { name: /add an optional alert channel/i })).toBeVisible();
  await page.getByRole("button", { name: /skip & open dashboard/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
}

test("canary keys: create with show-once secret & planting snippet, unnamed display, edit, fire through proxy, incident link, and reset", async ({
  page,
  kman,
}) => {
  await completeOnboardingWithKey(page, kman.setupURL!);
  await kman.mintOwnerToken(TEST_PASSWORD);

  await page.getByRole("link", { name: "Canary Keys" }).click();
  await expect(page.getByRole("heading", { name: "Canary Keys", exact: true })).toBeVisible();
  await expect(page.getByText(/no canary keys planted yet/i)).toBeVisible();

  // Open Create Canary dialog and verify inline validation.
  await page.getByRole("button", { name: /new canary/i }).click();
  const createDialog = page.getByTestId("create-canary-dialog");
  await expect(createDialog).toBeVisible();

  await createDialog.getByRole("button", { name: /create canary/i }).click();
  await expect(createDialog.getByText(/say where the canary is planted/i)).toBeVisible();

  await createDialog.getByLabel(/where will you plant it/i).fill("the deploy repo's .env");
  await createDialog.getByLabel(/ignore list/i).fill("10.0.0.0/8");
  await createDialog.getByRole("button", { name: /create canary/i }).click();
  await expect(createDialog.getByText(/too wide/i)).toBeVisible();

  // Fix ignore list (do not ignore 127.0.0.1 so proxy test fires it), leave name empty for unnamed test.
  await createDialog.getByLabel(/tags/i).fill("team:sec, prod");
  await createDialog.getByLabel(/ignore list/i).fill("198.51.100.0/24");
  await createDialog.getByRole("button", { name: /create canary/i }).click();

  // ShowOnceSecretModal shows decoy secret and copyable planting snippet.
  const secretModal = page.getByTestId("show-once-secret-modal");
  await expect(secretModal).toBeVisible();
  const decoySecret =
    (await page.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
  expect(decoySecret).toMatch(/^kmn_/);

  await secretModal.getByRole("tab", { name: "Env" }).click();
  await expect(secretModal).toContainText(`OPENAI_API_KEY=${decoySecret}`);
  await expect(secretModal).toContainText(`OPENAI_BASE_URL=${kman.proxyURL}/v1`);

  // Secret must never exist in storage or URL.
  expect(await page.evaluate(() => Object.keys(localStorage).length)).toBe(0);
  expect(await page.evaluate(() => Object.keys(sessionStorage).length)).toBe(0);
  expect(page.url()).not.toContain(decoySecret);

  // Closing modal wipes secret from DOM.
  await secretModal.getByRole("button", { name: /done/i }).click();
  await expect(secretModal).toBeHidden();
  await expect(page.getByText(decoySecret)).toHaveCount(0);

  // Unnamed canary shows its planted location prominently with armed badge, tags, and ignore list.
  const unnamedRow = page.locator("li", { hasText: "the deploy repo's .env" });
  await expect(unnamedRow).toBeVisible();
  await expect(unnamedRow).toContainText("Unnamed");
  await expect(unnamedRow).toContainText("armed");
  await expect(unnamedRow).toContainText("team:sec");
  await expect(unnamedRow).toContainText("198.51.100.0/24");

  // Create a second canary and verify pagehide wipes ShowOnceSecretModal.
  await page.getByRole("button", { name: /new canary/i }).click();
  const secondDialog = page.getByTestId("create-canary-dialog");
  await secondDialog.getByLabel(/where will you plant it/i).fill("GitHub Actions secret");
  await secondDialog.getByLabel(/^name/i).fill("ci-trap");
  await secondDialog.getByRole("button", { name: /create canary/i }).click();

  const secondModal = page.getByTestId("show-once-secret-modal");
  await expect(secondModal).toBeVisible();
  const secondSecret =
    (await page.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
  expect(secondSecret).toMatch(/^kmn_/);

  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  });
  await expect(secondModal).toBeHidden();
  await expect(page.getByText(secondSecret)).toHaveCount(0);

  // Inspect & edit the first canary (planted, tags, ignore).
  await unnamedRow.getByRole("button", { name: /inspect \/ edit/i }).click();
  const inspectDialog = page.getByTestId("inspect-canary-dialog");
  await expect(inspectDialog).toBeVisible();
  await inspectDialog.getByLabel(/planted location/i).fill("staging deploy .env");
  await inspectDialog.getByLabel(/^tags/i).fill("team:sec, staging");
  await inspectDialog.getByLabel(/ignore list/i).fill("203.0.113.0/24");
  await inspectDialog.getByRole("button", { name: /save changes/i }).click();
  await expect(inspectDialog.getByText(/canary updated/i)).toBeVisible();
  await inspectDialog.getByRole("button", { name: /^close$/i }).click();

  await page.reload();
  const editedRow = page.locator("li", { hasText: "staging deploy .env" });
  await expect(editedRow).toBeVisible();
  await expect(editedRow).toContainText("staging");
  await expect(editedRow).toContainText("203.0.113.0/24");

  // Fire the canary through the real proxy.
  const proxyRes = await fetch(`${kman.proxyURL}/v1/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${decoySecret}`,
      "User-Agent": "curl/8.5.0",
      "Content-Type": "application/json",
    },
    body: "{}",
  });
  expect(proxyRes.status).toBe(401);
  const proxyBody = (await proxyRes.json()) as { error?: { code?: string } };
  expect(proxyBody.error?.code).toBe("invalid_key");

  // Reload to reflect fired status, last origin (address withheld while setting is off), and incident link.
  await page.reload();
  await expect(editedRow).toContainText("fired");
  await expect(editedRow).toContainText("curl/8");
  await expect(editedRow).toContainText(/address withheld/i);
  const incidentLink = editedRow.getByRole("link", { name: /incident #1/i });
  await expect(incidentLink).toBeVisible();
  await expect(incidentLink).toHaveAttribute("href", "/ui/incidents/1");

  // Turn expose_client_addresses on and verify client address renders.
  const settingsRes = await fetch(`${kman.adminURL}/admin/v1/settings`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${kman.ownerToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ expose_client_addresses: true }),
  });
  expect(settingsRes.status).toBe(200);

  await page.reload();
  await expect(editedRow).toContainText("127.0.0.1");
  await expect(editedRow).not.toContainText(/address withheld/i);

  // Reset fired canary back to armed while keeping recorded history.
  await editedRow.getByRole("button", { name: /reset to armed/i }).click();
  const resetDialog = page.getByTestId("reset-canary-dialog");
  await expect(resetDialog).toBeVisible();
  await resetDialog.getByRole("button", { name: /arm canary again/i }).click();
  await expect(resetDialog).toBeHidden();

  await expect(editedRow).toContainText("armed");
  await expect(editedRow).toContainText(/1 use/i);
});

test("known sources: canary notice, inline validation, add cidr/country/asn/client, scope & search filters, and remove", async ({
  page,
  kman,
}) => {
  await completeOnboardingWithKey(page, kman.setupURL!, "app-prod");

  await page.getByRole("link", { name: "Known Sources" }).click();
  await expect(page.getByRole("heading", { name: "Known Sources", exact: true })).toBeVisible();
  await expect(page.getByTestId("known-sources-canary-notice")).toContainText(
    /never silence a canary/i,
  );

  const form = page.getByTestId("add-known-source-form");

  // Validation: invalid CIDR (/8 too wide)
  await form.getByLabel(/^value$/i).fill("10.0.0.0/8");
  await form.getByLabel(/^label$/i).fill("Too wide CIDR");
  await form.getByRole("button", { name: /add known source/i }).click();
  await expect(form.getByText(/too wide/i)).toBeVisible();

  // Add valid install-wide CIDR
  await form.getByLabel(/^value$/i).fill("203.0.113.0/24");
  await form.getByLabel(/^label$/i).fill("Corp office");
  await form.getByRole("button", { name: /add known source/i }).click();
  await expect(page.locator("li", { hasText: "Corp office" })).toBeVisible();

  // Validation: invalid country -> add valid install-wide country
  await form.getByLabel(/^kind$/i).click();
  await page.getByRole("option", { name: "Country code" }).click();
  await form.getByLabel(/^value$/i).fill("de");
  await form.getByLabel(/^label$/i).fill("Berlin HQ");
  await form.getByRole("button", { name: /add known source/i }).click();
  await expect(form.getByRole("alert")).toContainText(/ISO 3166-1/i);

  await form.getByLabel(/^value$/i).fill("DE");
  await form.getByRole("button", { name: /add known source/i }).click();
  await expect(page.locator("li", { hasText: "Berlin HQ" })).toBeVisible();

  // Validation: invalid ASN -> add valid key-scoped ASN
  await form.getByLabel(/^kind$/i).click();
  await page.getByRole("option", { name: "ASN (network operator)" }).click();
  await form.getByLabel(/^value$/i).fill("AS0");
  await form.getByLabel(/^label$/i).fill("DTAG office ISP");
  await form.getByLabel(/applies to/i).click();
  await page.getByRole("option", { name: /Only: app-prod/i }).click();
  await form.getByRole("button", { name: /add known source/i }).click();
  await expect(form.getByRole("alert")).toContainText(/AS number/i);

  await form.getByLabel(/^value$/i).fill("AS3320");
  await form.getByRole("button", { name: /add known source/i }).click();
  const asnRow = page.locator("li", { hasText: "DTAG office ISP" });
  await expect(asnRow).toBeVisible();
  await expect(asnRow).toContainText("AS3320");
  await expect(asnRow).toContainText("Key: app-prod");

  // Validation: invalid client ("none") -> add valid key-scoped client ("curl/8")
  await form.getByLabel(/^kind$/i).click();
  await page.getByRole("option", { name: "Client (program)" }).click();
  await form.getByLabel(/^value$/i).fill("none");
  await form.getByLabel(/^label$/i).fill("Deploy curl script");
  await form.getByRole("button", { name: /add known source/i }).click();
  await expect(form.getByRole("alert")).toContainText(/silence every such request/i);

  await form.getByLabel(/^value$/i).fill("curl/8");
  await form.getByRole("button", { name: /add known source/i }).click();
  await expect(page.locator("li", { hasText: "Deploy curl script" })).toBeVisible();

  // Scope filters: Install-wide vs Specific Virtual Key + key picker
  await page.getByRole("button", { name: /install-wide/i }).click();
  await expect(page.locator("li", { hasText: "Corp office" })).toBeVisible();
  await expect(page.locator("li", { hasText: "Berlin HQ" })).toBeVisible();
  await expect(page.locator("li", { hasText: "DTAG office ISP" })).toHaveCount(0);
  await expect(page.locator("li", { hasText: "Deploy curl script" })).toHaveCount(0);

  await page.getByRole("button", { name: /specific virtual key/i }).click();
  await expect(page.locator("li", { hasText: "Corp office" })).toHaveCount(0);
  await expect(page.locator("li", { hasText: "DTAG office ISP" })).toBeVisible();
  await page.getByLabel(/filter by virtual key/i).click();
  await page.getByRole("option", { name: /app-prod/i }).click();
  await expect(page.locator("li", { hasText: "Deploy curl script" })).toBeVisible();

  // All + search filter
  await page.getByRole("button", { name: /^all \(/i }).click();
  const searchInput = page.getByLabel(/search known sources/i);
  await searchInput.fill("berlin");
  await expect(page.locator("li", { hasText: "Berlin HQ" })).toBeVisible();
  await expect(page.locator("li", { hasText: "Corp office" })).toHaveCount(0);
  await searchInput.fill("");

  // Remove a known source and verify persistence after reload
  await page.getByRole("button", { name: /remove berlin hq/i }).click();
  const removeDialog = page.getByTestId("remove-known-source-dialog");
  await expect(removeDialog).toBeVisible();
  await removeDialog.getByRole("button", { name: /remove known source/i }).click();
  await expect(removeDialog).toBeHidden();
  await expect(page.locator("li", { hasText: "Berlin HQ" })).toHaveCount(0);

  await page.reload();
  await expect(page.locator("li", { hasText: "Berlin HQ" })).toHaveCount(0);
  await expect(page.locator("li", { hasText: "Corp office" })).toBeVisible();
});
