import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { AuthProvider } from "../auth/AuthProvider.tsx";
import type { components } from "../api/types.ts";
import { ExposurePage } from "./ExposurePage.tsx";

type Exposure = components["schemas"]["Exposure"];

function createExposureFetch(getState: () => Exposure) {
  const fetchFn: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    if (url === "/ui/api/auth/status") {
      return json({
        needs_setup: false,
        authenticated: true,
        session: {
          id: "ds_1",
          created_at: "2026-12-01T00:00:00Z",
          last_used_at: "2026-12-13T00:00:00Z",
          idle_until: "2026-12-14T00:00:00Z",
          expires_at: "2026-12-20T00:00:00Z",
          remembered: false,
          client: "vitest",
          client_ip: "127.0.0.1",
        },
      });
    }

    if (url === "/ui/api/v1/exposure") {
      return json(getState());
    }

    return json({ error: { code: "not_found", message: `Unhandled ${url}` } }, 404);
  };
  return fetchFn;
}

describe("ExposurePage", () => {
  it("lists all exposure rules grouped by key with zero CLI snippets and direct /keys/:id links", async () => {
    const user = userEvent.setup();
    const exposure: Exposure = {
      keys_checked: 4,
      findings: [
        {
          key_id: "k_open_1",
          name: "open-app",
          rule: "open_to_every_address",
          message:
            "Its policy has no allowed_cidrs and no allowed_countries, so anyone who holds it can use it from anywhere. Replace <network/bits> with the network it is used from.",
          fix: `kman key update open-app --policy '{"allowed_cidrs":["<network/bits>"]}'`,
        },
        {
          key_id: "k_open_1",
          name: "open-app",
          rule: "never_expires",
          message:
            "It never expires, and it is older than the maximum key lifetime, so it cannot be given an expiry. Revoke it and create a replacement with kman key create.",
          fix: "kman key revoke open-app",
        },
        {
          key_id: "k_stale_2",
          name: "old-batch",
          rule: "unused",
          last_used_at: "2026-11-01T12:00:00Z",
          message: "It was last used 2026-11-01, 42 days ago. Disable it, and enable it again if something needs it.",
          fix: "kman key disable old-batch",
        },
      ],
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AuthProvider fetchFn={createExposureFetch(() => exposure)} disableSSE={true}>
            <ExposurePage />
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("exposure-keys-checked")).toHaveTextContent("4");
    expect(screen.getByTestId("exposure-findings-count")).toHaveTextContent("3");
    expect(screen.getByTestId("exposure-affected-keys")).toHaveTextContent("2");

    // Zero CLI snippets anywhere in the rendered page
    expect(document.body.textContent).not.toMatch(/kman\s+key/i);
    expect(document.body.textContent).not.toContain("--policy");
    expect(document.body.textContent).not.toContain("--ttl");

    const openCard = screen.getByTestId("exposure-key-k_open_1");
    expect(openCard).toHaveTextContent("open-app");
    expect(within(openCard).getByText("Open to any address")).toBeInTheDocument();
    expect(within(openCard).getByText("Never expires (past max lifetime)")).toBeInTheDocument();
    const links = within(openCard).getAllByRole("link");
    expect(
      links.every((l) => /^\/keys\/k_open_1(#policy)?$/.test(l.getAttribute("href") ?? "")),
    ).toBe(true);
    expect(within(openCard).getByRole("link", { name: /revoke key/i })).toHaveAttribute(
      "href",
      "/keys/k_open_1",
    );

    const staleCard = screen.getByTestId("exposure-key-k_stale_2");
    expect(staleCard).toHaveTextContent("2026-11-01");
    expect(within(staleCard).getByRole("link", { name: /disable or revoke/i })).toHaveAttribute(
      "href",
      "/keys/k_stale_2",
    );

    // Rule filtering
    await user.click(screen.getByTestId("exposure-filter-unused"));
    expect(screen.queryByTestId("exposure-key-k_open_1")).not.toBeInTheDocument();
    expect(screen.getByTestId("exposure-key-k_stale_2")).toBeInTheDocument();

    await user.click(screen.getByTestId("exposure-filter-all"));
    await user.type(screen.getByTestId("exposure-search-input"), "open-app");
    expect(screen.getByTestId("exposure-key-k_open_1")).toBeInTheDocument();
    expect(screen.queryByTestId("exposure-key-k_stale_2")).not.toBeInTheDocument();
  });

  it("refreshes live on query invalidation when findings are resolved", async () => {
    let state: Exposure = {
      keys_checked: 2,
      findings: [
        {
          key_id: "k_open_1",
          name: "open-app",
          rule: "open_to_every_address",
          message: "Open to any address.",
          fix: "kman key update open-app --policy ...",
        },
      ],
    };

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AuthProvider fetchFn={createExposureFetch(() => state)} disableSSE={true}>
            <ExposurePage />
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("exposure-key-k_open_1")).toBeInTheDocument();

    // Simulate backend resolution + SSE invalidateQueries()
    state = { keys_checked: 2, findings: [] };
    await queryClient.invalidateQueries();

    await waitFor(() => {
      expect(screen.getByTestId("exposure-clean-state")).toBeInTheDocument();
    });
    expect(screen.getByTestId("exposure-findings-count")).toHaveTextContent("0");
  });
});
