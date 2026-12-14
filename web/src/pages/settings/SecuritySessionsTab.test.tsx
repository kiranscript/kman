import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../../auth/AuthProvider.tsx";
import { AuthOverlays } from "../../components/AuthOverlays.tsx";
import { SecuritySessionsTab } from "./SecuritySessionsTab.tsx";

function okJSON(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderSecurityTab(fetchFn: typeof fetch) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <AuthProvider fetchFn={fetchFn} disableSSE>
        <MemoryRouter initialEntries={["/settings/security"]}>
          <Routes>
            <Route path="/settings/security" element={<SecuritySessionsTab />} />
            <Route path="/login" element={<div data-testid="login-route">Login Page</div>} />
          </Routes>
          <AuthOverlays />
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe("SecuritySessionsTab", () => {
  it("renders active session table with client, IP, timestamps, badges, handles step-up password change, and individual session revoke", { timeout: 15_000 }, async () => {
    let elevated = false;
    const futureElevated = new Date(Date.now() + 5 * 60_000).toISOString();
    let sessions = [
      {
        id: "ds_current",
        created_at: "2026-12-13T10:00:00Z",
        last_used_at: "2026-12-14T05:00:00Z",
        idle_until: "2026-12-14T17:00:00Z",
        expires_at: "2026-12-20T10:00:00Z",
        remembered: false,
        client: "Chrome/131",
        client_ip: "127.0.0.1",
        current: true,
      },
      {
        id: "ds_other_1",
        created_at: "2026-12-12T08:00:00Z",
        last_used_at: "2026-12-13T18:00:00Z",
        idle_until: "2026-12-14T06:00:00Z",
        expires_at: "2027-01-11T08:00:00Z",
        remembered: true,
        elevated_until: futureElevated,
        client: "Firefox/133",
        client_ip: "198.51.100.12",
        current: false,
      },
      {
        id: "ds_other_2",
        created_at: "2026-12-11T08:00:00Z",
        last_used_at: "2026-12-12T18:00:00Z",
        idle_until: "2026-12-13T06:00:00Z",
        expires_at: "2026-12-18T08:00:00Z",
        remembered: false,
        client: "Safari/18",
        client_ip: "203.0.113.99",
        current: false,
      },
    ];

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "/ui/api/auth/status") {
        return okJSON({
          needs_setup: false,
          authenticated: true,
          session: sessions[0],
        });
      }

      if (url === "/ui/api/auth/sessions" && method === "GET") {
        return okJSON({ sessions: [...sessions] });
      }

      if (url.startsWith("/ui/api/auth/sessions/") && method === "DELETE") {
        const id = url.slice("/ui/api/auth/sessions/".length);
        const removed = sessions.find((s) => s.id === id);
        sessions = sessions.filter((s) => s.id !== id);
        return okJSON(removed ?? { id });
      }

      if (url === "/ui/api/auth/step-up" && method === "POST") {
        elevated = true;
        sessions[0] = { ...sessions[0]!, elevated_until: futureElevated } as typeof sessions[0];
        return okJSON({ session: sessions[0] });
      }

      if (url === "/ui/api/auth/password" && method === "POST") {
        if (!elevated) {
          return okJSON({ error: { code: "step_up_required", message: "step up" } }, 403);
        }
        // Password change revokes all other sessions.
        sessions = sessions.filter((s) => s.current);
        return okJSON({ ok: true });
      }

      return okJSON({ error: { code: "not_found", message: `unexpected ${method} ${url}` } }, 404);
    });

    const user = userEvent.setup();
    renderSecurityTab(fetchFn);

    // Sessions table displays reduced client, IP, badges, and actions.
    const currentRow = await screen.findByTestId("session-row-ds_current");
    expect(currentRow).toHaveTextContent("Chrome/131");
    expect(currentRow).toHaveTextContent("127.0.0.1");
    expect(currentRow).toHaveTextContent("Current");

    const otherRow1 = screen.getByTestId("session-row-ds_other_1");
    expect(otherRow1).toHaveTextContent("Firefox/133");
    expect(otherRow1).toHaveTextContent("198.51.100.12");
    expect(otherRow1).toHaveTextContent("30-day");
    expect(otherRow1).toHaveTextContent("Elevated");

    // Revoke ds_other_2 individually.
    const otherRow2 = screen.getByTestId("session-row-ds_other_2");
    await user.click(within(otherRow2).getByRole("button", { name: /revoke/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("session-row-ds_other_2")).toBeNull();
    });
    expect(screen.getByTestId("session-row-ds_other_1")).toBeVisible();

    // Change operator password -> triggers step-up -> revokes remaining other session ds_other_1.
    const curInput = screen.getByLabelText(/^current password$/i);
    await user.click(curInput);
    await user.paste("correct-horse-battery-2026");
    const newInput = screen.getByLabelText(/^new password$/i);
    await user.click(newInput);
    await user.paste("rotated-horse-battery-2026");
    const confirmInput = screen.getByLabelText(/^confirm new password$/i);
    await user.click(confirmInput);
    await user.paste("rotated-horse-battery-2026");
    await user.click(screen.getByRole("button", { name: /update operator password/i }));

    const stepUp = await screen.findByTestId("step-up-overlay");
    const stepUpInput = within(stepUp).getByLabelText(/current password/i);
    await user.click(stepUpInput);
    await user.paste("correct-horse-battery-2026");
    await user.click(within(stepUp).getByRole("button", { name: /confirm and continue/i }));

    await screen.findByTestId("password-updated-alert");
    await waitFor(() => {
      expect(screen.queryByTestId("session-row-ds_other_1")).toBeNull();
    });
    expect(screen.getByTestId("session-row-ds_current")).toBeVisible();
  });

  it("signs out everywhere and redirects to login", async () => {
    let revokeAllCalls = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/ui/api/auth/status") {
        return okJSON({
          needs_setup: false,
          authenticated: true,
          session: {
            id: "ds_current",
            created_at: "2026-12-13T10:00:00Z",
            last_used_at: "2026-12-14T05:00:00Z",
            idle_until: "2026-12-14T17:00:00Z",
            expires_at: "2026-12-20T10:00:00Z",
            remembered: false,
            client: "Chrome",
            client_ip: "127.0.0.1",
            current: true,
          },
        });
      }
      if (url === "/ui/api/auth/sessions" && method === "GET") {
        return okJSON({
          sessions: [
            {
              id: "ds_current",
              created_at: "2026-12-13T10:00:00Z",
              last_used_at: "2026-12-14T05:00:00Z",
              idle_until: "2026-12-14T17:00:00Z",
              expires_at: "2026-12-20T10:00:00Z",
              remembered: false,
              client: "Chrome",
              client_ip: "127.0.0.1",
              current: true,
            },
          ],
        });
      }
      if (url === "/ui/api/auth/sessions/revoke-all" && method === "POST") {
        revokeAllCalls++;
        return okJSON({ revoked: 1 });
      }
      return okJSON({}, 404);
    });

    const user = userEvent.setup();
    renderSecurityTab(fetchFn);

    await screen.findByTestId("session-row-ds_current");
    await user.click(screen.getByRole("button", { name: /revoke all sessions/i }));

    await waitFor(() => {
      expect(screen.getByTestId("login-route")).toBeVisible();
    });
    expect(revokeAllCalls).toBe(1);
  });

  it("validates password inputs locally and redirects if the current session is revoked", { timeout: 15_000 }, async () => {
    let deleteCurrentCalls = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/ui/api/auth/status") {
        return okJSON({
          needs_setup: false,
          authenticated: true,
          session: {
            id: "ds_current",
            created_at: "2026-12-13T10:00:00Z",
            last_used_at: "2026-12-14T05:00:00Z",
            idle_until: "2026-12-14T17:00:00Z",
            expires_at: "2026-12-20T10:00:00Z",
            remembered: false,
            client: "Chrome",
            client_ip: "127.0.0.1",
            current: true,
          },
        });
      }
      if (url === "/ui/api/auth/sessions" && method === "GET") {
        return okJSON({
          sessions: [
            {
              id: "ds_current",
              created_at: "2026-12-13T10:00:00Z",
              last_used_at: "2026-12-14T05:00:00Z",
              idle_until: "2026-12-14T17:00:00Z",
              expires_at: "2026-12-20T10:00:00Z",
              remembered: false,
              client: "Chrome",
              client_ip: "127.0.0.1",
              current: true,
            },
          ],
        });
      }
      if (url === "/ui/api/auth/sessions/ds_current" && method === "DELETE") {
        deleteCurrentCalls++;
        return okJSON({ id: "ds_current" });
      }
      return okJSON({}, 404);
    });

    const user = userEvent.setup();
    renderSecurityTab(fetchFn);

    // Mismatched passwords show inline error without calling /ui/api/auth/password.
    const curPw = screen.getByLabelText(/^current password$/i);
    await user.click(curPw);
    await user.paste("correct-horse-battery-2026");
    const newPw = screen.getByLabelText(/^new password$/i);
    await user.click(newPw);
    await user.paste("new-password-2026-alpha");
    const confPw = screen.getByLabelText(/^confirm new password$/i);
    await user.click(confPw);
    await user.paste("new-password-2026-beta");
    await user.click(screen.getByRole("button", { name: /update operator password/i }));
    expect(await screen.findByText(/new passwords do not match/i)).toBeVisible();

    const currentRow = await screen.findByTestId("session-row-ds_current");
    await user.click(within(currentRow).getByRole("button", { name: /revoke/i }));
    await waitFor(() => {
      expect(screen.getByTestId("login-route")).toBeVisible();
    });
    expect(deleteCurrentCalls).toBe(1);
  });
});
