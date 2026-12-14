import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../../auth/AuthProvider.tsx";
import { AuthOverlays } from "../../components/AuthOverlays.tsx";
import { AdminTokensTab } from "./AdminTokensTab.tsx";

function okJSON(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const baseSession = {
  id: "ds_1",
  created_at: "2026-12-01T00:00:00Z",
  last_used_at: "2026-12-01T00:00:00Z",
  idle_until: "2026-12-01T12:00:00Z",
  expires_at: "2026-12-08T00:00:00Z",
  remembered: false,
  client: "Chrome",
  client_ip: "127.0.0.1",
};

function renderAdminTokens(fetchFn: typeof fetch) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <AuthProvider fetchFn={fetchFn} disableSSE>
        <MemoryRouter>
          <AdminTokensTab />
          <AuthOverlays />
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe("AdminTokensTab", () => {
  it("lists tokens, enforces last-live-token protection, creates/rotates with step-up & show-once wipe, and revokes", { timeout: 15_000 }, async () => {
    let elevated = false;
    const tokens = [
      {
        name: "owner",
        created_at: "2026-12-01T00:00:00Z",
        last_used_at: "2026-12-02T01:00:00Z",
      },
      {
        name: "old-ci",
        created_at: "2026-11-15T00:00:00Z",
        revoked_at: "2026-11-20T00:00:00Z",
      },
    ] as Array<{
      name: string;
      created_at: string;
      last_used_at?: string;
      revoked_at?: string;
    }>;

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "/ui/api/auth/status") {
        return okJSON({
          needs_setup: false,
          authenticated: true,
          session: baseSession,
        });
      }

      if (url === "/ui/api/auth/step-up" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { password?: string };
        if (body.password !== "correct-horse-battery-2026") {
          return okJSON({ error: { code: "unauthorized", message: "invalid password" } }, 401);
        }
        elevated = true;
        return okJSON({
          session: { ...baseSession, elevated_until: "2026-12-14T01:00:00Z" },
        });
      }

      if (url === "/ui/api/v1/admin-tokens" && method === "GET") {
        return okJSON({ tokens: [...tokens] });
      }

      if (url === "/ui/api/v1/admin-tokens" && method === "POST") {
        if (!elevated) {
          return okJSON(
            {
              error: {
                code: "step_up_required",
                message: "step-up password confirmation is required for this action",
              },
            },
            403,
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
        const created = {
          name: body.name,
          created_at: "2026-12-14T00:00:00Z",
        };
        tokens.push(created);
        return okJSON({ token: created, secret: "kma_created_secret_123" }, 201);
      }

      if (url === "/ui/api/v1/admin-tokens/ci-deploy/rotate" && method === "POST") {
        if (!elevated) {
          return okJSON({ error: { code: "step_up_required", message: "step up" } }, 403);
        }
        const target = tokens.find((t) => t.name === "ci-deploy")!;
        return okJSON({ token: target, secret: "kma_rotated_secret_456" });
      }

      if (url === "/ui/api/v1/admin-tokens/ci-deploy/revoke" && method === "POST") {
        if (!elevated) {
          return okJSON({ error: { code: "step_up_required", message: "step up" } }, 403);
        }
        const target = tokens.find((t) => t.name === "ci-deploy")!;
        target.revoked_at = "2026-12-14T00:05:00Z";
        return okJSON(target);
      }

      return okJSON({ error: { code: "not_found", message: `unexpected ${method} ${url}` } }, 404);
    });

    const user = userEvent.setup();
    renderAdminTokens(fetchFn);

    // Wait for list to render.
    const ownerRow = await screen.findByTestId("admin-token-row-owner");
    expect(ownerRow).toHaveTextContent("Live");
    expect(within(ownerRow).getByRole("button", { name: /revoke/i })).toBeDisabled();

    const oldRow = screen.getByTestId("admin-token-row-old-ci");
    expect(oldRow).toHaveTextContent("Revoked");
    expect(within(oldRow).queryByRole("button", { name: /rotate/i })).toBeNull();

    // Validate bad token name inline without submitting.
    const nameInput = screen.getByLabelText(/token name/i);
    await user.type(nameInput, "Bad:Name");
    await user.click(screen.getByRole("button", { name: /create admin token/i }));
    expect(await screen.findByText(/1 to 63 of a-z/i)).toBeVisible();

    // Create valid token -> triggers step-up overlay -> confirms -> shows secret once!
    await user.clear(nameInput);
    await user.type(nameInput, "ci-deploy");
    await user.click(screen.getByRole("button", { name: /create admin token/i }));

    const stepUp = await screen.findByTestId("step-up-overlay");
    const stepUpInput = within(stepUp).getByLabelText(/current password/i);
    await user.click(stepUpInput);
    await user.paste("correct-horse-battery-2026");
    await user.click(within(stepUp).getByRole("button", { name: /confirm and continue/i }));

    const modal = await screen.findByTestId("show-once-secret-modal");
    expect(screen.getByTestId("show-once-secret-value")).toHaveTextContent("kma_created_secret_123");
    await user.click(within(modal).getByRole("button", { name: /done/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("show-once-secret-modal")).toBeNull();
    });
    expect(screen.queryByText("kma_created_secret_123")).toBeNull();

    // Now 2 live tokens exist, so revoke is enabled.
    const ciRow = await screen.findByTestId("admin-token-row-ci-deploy");
    expect(within(ownerRow).getByRole("button", { name: /revoke/i })).toBeEnabled();

    // Rotate ci-deploy -> confirm -> shows rotated secret -> wipe on pagehide.
    await user.click(within(ciRow).getByRole("button", { name: /rotate/i }));
    await user.click(screen.getByRole("button", { name: /confirm rotate/i }));
    await screen.findByTestId("show-once-secret-modal");
    expect(screen.getByTestId("show-once-secret-value")).toHaveTextContent("kma_rotated_secret_456");

    fireEvent(window, new Event("pagehide"));
    await waitFor(() => {
      expect(screen.queryByTestId("show-once-secret-modal")).toBeNull();
    });
    expect(screen.queryByText("kma_rotated_secret_456")).toBeNull();

    // Revoke ci-deploy -> confirm -> row becomes Revoked.
    await user.click(within(ciRow).getByRole("button", { name: /revoke/i }));
    await user.click(screen.getByRole("button", { name: /confirm revoke/i }));
    await waitFor(() => {
      expect(screen.getByTestId("admin-token-row-ci-deploy")).toHaveTextContent("Revoked");
    });
  });
});
