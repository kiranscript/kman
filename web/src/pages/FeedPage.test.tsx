import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../auth/AuthProvider.tsx";
import { FeedPage } from "./FeedPage.tsx";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readonly url: string;
  readyState = FakeEventSource.CONNECTING;
  closed = false;
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  private listeners = new Map<string, Array<(ev: MessageEvent) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, cb: (ev: MessageEvent) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, cb: (ev: MessageEvent) => void) {
    const arr = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      arr.filter((item) => item !== cb),
    );
  }

  emitOpen() {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.(new Event("open"));
  }

  emitEvent(type: string, data: unknown) {
    const payload = typeof data === "string" ? data : JSON.stringify(data);
    for (const cb of this.listeners.get(type) ?? []) {
      cb(new MessageEvent(type, { data: payload }));
    }
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
    this.closed = true;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface MockBackendOptions {
  exposeClientAddresses?: boolean;
  events?: unknown[];
  incidents?: unknown[];
  incidentDetails?: Record<number, unknown>;
}

function makeFetchMock(opts: MockBackendOptions = {}) {
  const calls: string[] = [];
  const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);

    if (url === "/ui/api/auth/status") {
      return jsonResponse({
        needs_setup: false,
        authenticated: true,
        session: {
          id: "ds_1",
          created_at: "2026-12-13T17:00:00Z",
          last_used_at: "2026-12-13T18:00:00Z",
          idle_until: "2026-12-14T06:00:00Z",
          expires_at: "2026-12-20T17:00:00Z",
          remembered: false,
          client: "vitest",
          client_ip: "127.0.0.1",
        },
      });
    }
    if (url === "/ui/api/v1/settings") {
      return jsonResponse({
        expose_client_addresses: Boolean(opts.exposeClientAddresses),
        learning_period_seconds: 604800,
        default_key_ttl_seconds: 7776000,
        max_key_lifetime_seconds: 31536000,
        retention: "default",
        soft_budget_defaults: [50, 80, 100],
        spend_timezone: "UTC",
        trusted_proxies: [],
        dashboard_trusted_proxies: [],
        update_check: false,
      });
    }
    if (url === "/ui/api/v1/keys") {
      return jsonResponse({
        keys: [
          {
            id: "kmn_app",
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
        ],
      });
    }
    if (url === "/ui/api/v1/canaries") {
      return jsonResponse({
        canaries: [
          {
            id: "kmn_canary",
            name: "honey-env",
            planted: ".env.prod",
            state: "fired",
            fires: 1,
            ignore: [],
            tags: [],
            armed_at: "2026-12-01T00:00:00Z",
            created_at: "2026-12-01T00:00:00Z",
          },
        ],
      });
    }
    if (url.startsWith("/ui/api/v1/incidents?")) {
      return jsonResponse({
        incidents: opts.incidents ?? [],
        more: false,
      });
    }
    const incDetailMatch = url.match(/^\/ui\/api\/v1\/incidents\/(\d+)$/);
    if (incDetailMatch) {
      const id = Number(incDetailMatch[1]);
      return jsonResponse(opts.incidentDetails?.[id] ?? {});
    }
    if (url.startsWith("/ui/api/v1/events")) {
      const parsed = new URL(url, "http://kman.localhost");
      const key = parsed.searchParams.get("key") ?? "";
      const kind = parsed.searchParams.get("kind") ?? "";
      const all = (opts.events ?? []) as Array<{
        key_id?: string;
        kind: string;
        client_address?: string;
        client_address_withheld?: boolean;
      }>;
      const filtered = all
        .filter((e) => (!key || e.key_id === key) && (!kind || e.kind === kind))
        .map((e) => {
          if (opts.exposeClientAddresses) return e;
          const { client_address: _drop, ...rest } = e;
          return e.client_address ? { ...rest, client_address_withheld: true } : rest;
        });
      return jsonResponse({
        events: filtered,
        more: false,
        client_addresses_withheld: !opts.exposeClientAddresses && all.some((e) => Boolean(e.client_address)),
        geoip: { asn: true, country: true },
      });
    }
    return jsonResponse({ error: { code: "not_found", message: `Unhandled URL: ${url}` } }, 404);
  });
  return { fetchFn, calls };
}

function renderFeedPage(opts: MockBackendOptions = {}) {
  const { fetchFn, calls } = makeFetchMock(opts);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  const view = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/feed"]}>
        <AuthProvider fetchFn={fetchFn as unknown as typeof fetch} disableSSE>
          <FeedPage />
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, fetchFn, calls };
}

