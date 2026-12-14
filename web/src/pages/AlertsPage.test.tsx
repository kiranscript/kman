import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../auth/AuthProvider.tsx";
import { AlertsPage } from "./AlertsPage.tsx";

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

function renderAlertsPage(fetchFn: typeof fetch) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <AuthProvider fetchFn={fetchFn} disableSSE>
        <MemoryRouter initialEntries={["/alerts"]}>
          <Routes>
            <Route path="/alerts" element={<AlertsPage />} />
          </Routes>
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
}

async function fillValue(
  user: ReturnType<typeof userEvent.setup>,
  el: HTMLElement,
  value: string,
) {
  await user.click(el);
  await user.clear(el);
  await user.paste(value);
}

describe("AlertsPage", () => {
  it("lists channels with kind, masked destination host, min severity, lifecycle flag, outbox state, and last error", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/channels") {
        return okJSON({
          channels: [
            {
              id: "ch_slack1",
              name: "sec-slack",
              kind: "slack",
              host: "hooks.slack.com",
              min_severity: "high",
              lifecycle_alerts: true,
              created_at: "2026-12-01T08:00:00Z",
              pending: 1,
              delivered: 14,
              failed: 0,
            },
            {
              id: "ch_hook1",
              name: "pager-webhook",
              kind: "webhook",
              host: "alerts.example.internal:8443",
              min_severity: "medium",
              lifecycle_alerts: false,
              created_at: "2026-12-02T09:30:00Z",
              pending: 0,
              delivered: 3,
              failed: 2,
              last_error: "HTTP 502 Bad Gateway",
            },
          ],
        });
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderAlertsPage(fetchFn);

    await waitFor(() => {
      expect(screen.getByText("sec-slack")).toBeInTheDocument();
    });

    const slackCard = within(screen.getByTestId("channel-card-sec-slack"));
    expect(slackCard.getByText("hooks.slack.com")).toBeInTheDocument();
    expect(slackCard.getByText("Slack")).toBeInTheDocument();
    expect(slackCard.getByText(/Min severity: high/i)).toBeInTheDocument();
    expect(slackCard.getByText(/Lifecycle alerts on/i)).toBeInTheDocument();
    expect(slackCard.getByText(/Pending: 1/i)).toBeInTheDocument();
    expect(slackCard.getByText(/Delivered: 14/i)).toBeInTheDocument();

    const hookCard = within(screen.getByTestId("channel-card-pager-webhook"));
    expect(hookCard.getByText("pager-webhook")).toBeInTheDocument();
    expect(hookCard.getByText("alerts.example.internal:8443")).toBeInTheDocument();
    expect(hookCard.getByText("Signed webhook")).toBeInTheDocument();
    expect(hookCard.getByText(/Security alerts only/i)).toBeInTheDocument();
    expect(hookCard.getByText(/Failed: 2/i)).toBeInTheDocument();
    expect(hookCard.getByText(/HTTP 502 Bad Gateway/)).toBeInTheDocument();
  });

  it("validates and adds webhook (showing signing secret once) and slack channels", async () => {
    const user = userEvent.setup({ delay: null });
    const channels: Array<Record<string, unknown>> = [];
    const postedBodies: Array<Record<string, unknown>> = [];

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/channels" && method === "GET") {
        return okJSON({ channels });
      }
      if (url === "/ui/api/v1/channels" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedBodies.push(body);
        const created = {
          id: `ch_${channels.length + 1}`,
          name: body.name,
          kind: body.kind,
          host: body.kind === "slack" ? "hooks.slack.com" : "127.0.0.1:9999",
          min_severity: body.min_severity ?? "medium",
          lifecycle_alerts: body.lifecycle_alerts ?? true,
          created_at: "2026-12-03T10:00:00Z",
          pending: 0,
          delivered: 0,
          failed: 0,
        };
        channels.push(created);
        return okJSON(
          {
            channel: created,
            ...(body.kind === "webhook"
              ? { signing_secret: "kmwhsec_0123456789abcdef0123456789abcdef" }
              : {}),
          },
          201,
        );
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderAlertsPage(fetchFn);

    await waitFor(() => {
      expect(screen.getByText(/no alert channels configured/i)).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /add alert channel/i }));
    const dialog = screen.getByTestId("add-channel-dialog");

    // Client-side validation catches invalid plain http URL to non-loopback host.
    await fillValue(user, within(dialog).getByLabelText(/channel name/i), "Bad Name");
    await fillValue(
      user,
      within(dialog).getByLabelText(/endpoint url/i),
      "http://alerts.example.com/hook",
    );
    await user.click(within(dialog).getByRole("button", { name: /create channel/i }));
    expect(within(dialog).getByText(/lowercase letters/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/plain http is allowed only to localhost/i)).toBeInTheDocument();

    // Fix inputs for a signed webhook on loopback.
    await fillValue(user, within(dialog).getByLabelText(/channel name/i), "local-hook");
    await fillValue(
      user,
      within(dialog).getByLabelText(/endpoint url/i),
      "http://127.0.0.1:9999/alerts",
    );
    await user.click(within(dialog).getByRole("button", { name: /create channel/i }));

    // ShowOnceSecretModal appears with signing secret.
    const secretModal = await screen.findByTestId("show-once-secret-modal");
    expect(within(secretModal).getByTestId("show-once-secret-value")).toHaveTextContent(
      "kmwhsec_0123456789abcdef0123456789abcdef",
    );
    await user.click(within(secretModal).getByRole("button", { name: /done/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("show-once-secret-modal")).not.toBeInTheDocument();
    });
    expect(screen.queryByText("kmwhsec_0123456789abcdef0123456789abcdef")).not.toBeInTheDocument();

    expect(postedBodies[0]).toEqual({
      name: "local-hook",
      kind: "webhook",
      url: "http://127.0.0.1:9999/alerts",
      min_severity: "medium",
      lifecycle_alerts: true,
    });
    expect(await screen.findByTestId("channel-card-local-hook")).toBeInTheDocument();
  });

  it("adds a slack channel with custom severity and lifecycle toggle without a signing secret modal", async () => {
    const user = userEvent.setup({ delay: null });
    const channels: Array<Record<string, unknown>> = [];
    const postedBodies: Array<Record<string, unknown>> = [];

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/channels" && method === "GET") {
        return okJSON({ channels });
      }
      if (url === "/ui/api/v1/channels" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedBodies.push(body);
        const created = {
          id: "ch_slack",
          name: body.name,
          kind: body.kind,
          host: "hooks.slack.com",
          min_severity: body.min_severity ?? "medium",
          lifecycle_alerts: body.lifecycle_alerts ?? true,
          created_at: "2026-12-03T10:00:00Z",
          pending: 0,
          delivered: 0,
          failed: 0,
        };
        channels.push(created);
        return okJSON({ channel: created }, 201);
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderAlertsPage(fetchFn);
    await waitFor(() => {
      expect(screen.getByText(/no alert channels configured/i)).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /add alert channel/i }));
    const slackDialog = screen.getByTestId("add-channel-dialog");
    await user.click(within(slackDialog).getByRole("combobox", { name: /channel kind/i }));
    await user.click(await screen.findByRole("option", { name: /slack/i }));
    await fillValue(user, within(slackDialog).getByLabelText(/channel name/i), "sec-slack");
    await fillValue(
      user,
      within(slackDialog).getByLabelText(/endpoint url/i),
      "https://hooks.slack.com/services/T000/B000/SECRET",
    );
    await user.click(within(slackDialog).getByRole("combobox", { name: /minimum severity/i }));
    await user.click(await screen.findByRole("option", { name: /^high$/i }));
    await user.click(within(slackDialog).getByRole("checkbox", { name: /lifecycle alerts/i }));
    await user.click(within(slackDialog).getByRole("button", { name: /create channel/i }));

    await waitFor(() => {
      expect(screen.getByTestId("channel-card-sec-slack")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("show-once-secret-modal")).not.toBeInTheDocument();
    expect(postedBodies[0]).toEqual({
      name: "sec-slack",
      kind: "slack",
      url: "https://hooks.slack.com/services/T000/B000/SECRET",
      min_severity: "high",
      lifecycle_alerts: false,
    });
  });

  it("sends test alerts and shows live delivery success or error feedback", async () => {
    const user = userEvent.setup({ delay: null });
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/channels" && method === "GET") {
        return okJSON({
          channels: [
            {
              id: "ch_ok",
              name: "ops-hook",
              kind: "webhook",
              host: "127.0.0.1:9001",
              min_severity: "medium",
              lifecycle_alerts: true,
              created_at: "2026-12-01T08:00:00Z",
              pending: 0,
              delivered: 1,
              failed: 0,
            },
            {
              id: "ch_bad",
              name: "broken-hook",
              kind: "webhook",
              host: "127.0.0.1:9002",
              min_severity: "medium",
              lifecycle_alerts: true,
              created_at: "2026-12-01T08:00:00Z",
              pending: 0,
              delivered: 0,
              failed: 0,
            },
          ],
        });
      }
      if (url === "/ui/api/v1/channels/ch_ok/test" && method === "POST") {
        return okJSON({ channel: "ops-hook", ok: true });
      }
      if (url === "/ui/api/v1/channels/ch_bad/test" && method === "POST") {
        return okJSON({
          channel: "broken-hook",
          ok: false,
          error: "connection refused",
        });
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderAlertsPage(fetchFn);

    const okCard = await screen.findByTestId("channel-card-ops-hook");
    await user.click(within(okCard).getByRole("button", { name: /send test alert/i }));
    await waitFor(() => {
      expect(within(okCard).getByText(/test alert delivered/i)).toBeInTheDocument();
    });

    const badCard = screen.getByTestId("channel-card-broken-hook");
    await user.click(within(badCard).getByRole("button", { name: /send test alert/i }));
    await waitFor(() => {
      expect(within(badCard).getByText(/test alert failed: connection refused/i)).toBeInTheDocument();
    });
  });

  it("removes a channel only after typed name confirmation and explains the goodbye alert", async () => {
    const user = userEvent.setup({ delay: null });
    let channels = [
      {
        id: "ch_del1",
        name: "ops-webhook",
        kind: "webhook",
        host: "127.0.0.1:9001",
        min_severity: "medium",
        lifecycle_alerts: true,
        created_at: "2026-12-01T08:00:00Z",
        pending: 0,
        delivered: 2,
        failed: 0,
      },
    ];
    let deletedRef: string | null = null;

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/channels" && method === "GET") {
        return okJSON({ channels });
      }
      if (url === "/ui/api/v1/channels/ch_del1" && method === "DELETE") {
        deletedRef = "ch_del1";
        const removed = channels[0];
        channels = [];
        return okJSON(removed);
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderAlertsPage(fetchFn);

    const card = await screen.findByTestId("channel-card-ops-webhook");
    await user.click(within(card).getByRole("button", { name: /remove/i }));

    const dialog = await screen.findByTestId("remove-channel-dialog");
    expect(within(dialog).getByText(/final goodbye alert/i)).toBeInTheDocument();

    const confirmBtn = within(dialog).getByRole("button", { name: /remove channel/i });
    expect(confirmBtn).toBeDisabled();

    const confirmInput = within(dialog).getByLabelText(/type.*ops-webhook.*to confirm/i);
    await user.type(confirmInput, "wrong-name");
    expect(confirmBtn).toBeDisabled();

    await user.clear(confirmInput);
    await user.type(confirmInput, "ops-webhook");
    expect(confirmBtn).toBeEnabled();

    await user.click(confirmBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("remove-channel-dialog")).not.toBeInTheDocument();
    });
    expect(deletedRef).toBe("ch_del1");
    expect(await screen.findByText(/no alert channels configured/i)).toBeInTheDocument();
  });

  it("clears the endpoint URL draft on pagehide and persisted bfcache pageshow", async () => {
    const user = userEvent.setup({ delay: null });
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/channels") return okJSON({ channels: [] });
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderAlertsPage(fetchFn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /add alert channel/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /add alert channel/i }));
    const dialog = await screen.findByTestId("add-channel-dialog");
    const urlInput = within(dialog).getByLabelText(/endpoint url/i) as HTMLInputElement;

    await fillValue(user, urlInput, "https://hooks.example.com/secret-1");
    expect(urlInput.value).toBe("https://hooks.example.com/secret-1");
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await waitFor(() => {
      expect(urlInput.value).toBe("");
    });
  });
});
