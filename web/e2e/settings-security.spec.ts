import { expect, test, attachSecurityGuards, type KmanInstance } from "./fixtures.ts";

const TEST_PASSWORD = "correct-horse-battery-2026";
const ROTATED_PASSWORD = "rotated-horse-battery-2026";

async function completeInitialSetup(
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

async function whoamiStatus(kman: KmanInstance, token: string): Promise<{
  status: number;
  actor?: string;
}> {
  const res = await fetch(`${kman.adminURL}/admin/v1/whoami`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    return { status: res.status };
  }
  const data = (await res.json()) as { actor?: string };
  return { status: res.status, actor: data.actor };
}

test("general and runtime settings validate inline, persist across server restart, and write audit entries", async ({
  page,
  kman,
}) => {
  await completeInitialSetup(page, kman.setupURL!);

  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.getByLabel(/learning period/i)).toHaveValue("7d");
  await expect(page.getByLabel(/default key ttl/i)).toHaveValue("90d");
  await expect(page.getByLabel(/max key lifetime/i)).toHaveValue("365d");
  await expect(page.getByLabel(/spend timezone/i)).toHaveValue("UTC");
  await expect(page.getByTestId("soft-budget-list")).toContainText("50%");
  await expect(page.getByTestId("soft-budget-list")).toContainText("80%");
  await expect(page.getByTestId("soft-budget-list")).toContainText("100%");
  await expect(page.getByTestId("update-status-banner")).toContainText(/disabled/i);

  // Inline validation prevents invalid TTL > max lifetime and invalid proxy entries.
  const ttlInput = page.getByLabel(/default key ttl/i);
  await ttlInput.fill("400d");
  await page.getByRole("button", { name: /save settings/i }).click();
  await expect(page.getByText(/exceed max key lifetime/i)).toBeVisible();

  await page.getByLabel(/add proxy listener trusted address/i).fill("proxy.internal");
  await page.getByRole("button", { name: /add to proxy listener/i }).click();
  await expect(page.getByText(/not an IP address or CIDR/i)).toBeVisible();

  // Edit install & runtime settings.
  await page.getByRole("switch", { name: /expose client addresses/i }).click();
  await page.getByLabel(/learning period/i).fill("3d");
  await ttlInput.fill("30d");
  await page.getByLabel(/max key lifetime/i).fill("180d");

  const tzInput = page.getByLabel(/spend timezone/i);
  await tzInput.fill("berlin");
  await page.getByRole("option", { name: "Europe/Berlin" }).click();
  await expect(tzInput).toHaveValue("Europe/Berlin");

  await page.getByRole("button", { name: /remove 100% threshold/i }).click();
  await page.getByLabel(/add soft budget threshold/i).fill("75");
  await page.getByRole("button", { name: /add threshold/i }).click();

  await page.getByLabel(/data retention/i).click();
  await page.getByRole("option", { name: /keep everything/i }).click();

  await page.getByRole("switch", { name: /check for new releases/i }).click();

  await page.getByLabel(/add proxy listener trusted address/i).fill("10.0.0.5/24");
  await page.getByRole("button", { name: /add to proxy listener/i }).click();
  await expect(page.getByTestId("trusted-proxies-list")).toContainText("10.0.0.0/24");

  await page.getByLabel(/add dashboard trusted address/i).fill("127.0.0.1");
  await page.getByRole("button", { name: /add to dashboard/i }).click();
  await expect(page.getByTestId("dashboard-trusted-proxies-list")).toContainText("127.0.0.1");

  await page.getByRole("button", { name: /save settings/i }).click();
  const savedAlert = page.getByTestId("settings-saved-alert");
  await expect(savedAlert).toBeVisible();
  await expect(savedAlert).toContainText(/restart/i);

  // Restart kman serve and reload page to verify SQLite persistence and live runtime state.
  await kman.restart();
  await page.reload();

  await expect(page.getByRole("switch", { name: /expose client addresses/i })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(page.getByLabel(/learning period/i)).toHaveValue("3d");
  await expect(page.getByLabel(/default key ttl/i)).toHaveValue("30d");
  await expect(page.getByLabel(/max key lifetime/i)).toHaveValue("180d");
  await expect(page.getByLabel(/spend timezone/i)).toHaveValue("Europe/Berlin");
  await expect(page.getByTestId("soft-budget-list")).toContainText("50%");
  await expect(page.getByTestId("soft-budget-list")).toContainText("75%");
  await expect(page.getByTestId("soft-budget-list")).toContainText("80%");
  await expect(page.getByTestId("soft-budget-list")).not.toContainText("100%");
  await expect(page.getByLabel(/data retention/i)).toContainText(/keep everything/i);
  await expect(page.getByRole("switch", { name: /check for new releases/i })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  const updateBanner = page.getByTestId("update-status-banner");
  await expect(updateBanner).not.toContainText(/disabled/i);
  await expect(updateBanner).toContainText(
    /update checks enabled|update check error|up to date|newer release available/i,
  );
  await expect(page.getByTestId("trusted-proxies-list")).toContainText("10.0.0.0/24");
  await expect(page.getByTestId("dashboard-trusted-proxies-list")).toContainText("127.0.0.1");

  // Verify settings changes were recorded in the audit log.
  await page.getByRole("link", { name: "Audit Log" }).click();
  await expect(page.getByRole("heading", { name: "Audit Log", exact: true })).toBeVisible();
  await expect(page.locator("body")).toContainText("settings.set");
});

test("step-up admin tokens lifecycle: create show-once, rotate show-once, revoke, and last-token guard", async ({
  page,
  kman,
}) => {
  await completeInitialSetup(page, kman.setupURL!);

  await page.goto(`${kman.dashboardURL}/ui/settings/tokens`);
  await expect(page.getByRole("heading", { name: /create admin token/i })).toBeVisible();

  // Create initial "owner" token behind step-up confirmation.
  await page.getByLabel(/token name/i).fill("owner");
  await page.getByRole("button", { name: /create admin token/i }).click();

  const stepUpOverlay = page.getByTestId("step-up-overlay");
  await expect(stepUpOverlay).toBeVisible();
  await stepUpOverlay.getByLabel(/current password/i).fill(TEST_PASSWORD);
  await stepUpOverlay.getByRole("button", { name: /confirm and continue/i }).click();
  await expect(stepUpOverlay).toBeHidden();

  const ownerModal = page.getByTestId("show-once-secret-modal");
  await expect(ownerModal).toBeVisible();
  const ownerSecret =
    (await page.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
  expect(ownerSecret).toMatch(/^kma_/);
  await ownerModal.getByRole("button", { name: /done/i }).click();
  await expect(ownerModal).toBeHidden();
  expect(await whoamiStatus(kman, ownerSecret)).toEqual({ status: 200, actor: "owner" });

  const ownerRow = page.getByTestId("admin-token-row-owner");
  await expect(ownerRow).toContainText("Live");
  await expect(ownerRow.getByRole("button", { name: /revoke/i })).toBeDisabled();

  // Create second token within the active step-up window -> show-once modal.
  await page.getByLabel(/token name/i).fill("ci-deploy");
  await page.getByRole("button", { name: /create admin token/i }).click();

  const createModal = page.getByTestId("show-once-secret-modal");
  await expect(createModal).toBeVisible();
  const createdSecret =
    (await page.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
  expect(createdSecret).toMatch(/^kma_/);
  expect(
    await page.evaluate(() => JSON.stringify(localStorage)),
  ).not.toContain(createdSecret);
  expect(
    await page.evaluate(() => JSON.stringify(sessionStorage)),
  ).not.toContain(createdSecret);
  expect(page.url()).not.toContain(createdSecret);

  await createModal.getByRole("button", { name: /done/i }).click();
  await expect(createModal).toBeHidden();
  await expect(page.getByText(createdSecret)).toHaveCount(0);

  expect(await whoamiStatus(kman, createdSecret)).toEqual({ status: 200, actor: "ci-deploy" });

  // Rotate token -> show-once modal -> wipe on pagehide.
  const ciRow = page.getByTestId("admin-token-row-ci-deploy");
  await expect(ciRow).toContainText("Live");
  await ciRow.getByRole("button", { name: /rotate/i }).click();
  await page.getByRole("button", { name: /confirm rotate/i }).click();

  const rotateModal = page.getByTestId("show-once-secret-modal");
  await expect(rotateModal).toBeVisible();
  const rotatedSecret =
    (await page.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
  expect(rotatedSecret).toMatch(/^kma_/);
  expect(rotatedSecret).not.toBe(createdSecret);

  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  });
  await expect(rotateModal).toBeHidden();
  await expect(page.getByText(rotatedSecret)).toHaveCount(0);

  expect(await whoamiStatus(kman, createdSecret)).toEqual({ status: 401 });
  expect(await whoamiStatus(kman, rotatedSecret)).toEqual({ status: 200, actor: "ci-deploy" });

  // Revoke ci-deploy and confirm token stops working while owner returns to last-live guard.
  await ciRow.getByRole("button", { name: /revoke/i }).click();
  await page.getByRole("button", { name: /confirm revoke/i }).click();
  await expect(ciRow).toContainText("Revoked");
  await expect(ownerRow.getByRole("button", { name: /revoke/i })).toBeDisabled();

  expect(await whoamiStatus(kman, rotatedSecret)).toEqual({ status: 401 });
});

test("security & active sessions: individual revoke, password change revoking other sessions, and sign out everywhere", async ({
  page,
  browser,
  kman,
}) => {
  await completeInitialSetup(page, kman.setupURL!);

  // Sign in two more browser contexts (Session B standard, Session C 30-day remembered).
  const ctxB = await browser.newContext();
  const pageB = await ctxB.newPage();
  const guardB = await attachSecurityGuards(pageB, kman.dashboardURL);

  const ctxC = await browser.newContext();
  const pageC = await ctxC.newPage();
  const guardC = await attachSecurityGuards(pageC, kman.dashboardURL);

  try {
    await pageB.goto(`${kman.dashboardURL}/ui/login`);
    await pageB.getByLabel(/operator password/i).fill(TEST_PASSWORD);
    await pageB.getByRole("button", { name: /^sign in$/i }).click();
    await expect(pageB.getByRole("heading", { name: "Overview" })).toBeVisible();

    await pageC.goto(`${kman.dashboardURL}/ui/login`);
    await pageC.getByLabel(/operator password/i).fill(TEST_PASSWORD);
    await pageC.getByLabel(/stay signed in for 30 days/i).click();
    await pageC.getByRole("button", { name: /^sign in$/i }).click();
    await expect(pageC.getByRole("heading", { name: "Overview" })).toBeVisible();

    await page.goto(`${kman.dashboardURL}/ui/settings/security`);
    await expect(page.getByRole("heading", { name: /active dashboard sessions/i })).toBeVisible();

    const rows = page.locator("tbody tr[data-testid^='session-row-']");
    await expect(rows).toHaveCount(3);

    const currentRow = rows.filter({ hasText: "Current" });
    await expect(currentRow).toHaveCount(1);
    const rememberedRow = rows.filter({ hasText: "30-day" });
    await expect(rememberedRow).toHaveCount(1);

    // Identify and revoke Session B (the non-current, non-30-day session).
    const otherStandardRow = rows.filter({ hasNotText: "Current" }).filter({ hasNotText: "30-day" });
    await expect(otherStandardRow).toHaveCount(1);
    const rowBTestId = await otherStandardRow.getAttribute("data-testid");
    await otherStandardRow.getByRole("button", { name: /revoke/i }).click();
    await expect(page.getByTestId(rowBTestId!)).toHaveCount(0);
    await expect(rows).toHaveCount(2);

    const statusB = await pageB.evaluate(async () => {
      const res = await fetch("/ui/api/auth/sessions", { credentials: "same-origin" });
      return res.status;
    });
    expect(statusB).toBe(401);
    await guardB.assertClean();

    // Change operator password -> step-up -> revokes remaining other session (Session C).
    await page.getByLabel(/^current password$/i).fill(TEST_PASSWORD);
    await page.getByLabel(/^new password$/i).fill(ROTATED_PASSWORD);
    await page.getByLabel(/^confirm new password$/i).fill(ROTATED_PASSWORD);
    await page.getByRole("button", { name: /update operator password/i }).click();

    const stepUp = page.getByTestId("step-up-overlay");
    await expect(stepUp).toBeVisible();
    await stepUp.getByLabel(/current password/i).fill(TEST_PASSWORD);
    await stepUp.getByRole("button", { name: /confirm and continue/i }).click();
    await expect(stepUp).toBeHidden();

    await expect(page.getByTestId("password-updated-alert")).toBeVisible();
    await expect(rows).toHaveCount(1);
    await expect(currentRow).toContainText("Elevated");

    const statusC = await pageC.evaluate(async () => {
      const res = await fetch("/ui/api/auth/sessions", { credentials: "same-origin" });
      return res.status;
    });
    expect(statusC).toBe(401);
    await guardC.assertClean();

    // Sign out everywhere -> redirects cleanly to /ui/login without session-expired overlay.
    await expect(page.getByTestId("sse-status")).toHaveText(/Stream: live/);
    await page.getByRole("button", { name: /revoke all sessions/i }).click();
    await expect(page).toHaveURL(/\/ui\/login$/);
    await expect(page.getByRole("heading", { name: /sign in to dashboard/i })).toBeVisible();
    await expect(page.getByTestId("session-expired-overlay")).toHaveCount(0);

    // Sign back in with the rotated password.
    await page.getByLabel(/operator password/i).fill(ROTATED_PASSWORD);
    await page.getByRole("button", { name: /^sign in$/i }).click();
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  } finally {
    await ctxB.close();
    await ctxC.close();
  }
});