describe("FeedPage", () => {
  const origEventSource = globalThis.EventSource;

  beforeEach(() => {
    FakeEventSource.instances = [];
    Object.defineProperty(globalThis, "EventSource", {
      configurable: true,
      writable: true,
      value: FakeEventSource,
    });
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

  afterEach(() => {
    Object.defineProperty(globalThis, "EventSource", {
      configurable: true,
      writable: true,
      value: origEventSource,
    });
  });

  it("streams live SSE requests, shows dropped counter banner, and supports pause/resume buffering", async () => {
    const user = userEvent.setup();
    renderFeedPage({
      events: [
        {
          id: 10,
          time: "2026-12-13T18:00:00.000Z",
          kind: "forwarded",
          key_id: "kmn_app",
          key_name: "prod-app",
          client: "openai-python/3",
          operation: "POST /v1/chat/completions",
          model: "gpt-4o-initial",
          status: 200,
        },
      ],
    });

    await waitFor(() => {
      expect(screen.getByText("gpt-4o-initial")).toBeInTheDocument();
    });
    expect(FakeEventSource.instances).toHaveLength(1);
    const stream = FakeEventSource.instances[0]!;
    expect(stream.url).toBe("/ui/api/stream?feed=1");

    act(() => {
      stream.emitOpen();
      stream.emitEvent("request", {
        time: "2026-12-13T18:00:01.000Z",
        kind: "forwarded",
        key_id: "kmn_app",
        key_name: "prod-app",
        client: "curl/8",
        operation: "POST /v1/chat/completions",
        model: "gpt-4o-live-1",
        status: 200,
      });
    });

    expect(screen.getByText("gpt-4o-live-1")).toBeInTheDocument();

    // Pause manually -> incoming live requests buffer without modifying table rows.
    await user.click(screen.getByTestId("feed-pause-toggle"));
    expect(screen.getByTestId("feed-pause-toggle")).toHaveTextContent(/resume/i);

    act(() => {
      stream.emitEvent("request", {
        time: "2026-12-13T18:00:02.000Z",
        kind: "forwarded",
        key_id: "kmn_app",
        key_name: "prod-app",
        operation: "POST /v1/chat/completions",
        model: "gpt-4o-paused",
        status: 200,
      });
      stream.emitEvent("dropped", { missed: 4 });
    });

    expect(screen.queryByText("gpt-4o-paused")).not.toBeInTheDocument();
    expect(screen.getByTestId("feed-paused-held")).toHaveTextContent("1 new while paused");
    expect(screen.getByTestId("feed-dropped-banner")).toHaveTextContent("4");

    // Resume -> buffered request appears at the top.
    await user.click(screen.getByTestId("feed-pause-toggle"));
    expect(screen.getByText("gpt-4o-paused")).toBeInTheDocument();
    const rows = screen.getAllByTestId("feed-row");
    expect(rows[0]).toHaveTextContent("gpt-4o-paused");
  });

  it("auto-pauses on hovered or selected rows and flushes once released", async () => {
    const user = userEvent.setup();
    renderFeedPage({
      events: [
        {
          id: 1,
          time: "2026-12-13T18:00:00.000Z",
          kind: "forwarded",
          key_id: "kmn_app",
          key_name: "prod-app",
          operation: "POST /v1/chat/completions",
          model: "row-one",
          status: 200,
        },
      ],
    });

    await waitFor(() => {
      expect(screen.getByText("row-one")).toBeInTheDocument();
    });
    const stream = FakeEventSource.instances[0]!;
    act(() => stream.emitOpen());

    const tbody = screen.getByTestId("feed-tbody");
    fireEvent.mouseEnter(tbody);

    act(() => {
      stream.emitEvent("request", {
        time: "2026-12-13T18:00:05.000Z",
        kind: "forwarded",
        key_id: "kmn_app",
        key_name: "prod-app",
        operation: "POST /v1/chat/completions",
        model: "held-under-hover",
        status: 200,
      });
    });

    expect(screen.queryByText("held-under-hover")).not.toBeInTheDocument();
    expect(screen.getByTestId("feed-buffered-pill")).toHaveTextContent("1 new");

    // Select the row before mouse leaves -> stays buffered while selected.
    await user.click(screen.getByTestId("feed-row"));
    fireEvent.mouseLeave(tbody);
    expect(screen.queryByText("held-under-hover")).not.toBeInTheDocument();

    // Deselect row -> flushes buffered row automatically.
    await user.click(screen.getByTestId("feed-row"));
    expect(screen.getByText("held-under-hover")).toBeInTheDocument();
  });

  it("badges canary hits, open-incident matches linking to /incidents/:id, refusals, and respects expose_client_addresses", async () => {
    const events = [
      {
        id: 3,
        time: "2026-12-13T18:02:00.000Z",
        kind: "refused",
        key_id: "kmn_canary",
        key_name: "honey-env",
        planted: ".env.prod",
        client_address: "203.0.113.5",
        operation: "POST /v1/chat/completions",
        model: "gpt-4o",
        status: 403,
        refusal_code: "key_disabled",
      },
      {
        id: 2,
        time: "2026-12-13T18:01:00.000Z",
        kind: "forwarded",
        key_id: "kmn_app",
        key_name: "prod-app",
        country: "RU",
        client_address: "203.0.113.9",
        operation: "POST /v1/chat/completions",
        model: "gpt-4o",
        status: 200,
      },
      {
        id: 1,
        time: "2026-12-13T18:00:00.000Z",
        kind: "refused",
        key_id: "kmn_app",
        key_name: "prod-app",
        operation: "POST /v1/chat/completions",
        model: "gpt-4o",
        status: 403,
        refusal_code: "model_not_allowed",
      },
    ];
    const incidents = [
      {
        id: 42,
        key_id: "kmn_app",
        key_name: "prod-app",
        opened_at: "2026-12-13T18:00:30.000Z",
        last_fired_at: "2026-12-13T18:01:00.000Z",
        detection_count: 1,
        rules: ["new_country"],
        severity: "high",
        state: "open",
      },
    ];
    const incidentDetails = {
      42: {
        ...incidents[0],
        actions: [],
        known_source_candidates: [],
        detections: [
          {
            id: 1,
            rule: "new_country",
            severity: "high",
            time: "2026-12-13T18:01:00.000Z",
            evidence: { country: "RU" },
          },
        ],
      },
    };

    // With expose_client_addresses OFF -> addresses are not rendered.
    const first = renderFeedPage({
      exposeClientAddresses: false,
      events,
      incidents,
      incidentDetails,
    });
    await waitFor(() => {
      expect(screen.getAllByTestId("feed-row")).toHaveLength(3);
    });
    expect(screen.queryByRole("columnheader", { name: /client address/i })).not.toBeInTheDocument();
    expect(screen.queryByText("203.0.113.9")).not.toBeInTheDocument();

    const rows = screen.getAllByTestId("feed-row");
    expect(within(rows[0]!).getByText(/canary hit/i)).toBeInTheDocument();
    const incLink = within(rows[1]!).getByRole("link", { name: /incident #42/i });
    expect(incLink).toHaveAttribute("href", "/incidents/42");
    expect(within(rows[2]!).getByText(/model_not_allowed/)).toBeInTheDocument();

    // Unmount and render with expose_client_addresses ON -> column and IPs appear.
    first.unmount();
    renderFeedPage({
      exposeClientAddresses: true,
      events,
      incidents,
      incidentDetails,
    });
    await waitFor(() => {
      expect(screen.getByRole("columnheader", { name: /client address/i })).toBeInTheDocument();
    });
    expect(screen.getByText("203.0.113.9")).toBeInTheDocument();
    expect(first.calls.some((u) => u.startsWith("/ui/api/v1/events"))).toBe(true);
  });

  it("filters by virtual key and outcome and updates SSE subscription parameters", async () => {
    const user = userEvent.setup();
    const { calls } = renderFeedPage({
      events: [
        {
          id: 1,
          time: "2026-12-13T18:00:00.000Z",
          kind: "forwarded",
          key_id: "kmn_app",
          key_name: "prod-app",
          model: "gpt-4o",
          status: 200,
        },
        {
          id: 2,
          time: "2026-12-13T18:00:01.000Z",
          kind: "refused",
          key_id: "kmn_canary",
          key_name: "honey-env",
          model: "gpt-4o",
          status: 403,
          refusal_code: "key_disabled",
        },
      ],
    });

    await waitFor(() => {
      expect(screen.getAllByTestId("feed-row")).toHaveLength(2);
    });

    await user.click(screen.getByLabelText(/virtual key/i));
    await user.click(screen.getByRole("option", { name: /honey-env/i }));

    await waitFor(() => {
      expect(
        calls.some((u) => u.includes("/ui/api/v1/events?") && u.includes("key=kmn_canary")),
      ).toBe(true);
    });
    expect(FakeEventSource.instances.at(-1)!.url).toContain("key_id=kmn_canary");

    await user.click(screen.getByLabelText(/outcome/i));
    await user.click(screen.getByRole("option", { name: /^refused$/i }));

    await waitFor(() => {
      expect(FakeEventSource.instances.at(-1)!.url).toContain("kind=refused");
    });
  });
});
