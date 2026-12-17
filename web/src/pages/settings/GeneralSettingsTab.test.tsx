import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../../auth/AuthProvider.tsx";
import { GeneralSettingsTab } from "./GeneralSettingsTab.tsx";

beforeAll(() => {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = () => {};
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

function okJSON(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const sessionPayload = {
  needs_setup: false,
  authenticated: true,
  session: {
    id: "ds_1",
    created_at: "2026-12-01T00:00:00Z",
    last_used_at: "2026-12-01T00:00:00Z",
    idle_until: "2026-12-01T12:00:00Z",
    expires_at: "2026-12-08T00:00:00Z",
    remembered: false,
    client: "Chrome",
    client_ip: "127.0.0.1",
  },
};

const defaultSettings = {
  expose_client_addresses: false,
  learning_period_seconds: 604800,
  default_key_ttl_seconds: 7776000,
  max_key_lifetime_seconds: 31536000,
  spend_timezone: "UTC",
  soft_budget_defaults: [50, 80, 100],
  retention: "default",
  update_check: false,
  trusted_proxies: [],
  dashboard_trusted_proxies: [],
};

function renderGeneralSettings(
  fetchFn: typeof fetch,
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <AuthProvider fetchFn={fetchFn} disableSSE>
          <MemoryRouter>
            <GeneralSettingsTab />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("GeneralSettingsTab", () => {
  it("loads settings and update banner, searches IANA timezones, validates inline, and sends minimal PATCH", { timeout: 15_000 }, async () => {
    let settingsState = { ...defaultSettings };
    let updateState: Record<string, unknown> = { enabled: false, available: false };
    const patchPayloads: Array<Record<string, unknown>> = [];

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/settings" && method === "GET") {
        return okJSON(settingsState);
      }
      if (url === "/ui/api/v1/settings" && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchPayloads.push(body);
        settingsState = { ...settingsState, ...body };
        if (body.update_check === true) {
          updateState = {
            enabled: true,
            current: "v0.4.0",
            latest: "v0.4.1",
            available: true,
            url: "https://github.com/kiranscript/kman/releases/tag/v0.4.1",
            checked_at: "2026-12-14T00:00:00Z",
          };
        }
        return okJSON(settingsState);
      }
      if (url === "/ui/api/v1/update" && method === "GET") {
        return okJSON(updateState);
      }
      return okJSON({ error: { code: "not_found", message: `unexpected ${method} ${url}` } }, 404);
    });

    const user = userEvent.setup();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["system-status"], { version: "v0.4.0" });
    renderGeneralSettings(fetchFn, qc);

    // Wait for initial values to hydrate.
    await expect(screen.findByLabelText(/learning period/i)).resolves.toHaveValue("7d");
    expect(screen.getByLabelText(/default key ttl/i)).toHaveValue("90d");
    expect(screen.getByLabelText(/max key lifetime/i)).toHaveValue("365d");
    expect(screen.getByLabelText(/spend timezone/i)).toHaveValue("UTC");
    expect(screen.getByTestId("update-status-banner")).toHaveTextContent(/disabled/i);

    // Validation check: default TTL exceeding max lifetime blocks PATCH and shows inline error.
    const ttlInput = screen.getByLabelText(/default key ttl/i);
    await user.clear(ttlInput);
    await user.click(ttlInput);
    await user.paste("400d");
    await user.click(screen.getByRole("button", { name: /save settings/i }));
    expect(await screen.findByText(/exceed max key lifetime/i)).toBeVisible();
    expect(patchPayloads).toHaveLength(0);

    // Fix TTL to 30d and update learning period to 3d.
    await user.clear(ttlInput);
    await user.click(ttlInput);
    await user.paste("30d");
    const learnInput = screen.getByLabelText(/learning period/i);
    await user.clear(learnInput);
    await user.click(learnInput);
    await user.paste("3d");

    // Toggle expose_client_addresses and update_check.
    await user.click(screen.getByRole("switch", { name: /expose client addresses/i }));
    await user.click(screen.getByRole("switch", { name: /check for new releases/i }));

    // Searchable IANA spend_timezone combobox.
    const tzInput = screen.getByLabelText(/spend timezone/i);
    await user.clear(tzInput);
    await user.click(tzInput);
    await user.paste("berlin");
    const berlinOption = await screen.findByRole("option", { name: "Europe/Berlin" });
    await user.click(berlinOption);
    expect(tzInput).toHaveValue("Europe/Berlin");

    // Soft budget defaults: remove 100%, add 75%.
    await user.click(screen.getByRole("button", { name: /remove 100%/i }));
    const budgetInput = screen.getByLabelText(/add soft budget threshold/i);
    await user.click(budgetInput);
    await user.paste("75");
    await user.click(screen.getByRole("button", { name: /add threshold/i }));
    expect(screen.getByTestId("soft-budget-list")).toHaveTextContent("50%");
    expect(screen.getByTestId("soft-budget-list")).toHaveTextContent("75%");
    expect(screen.getByTestId("soft-budget-list")).toHaveTextContent("80%");

    // Retention select -> keep_everything.
    await user.click(screen.getByLabelText(/data retention/i));
    await user.click(await screen.findByRole("option", { name: /keep everything/i }));

    // Proxy trusted proxies: reject hostname inline, accept CIDR with canonical masking.
    const proxyInput = screen.getByLabelText(/add proxy listener trusted address/i);
    await user.click(proxyInput);
    await user.paste("proxy.internal");
    await user.click(screen.getByRole("button", { name: /add to proxy listener/i }));
    expect(await screen.findByText(/not an IP address or CIDR/i)).toBeVisible();

    await user.clear(proxyInput);
    await user.click(proxyInput);
    await user.paste("10.0.0.5/24");
    await user.click(screen.getByRole("button", { name: /add to proxy listener/i }));
    expect(screen.getByTestId("trusted-proxies-list")).toHaveTextContent("10.0.0.0/24");

    // Dashboard trusted proxies.
    const dashProxyInput = screen.getByLabelText(/add dashboard trusted address/i);
    await user.click(dashProxyInput);
    await user.paste("127.0.0.1");
    await user.click(screen.getByRole("button", { name: /add to dashboard/i }));
    expect(screen.getByTestId("dashboard-trusted-proxies-list")).toHaveTextContent("127.0.0.1");

    // Save changes -> sends minimal PATCH without untouched max_key_lifetime_seconds.
    await user.click(screen.getByRole("button", { name: /save settings/i }));

    await waitFor(() => {
      expect(patchPayloads).toHaveLength(1);
    });
    expect(patchPayloads[0]).toEqual({
      expose_client_addresses: true,
      learning_period_seconds: 3 * 86400,
      default_key_ttl_seconds: 30 * 86400,
      spend_timezone: "Europe/Berlin",
      soft_budget_defaults: [50, 75, 80],
      retention: "keep_everything",
      update_check: true,
      trusted_proxies: ["10.0.0.0/24"],
      dashboard_trusted_proxies: ["127.0.0.1"],
    });
    expect(patchPayloads[0]).not.toHaveProperty("max_key_lifetime_seconds");

    const savedAlert = await screen.findByTestId("settings-saved-alert");
    expect(savedAlert).toHaveTextContent(/saved/i);
    expect(savedAlert).toHaveTextContent(/restart/i);
    expect(qc.getQueryState(["system-status"])?.isInvalidated).toBe(true);

    const updateBanner = await screen.findByTestId("update-status-banner");
    await waitFor(() => {
      expect(updateBanner).toHaveTextContent(/v0\.4\.1/);
    });
    const link = within(updateBanner).getByRole("link", { name: /v0\.4\.1|view release/i });
    expect(link).toHaveAttribute("href", "https://github.com/kiranscript/kman/releases/tag/v0.4.1");
  });

  it("ignores unsafe non-http release URLs and renders update check error states safely", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/settings") {
        return okJSON({ ...defaultSettings, update_check: true });
      }
      if (url === "/ui/api/v1/update") {
        return okJSON({
          enabled: true,
          current: "v0.4.0",
          latest: "v0.4.1",
          available: true,
          url: "javascript:alert(1)",
          error: "dial tcp: lookup api.github.com: temporary failure",
        });
      }
      return okJSON({}, 404);
    });

    renderGeneralSettings(fetchFn);

    const banner = await screen.findByTestId("update-status-banner");
    await waitFor(() => {
      expect(banner).toHaveTextContent(/temporary failure/i);
    });
    expect(within(banner).queryByRole("link")).toBeNull();
  });
});
