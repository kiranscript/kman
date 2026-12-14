import { expect, test, attachSecurityGuards } from "./fixtures.ts";

const TEST_PASSWORD = "correct-horse-battery-2026";
const ROTATED_PASSWORD = "rotated-horse-battery-2026";

test("first-run onboarding wizard, show-once secret clearing, and Recharts strict CSP", async ({
  page,
  kman,
}) => {
  expect(kman.setupURL).toBeTruthy();
  expect(kman.setupToken).toBeTruthy();

  // Visiting /ui/ before setup shows setup-required notice.
  await page.goto(`${kman.dashboardURL}/ui/`);
  await expect(page.getByText(/initial setup required/i)).toBeVisible();

  // Open one-time setup link and confirm reload does not consume token.
  await page.goto(kman.setupURL!);
  await expect(page.getByRole("heading", { name: /set operator password/i })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("heading", { name: /set operator password/i })).toBeVisible();

  // Step 1: Set operator password.
  await page.getByLabel(/^operator password$/i).fill(TEST_PASSWORD);
  await page.getByLabel(/^confirm password$/i).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: /save password & continue/i }).click();

  // Step 2: Connect first upstream & credential (also exercise Radix Select under strict CSP).
  await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
  await page.getByLabel(/^preset$/i).click();
  const presetListbox = page.getByRole("listbox");
  await expect(presetListbox).toBeVisible();
  const listboxBox = await presetListbox.boundingBox();
  const viewport = page.viewportSize();
  expect(listboxBox).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(listboxBox!.y).toBeGreaterThanOrEqual(0);
  expect(listboxBox!.y + listboxBox!.height).toBeLessThanOrEqual(viewport!.height);
  await page.getByRole("option", { name: "Anthropic (anthropic)" }).click();
  await page.getByLabel(/^preset$/i).click();
  await page.getByRole("option", { name: "Notion (notion)" }).click();
  await page.getByLabel(/^preset$/i).click();
  await page.getByRole("option", { name: "OpenAI (openai)" }).click();
  await page.getByLabel(/credential secret/i).fill("sk-upstream-provider-secret-999");
  await page.getByRole("button", { name: /connect upstream & continue/i }).click();

  // Step 3: Create first virtual key + verify show-once modal, SDK snippets, and close wipe.
  await expect(page.getByRole("heading", { name: /create first virtual key/i })).toBeVisible();
  await page.getByLabel(/virtual key name/i).fill("prod-app");
  await page.getByRole("button", { name: /create virtual key/i }).click();

  const keyModal = page.getByTestId("show-once-secret-modal");
  await expect(keyModal).toBeVisible();
  const revealedKey = (await page.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
  expect(revealedKey).toMatch(/^kmn_/);

  // Switch SDK snippet tabs (Radix Tabs under strict CSP).
  await keyModal.getByRole("tab", { name: "Python" }).click();
  await expect(keyModal.getByText(/from openai import OpenAI/)).toBeVisible();
  await keyModal.getByRole("tab", { name: "Node.js" }).click();
  await expect(keyModal.getByText(/import OpenAI from "openai"/)).toBeVisible();
  await keyModal.getByRole("tab", { name: "curl" }).click();
  await expect(keyModal.getByText(/Authorization: Bearer/)).toBeVisible();

  // Secret must never exist in localStorage, sessionStorage, or URL.
  expect(await page.evaluate(() => Object.keys(localStorage).length)).toBe(0);
  expect(await page.evaluate(() => Object.keys(sessionStorage).length)).toBe(0);
  expect(page.url()).not.toContain(revealedKey);

  // Closing modal wipes the show-once secret from DOM & state and advances to Step 4.
  await keyModal.getByRole("button", { name: /continue/i }).click();
  await expect(keyModal).toBeHidden();
  await expect(page.getByText(revealedKey)).toHaveCount(0);

  // Step 4: Add signed webhook alert channel and verify pagehide wipes signing secret.
  await expect(page.getByRole("heading", { name: /add an optional alert channel/i })).toBeVisible();
  await page.getByLabel(/webhook url/i).fill("http://127.0.0.1:9999/hooks/kman");
  await page.getByRole("button", { name: /save alert channel & finish/i }).click();

  const webhookModal = page.getByTestId("show-once-secret-modal");
  await expect(webhookModal).toBeVisible();
  const signingSecret =
    (await page.getByTestId("show-once-secret-value").textContent())?.trim() ?? "";
  expect(signingSecret).toMatch(/^kmwhsec_/);

  // Dispatch pagehide (bfcache / page departure) and confirm secret is immediately wiped.
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
  });
  await expect(webhookModal).toBeHidden();
  await expect(page.getByText(signingSecret)).toHaveCount(0);

  // Navigate to Overview and verify Recharts + Tooltip + Tailwind v4 + SSE + theme toggle with zero CSP violations.
  await page.goto(`${kman.dashboardURL}/ui/`);
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  const chartSvg = page.getByTestId("overview-spend-chart").locator("svg.recharts-surface");
  await expect(chartSvg).toBeVisible();
  await chartSvg.hover();
  await expect(page.getByTestId("sse-status")).toHaveText(/Stream: live/);

  await page.getByRole("button", { name: /switch to dark theme/i }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.getByRole("button", { name: /switch to light theme/i }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);

  // Verify Wave 4 sidebar navigation routes mount cleanly.
  await page.getByRole("link", { name: "Virtual Keys" }).click();
  await expect(page.getByRole("heading", { name: "Virtual Keys", exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Settings" }).click();
  await expect(page.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
});

test("password login, 30-day persistence across server restart, and login rate limiting", async ({
  page,
  context,
  kman,
}) => {
  // Complete setup first.
  await page.goto(kman.setupURL!);
  await page.getByLabel(/^operator password$/i).fill(TEST_PASSWORD);
  await page.getByLabel(/^confirm password$/i).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: /save password & continue/i }).click();
  await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
  await page.getByRole("button", { name: /skip setup wizard/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

  // Sign out to /ui/login.
  await page.getByRole("button", { name: /sign out/i }).click();
  await expect(page).toHaveURL(/\/ui\/login$/);

  // 3 wrong attempts (401), 4th triggers 429 rate-limit countdown.
  for (let i = 0; i < 3; i++) {
    await page.getByLabel(/operator password/i).fill("wrong-password-123");
    await page.getByRole("button", { name: /^sign in$/i }).click();
    await expect(page.getByTestId("login-error")).toBeVisible();
  }
  await page.getByLabel(/operator password/i).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page.getByTestId("rate-limit-countdown")).toBeVisible();

  // Wait out the 1s backoff window and sign in with 30-day remember enabled.
  await page.waitForTimeout(1200);
  await page.getByLabel(/operator password/i).fill(TEST_PASSWORD);
  await page.getByLabel(/stay signed in for 30 days/i).click();
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();

  const cookies = await context.cookies(kman.dashboardURL);
  const sessionCookie = cookies.find((c) => c.name === `kman_session_${kman.adminPort}`);
  expect(sessionCookie).toBeTruthy();
  const daysUntilExpiry = (sessionCookie!.expires * 1000 - Date.now()) / (24 * 3600 * 1000);
  expect(daysUntilExpiry).toBeGreaterThan(25);

  // Stop kman serve and start a fresh kman serve against the same config & data dir.
  await kman.restart();
  expect(kman.setupURL).toBeNull();

  await page.reload();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(page).not.toHaveURL(/\/ui\/login/);
});

test("inline session-expired and step-up overlays preserve form inputs", async ({
  page,
  browser,
  kman,
}) => {
  await page.goto(kman.setupURL!);
  await page.getByLabel(/^operator password$/i).fill(TEST_PASSWORD);
  await page.getByLabel(/^confirm password$/i).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: /save password & continue/i }).click();
  await expect(page.getByRole("heading", { name: /connect first upstream/i })).toBeVisible();
  await page.getByRole("button", { name: /skip setup wizard/i }).click();

  // Navigate to Settings -> Security & Sessions and fill unsaved password form inputs.
  await page.goto(`${kman.dashboardURL}/ui/settings/security`);
  await expect(page.getByRole("heading", { name: /change operator password/i })).toBeVisible();

  await page.getByLabel(/^current password$/i).fill(TEST_PASSWORD);
  await page.getByLabel(/^new password$/i).fill(ROTATED_PASSWORD);
  await page.getByLabel(/^confirm new password$/i).fill(ROTATED_PASSWORD);

  // Wait until SSE is connected so revocation triggers session_ended immediately.
  await expect(page.getByTestId("sse-status")).toHaveText(/Stream: live/);

  // Sign in from a second browser context and revoke all sessions.
  const secondCtx = await browser.newContext();
  const secondPage = await secondCtx.newPage();
  const secondGuard = await attachSecurityGuards(secondPage, kman.dashboardURL);
  try {
    await secondPage.goto(`${kman.dashboardURL}/ui/login`);
    await secondPage.getByLabel(/operator password/i).fill(TEST_PASSWORD);
    await secondPage.getByRole("button", { name: /^sign in$/i }).click();
    await expect(secondPage.getByRole("heading", { name: "Overview" })).toBeVisible();

    const revokeStatus = await secondPage.evaluate(async () => {
      const res = await fetch("/ui/api/auth/sessions/revoke-all", {
        method: "POST",
        credentials: "same-origin",
      });
      return res.status;
    });
    expect(revokeStatus).toBe(200);
    await secondGuard.assertClean();
  } finally {
    await secondCtx.close();
  }

  // Primary page opens inline session-expired overlay while preserving form inputs!
  const reauthOverlay = page.getByTestId("session-expired-overlay");
  await expect(reauthOverlay).toBeVisible();
  await expect(page.getByLabel(/^new password$/i)).toHaveValue(ROTATED_PASSWORD);

  await reauthOverlay.getByLabel(/operator password/i).fill(TEST_PASSWORD);
  await reauthOverlay.getByRole("button", { name: /sign in and continue/i }).click();
  await expect(reauthOverlay).toBeHidden();

  // Form inputs are still preserved! Submit password change -> triggers inline step-up overlay.
  await expect(page.getByLabel(/^current password$/i)).toHaveValue(TEST_PASSWORD);
  await expect(page.getByLabel(/^new password$/i)).toHaveValue(ROTATED_PASSWORD);
  await page.getByRole("button", { name: /update operator password/i }).click();

  const stepUpOverlay = page.getByTestId("step-up-overlay");
  await expect(stepUpOverlay).toBeVisible();
  await expect(page.getByLabel(/^new password$/i)).toHaveValue(ROTATED_PASSWORD);

  // Confirm step-up password -> overlay closes and original password change auto-retries and succeeds!
  await stepUpOverlay.getByLabel(/current password/i).fill(TEST_PASSWORD);
  await stepUpOverlay.getByRole("button", { name: /confirm and continue/i }).click();
  await expect(stepUpOverlay).toBeHidden();
  await expect(page.getByTestId("password-updated-alert")).toBeVisible();

  // Verify the rotated password works on fresh login.
  await page.getByRole("button", { name: /sign out/i }).click();
  await page.getByLabel(/operator password/i).fill(ROTATED_PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
});

test("loopback alias origin notice enforces kman.localhost isolation", async ({ page, kman }) => {
  await page.goto(`${kman.adminURL}/ui/`);
  await expect(page.getByRole("heading", { name: /open kman at its dashboard origin/i })).toBeVisible();
  await expect(page.getByRole("link", { name: `${kman.dashboardURL}/ui/` })).toBeVisible();
});
