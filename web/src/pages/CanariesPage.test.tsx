import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../auth/AuthProvider.tsx";
import { CanariesPage } from "./CanariesPage.tsx";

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

function renderCanaries(fetchFn: typeof fetch) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <AuthProvider fetchFn={fetchFn} disableSSE>
        <MemoryRouter initialEntries={["/canaries"]}>
          <Routes>
            <Route path="/canaries" element={<CanariesPage />} />
            <Route path="/incidents/:id" element={<div>Incident Page</div>} />
            <Route path="/settings" element={<div>Settings Page</div>} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

describe("CanariesPage", () => {
  it("lists armed, fired, and revoked canaries, shows planted when unnamed, respects expose_client_addresses, and links fired canary to incident", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/canaries") {
        return okJSON({
          proxy_url: "http://127.0.0.1:8080",
          canaries: [
            {
              id: "key_armed1",
              name: "ci-decoy",
              planted: "GitHub Actions secret",
              tags: ["ci", "team:sec"],
              state: "armed",
              ignore: ["198.51.100.0/24"],
              created_at: "2026-12-01T00:00:00Z",
              armed_at: "2026-12-01T00:00:00Z",
              fires: 0,
            },
            {
              id: "key_fired1",
              planted: "the deploy repo's .env",
              tags: ["prod"],
              state: "fired",
              ignore: [],
              created_at: "2026-12-01T00:00:00Z",
              armed_at: "2026-12-01T00:00:00Z",
              fired_at: "2026-12-02T10:00:00Z",
              last_fired_at: "2026-12-02T10:05:00Z",
              fires: 2,
              last_use: {
                address: "203.0.113.42",
                country: "DE",
                asn: 3320,
                as_org: "Deutsche Telekom",
                client: "curl/8",
              },
            },
            {
              id: "key_revoked1",
              name: "old-trap",
              planted: "legacy wiki page",
              tags: [],
              state: "revoked",
              ignore: [],
              created_at: "2026-11-20T00:00:00Z",
              armed_at: "2026-11-20T00:00:00Z",
              last_fired_at: "2026-11-21T08:00:00Z",
              fires: 1,
              last_use: {
                address_withheld: true,
                country: "US",
                client: "python-requests/2",
              },
            },
          ],
        });
      }
      if (url.startsWith("/ui/api/v1/incidents")) {
        return okJSON({
          more: false,
          incidents: [
            {
              id: 77,
              key_id: "key_fired1",
              planted: "the deploy repo's .env",
              state: "open",
              severity: "critical",
              rules: ["canary"],
              detection_count: 2,
              opened_at: "2026-12-02T10:00:00Z",
              last_fired_at: "2026-12-02T10:05:00Z",
            },
          ],
        });
      }
      return okJSON({}, 404);
    });

    renderCanaries(fetchFn as typeof fetch);

    // Unnamed fired canary displays its planted location prominently
    const firedRow = await screen.findByTestId("canary-row-key_fired1");
    expect(firedRow).toHaveTextContent("the deploy repo's .env");
    expect(firedRow).toHaveTextContent(/fired/i);
    expect(firedRow).toHaveTextContent("DE");
    expect(firedRow).toHaveTextContent("AS3320");
    expect(firedRow).toHaveTextContent("Deutsche Telekom");
    expect(firedRow).toHaveTextContent("curl/8");
    expect(firedRow).toHaveTextContent("203.0.113.42");
    expect(within(firedRow).getByRole("link", { name: /incident #77/i })).toHaveAttribute(
      "href",
      "/incidents/77",
    );

    // Armed canary displays name, planted, tags, ignore list
    const armedRow = screen.getByTestId("canary-row-key_armed1");
    expect(armedRow).toHaveTextContent("ci-decoy");
    expect(armedRow).toHaveTextContent("GitHub Actions secret");
    expect(armedRow).toHaveTextContent("team:sec");
    expect(armedRow).toHaveTextContent("198.51.100.0/24");
    expect(armedRow).toHaveTextContent(/armed/i);

    // Revoked canary with address_withheld respects withheld setting
    const revokedRow = screen.getByTestId("canary-row-key_revoked1");
    expect(revokedRow).toHaveTextContent("old-trap");
    expect(revokedRow).toHaveTextContent(/revoked/i);
    expect(revokedRow).toHaveTextContent(/address withheld/i);
    expect(within(revokedRow).getByRole("link", { name: /settings/i })).toHaveAttribute(
      "href",
      "/settings",
    );
  });

  it("creates a canary, validates invalid inputs, displays secret and snippet in ShowOnceSecretModal, and wipes on close and pagehide", async () => {
    const canaries: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/canaries" && (!init?.method || init.method === "GET")) {
        return okJSON({ proxy_url: "http://127.0.0.1:8080", canaries });
      }
      if (url.startsWith("/ui/api/v1/incidents")) {
        return okJSON({ more: false, incidents: [] });
      }
      if (url === "/ui/api/v1/canaries" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          name?: string;
          planted: string;
          tags?: string[];
          ignore?: string[];
          format?: string;
        };
        const created = {
          id: "key_new1",
          name: body.name,
          planted: body.planted,
          tags: body.tags ?? [],
          state: "armed",
          ignore: body.ignore ?? [],
          created_at: "2026-12-03T00:00:00Z",
          armed_at: "2026-12-03T00:00:00Z",
          fires: 0,
        };
        canaries.push(created);
        return okJSON(
          {
            canary: created,
            secret: "kmn_canary_secret_once_123",
            format: body.format ?? "env",
            snippet:
              "OPENAI_BASE_URL=http://127.0.0.1:8080/v1\nOPENAI_API_KEY=kmn_canary_secret_once_123\n",
          },
          201,
        );
      }
      return okJSON({}, 404);
    });

    const user = userEvent.setup();
    renderCanaries(fetchFn as typeof fetch);

    await user.click(await screen.findByRole("button", { name: /new canary/i }));
    const dialog = await screen.findByRole("dialog");

    // Submit empty planted -> inline validation error
    await user.click(within(dialog).getByRole("button", { name: /create canary/i }));
    expect(within(dialog).getByText(/say where the canary is planted/i)).toBeInTheDocument();

    // Enter invalid ignore CIDR -> inline error
    await user.type(within(dialog).getByLabelText(/where will you plant it/i), "staging .env file");
    await user.type(within(dialog).getByLabelText(/ignore list/i), "10.0.0.0/8");
    await user.click(within(dialog).getByRole("button", { name: /create canary/i }));
    expect(within(dialog).getByText(/too wide/i)).toBeInTheDocument();

    // Fix ignore list and submit
    const ignoreInput = within(dialog).getByLabelText(/ignore list/i);
    await user.clear(ignoreInput);
    await user.type(ignoreInput, "198.51.100.0/24");
    await user.type(within(dialog).getByLabelText(/^tags/i), "team:sec, prod");
    await user.click(within(dialog).getByRole("button", { name: /create canary/i }));

    const secretModal = await screen.findByTestId("show-once-secret-modal");
    expect(screen.getByTestId("show-once-secret-value")).toHaveTextContent(
      "kmn_canary_secret_once_123",
    );
    await user.click(within(secretModal).getByRole("tab", { name: "Env" }));
    expect(secretModal).toHaveTextContent("OPENAI_API_KEY=kmn_canary_secret_once_123");

    // pagehide wipes secret immediately
    fireEvent(window, new PageTransitionEvent("pagehide", { persisted: true }));
    await waitFor(() => {
      expect(screen.queryByTestId("show-once-secret-modal")).not.toBeInTheDocument();
    });
    expect(screen.queryByText(/kmn_canary_secret_once_123/)).not.toBeInTheDocument();
  });

  it("inspects and edits canary planted/tags/ignore and resets a fired canary", async () => {
    const canary = {
      id: "key_edit1",
      name: "wiki-trap",
      planted: "internal wiki",
      tags: ["docs"],
      state: "fired",
      ignore: ["192.0.2.0/24"],
      created_at: "2026-12-01T00:00:00Z",
      armed_at: "2026-12-01T00:00:00Z",
      fired_at: "2026-12-02T01:00:00Z",
      last_fired_at: "2026-12-02T01:00:00Z",
      fires: 1,
      last_use: { country: "GB", client: "curl/8" },
    };

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/canaries" && (!init?.method || init.method === "GET")) {
        return okJSON({ canaries: [{ ...canary }] });
      }
      if (url.startsWith("/ui/api/v1/incidents")) {
        return okJSON({
          more: false,
          incidents: [
            {
              id: 12,
              key_id: "key_edit1",
              state: "open",
              severity: "critical",
              rules: ["canary"],
              detection_count: 1,
              opened_at: "2026-12-02T01:00:00Z",
              last_fired_at: "2026-12-02T01:00:00Z",
            },
          ],
        });
      }
      if (url === "/ui/api/v1/canaries/key_edit1" && init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as {
          planted?: string;
          tags?: string[];
          ignore?: string[];
        };
        if (body.planted !== undefined) canary.planted = body.planted;
        if (body.tags !== undefined) canary.tags = body.tags;
        if (body.ignore !== undefined) canary.ignore = body.ignore;
        return okJSON({ ...canary });
      }
      if (url === "/ui/api/v1/canaries/key_edit1/reset" && init?.method === "POST") {
        canary.state = "armed";
        canary.armed_at = "2026-12-03T00:00:00Z";
        return okJSON({ ...canary });
      }
      return okJSON({}, 404);
    });

    const user = userEvent.setup();
    renderCanaries(fetchFn as typeof fetch);

    const row = await screen.findByTestId("canary-row-key_edit1");
    await user.click(within(row).getByRole("button", { name: /inspect \/ edit/i }));

    const dialog = await screen.findByRole("dialog");
    const plantedInput = within(dialog).getByLabelText(/planted location/i);
    await user.clear(plantedInput);
    await user.type(plantedInput, "handbook secret page");

    const tagsInput = within(dialog).getByLabelText(/^tags/i);
    await user.clear(tagsInput);
    await user.type(tagsInput, "docs, security");

    const ignoreInput = within(dialog).getByLabelText(/ignore list/i);
    await user.clear(ignoreInput);

    await user.click(within(dialog).getByRole("button", { name: /save changes/i }));
    await waitFor(() => {
      expect(within(dialog).getByText(/canary updated/i)).toBeVisible();
      expect(screen.getByTestId("canary-row-key_edit1")).toHaveTextContent("handbook secret page");
    });

    // Reset fired canary back to armed (open inspect dialog has Reset button)
    await user.click(within(dialog).getByRole("button", { name: /reset to armed/i }));
    const confirmBtn = await screen.findByRole("button", { name: /arm canary again/i });
    await user.click(confirmBtn);

    await waitFor(() => {
      expect(screen.getByTestId("canary-row-key_edit1")).toHaveTextContent(/armed/i);
    });
  });
});
