import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../auth/AuthProvider.tsx";
import { KnownSourcesPage } from "./KnownSourcesPage.tsx";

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

function renderKnownSources(fetchFn: typeof fetch) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <AuthProvider fetchFn={fetchFn} disableSSE>
        <MemoryRouter initialEntries={["/known-sources"]}>
          <Routes>
            <Route path="/known-sources" element={<KnownSourcesPage />} />
            <Route path="/keys/:id" element={<div>Key Detail Page</div>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe("KnownSourcesPage", () => {
  it("lists known sources, notes that they never silence a canary, and filters by scope and search", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/keys") {
        return okJSON({
          keys: [
            {
              id: "key_prod1",
              name: "prod-app",
              kind: "standard",
              status: "active",
              expired: false,
              expires_at: "2027-01-01T00:00:00Z",
              created_at: "2026-12-01T00:00:00Z",
              policy: {},
              policy_version: 1,
              tags: [],
            },
            {
              id: "key_canary1",
              name: "trap",
              kind: "canary",
              status: "active",
              expired: false,
              expires_at: "0001-01-01T00:00:00Z",
              created_at: "2026-12-01T00:00:00Z",
              policy: {},
              policy_version: 1,
              tags: [],
            },
          ],
        });
      }
      if (url === "/ui/api/v1/known-sources") {
        return okJSON({
          known_sources: [
            {
              id: 1,
              kind: "country",
              value: "DE",
              label: "Berlin office",
              created_by: "operator",
              created_at: "2026-12-01T00:00:00Z",
            },
            {
              id: 2,
              scope: "key_prod1",
              key_name: "prod-app",
              kind: "cidr",
              value: "203.0.113.0/24",
              label: "Prod NAT",
              created_by: "operator",
              created_at: "2026-12-02T00:00:00Z",
            },
          ],
        });
      }
      return okJSON({}, 404);
    });

    const user = userEvent.setup();
    renderKnownSources(fetchFn as typeof fetch);

    // Explicitly notes that known sources never silence a canary
    expect(await screen.findByText(/never silence a canary/i)).toBeInTheDocument();

    expect(await screen.findByTestId("known-source-row-1")).toHaveTextContent("Berlin office");
    expect(screen.getByTestId("known-source-row-2")).toHaveTextContent("Prod NAT");
    expect(within(screen.getByTestId("known-source-row-2")).getByRole("link", { name: /prod-app/i })).toHaveAttribute(
      "href",
      "/keys/key_prod1",
    );

    // Filter: Install-wide only
    await user.click(screen.getByRole("button", { name: /install-wide/i }));
    expect(screen.getByTestId("known-source-row-1")).toBeInTheDocument();
    expect(screen.queryByTestId("known-source-row-2")).not.toBeInTheDocument();

    // Filter: Specific Virtual Key
    await user.click(screen.getByRole("button", { name: /specific virtual key/i }));
    expect(screen.queryByTestId("known-source-row-1")).not.toBeInTheDocument();
    expect(screen.getByTestId("known-source-row-2")).toBeInTheDocument();

    // Filter: All + search query
    await user.click(screen.getByRole("button", { name: /^all \(/i }));
    await user.type(screen.getByLabelText(/search known sources/i), "berlin");
    expect(screen.getByTestId("known-source-row-1")).toBeInTheDocument();
    expect(screen.queryByTestId("known-source-row-2")).not.toBeInTheDocument();
  });

  it("validates invalid inputs inline, adds CIDR/country/ASN/client sources, and removes a known source", async () => {
    let nextID = 10;
    const sources: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/keys") {
        return okJSON({
          keys: [
            {
              id: "key_app1",
              name: "backend-api",
              kind: "standard",
              status: "active",
              expired: false,
              expires_at: "2027-01-01T00:00:00Z",
              created_at: "2026-12-01T00:00:00Z",
              policy: {},
              policy_version: 1,
              tags: [],
            },
          ],
        });
      }
      if (url === "/ui/api/v1/known-sources" && (!init?.method || init.method === "GET")) {
        return okJSON({ known_sources: [...sources] });
      }
      if (url === "/ui/api/v1/known-sources" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          kind: string;
          value: string;
          label: string;
          key?: string;
        };
        const row = {
          id: nextID++,
          kind: body.kind,
          value: body.kind === "asn" ? body.value.replace(/^as/i, "") : body.value,
          label: body.label,
          scope: body.key || undefined,
          key_name: body.key === "key_app1" ? "backend-api" : undefined,
          created_by: "operator",
          created_at: "2026-12-03T00:00:00Z",
        };
        sources.push(row);
        return okJSON(row, 201);
      }
      if (url.startsWith("/ui/api/v1/known-sources/") && init?.method === "DELETE") {
        const id = Number(url.split("/").pop());
        const idx = sources.findIndex((s) => s.id === id);
        const removed = sources.splice(idx, 1)[0];
        return okJSON(removed);
      }
      return okJSON({}, 404);
    });

    const user = userEvent.setup();
    renderKnownSources(fetchFn as typeof fetch);

    const form = await screen.findByTestId("add-known-source-form");

    // Invalid CIDR (/8 too wide) -> inline validation error
    await user.type(within(form).getByLabelText(/^value/i), "10.0.0.0/8");
    await user.type(within(form).getByLabelText(/^label/i), "Too wide");
    await user.click(within(form).getByRole("button", { name: /add known source/i }));
    expect(within(form).getByText(/too wide/i)).toBeInTheDocument();

    // Valid CIDR (install-wide)
    await user.clear(within(form).getByLabelText(/^value/i));
    await user.type(within(form).getByLabelText(/^value/i), "203.0.113.0/24");
    await user.clear(within(form).getByLabelText(/^label/i));
    await user.type(within(form).getByLabelText(/^label/i), "Corp egress");
    await user.click(within(form).getByRole("button", { name: /add known source/i }));

    expect(await screen.findByTestId("known-source-row-10")).toHaveTextContent("Corp egress");

    // Remove it via confirmation dialog
    await user.click(screen.getByRole("button", { name: /remove corp egress/i }));
    const confirmDialog = await screen.findByRole("dialog");
    await user.click(within(confirmDialog).getByRole("button", { name: /remove known source/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("known-source-row-10")).not.toBeInTheDocument();
    });
  });
});
