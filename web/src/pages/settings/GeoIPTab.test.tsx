import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../../auth/AuthProvider.tsx";
import { GeoIPTab } from "./GeoIPTab.tsx";

function createGeoIPFetch(opts: {
  getStatus: () => Record<string, unknown>;
  onUpdate?: (body: unknown) => Promise<Response> | Response;
}) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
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

    if (url === "/ui/api/system/status") {
      return json(opts.getStatus());
    }

    if (url === "/ui/api/system/geoip/update" && init?.method === "POST") {
      const parsed = init.body ? JSON.parse(String(init.body)) : {};
      if (opts.onUpdate) {
        return opts.onUpdate(parsed);
      }
    }

    return json({ error: { code: "not_found", message: `Unhandled ${url}` } }, 404);
  });
}

describe("GeoIPTab", () => {
  it("displays Country and ASN database status, paths, updated_at, age_days, and DB-IP Lite CC BY 4.0 attribution", async () => {
    const fetchFn = createGeoIPFetch({
      getStatus: () => ({
        version: "v0.4.0",
        commit: "abc123",
        built_at: "2026-12-14T00:00:00Z",
        proxy_url: "http://127.0.0.1:8080",
        dashboard_url: "http://kman.localhost:8081",
        key_source: "file",
        can_rekey_online: true,
        rekey_guidance: "",
        demo: false,
        geoip: {
          country: true,
          asn: false,
          country_path: "/var/lib/kman/geoip/dbip-country-lite.mmdb",
          updated_at: "2026-12-10T03:15:00Z",
          age_days: 4,
        },
        update: { enabled: false, available: false },
        unpriced_models: [],
      }),
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider fetchFn={fetchFn as typeof fetch} disableSSE>
          <GeoIPTab />
        </AuthProvider>
      </QueryClientProvider>,
    );

    const countryCard = await screen.findByTestId("geoip-country-status");
    expect(countryCard).toHaveTextContent(/loaded/i);
    expect(countryCard).toHaveTextContent("/var/lib/kman/geoip/dbip-country-lite.mmdb");

    const asnCard = screen.getByTestId("geoip-asn-status");
    expect(asnCard).toHaveTextContent(/not loaded/i);
    expect(asnCard).toHaveTextContent(/not configured|not downloaded/i);

    expect(screen.getByTestId("geoip-updated-at")).toHaveTextContent("2026-12-10");
    expect(screen.getByTestId("geoip-age-days")).toHaveTextContent("4 days");

    const attribution = screen.getByTestId("geoip-attribution");
    expect(attribution).toHaveTextContent(/DB-IP/i);
    expect(attribution).toHaveTextContent(/CC BY 4\.0/i);
  });

  it("downloads and hot-reloads DB-IP Lite databases on one click with loading state and error recovery", async () => {
    const user = userEvent.setup();
    let geoState = {
      country: false,
      asn: false,
      age_days: 0,
    } as Record<string, unknown>;

    let resolveUpdate!: (res: Response) => void;
    let shouldFailNext = true;

    const fetchFn = createGeoIPFetch({
      getStatus: () => ({
        version: "v0.4.0",
        commit: "abc123",
        built_at: "2026-12-14T00:00:00Z",
        proxy_url: "http://127.0.0.1:8080",
        dashboard_url: "http://kman.localhost:8081",
        key_source: "file",
        can_rekey_online: true,
        rekey_guidance: "",
        demo: false,
        geoip: geoState,
        update: { enabled: false, available: false },
        unpriced_models: [],
      }),
      onUpdate: async () => {
        if (shouldFailNext) {
          return new Response(
            JSON.stringify({
              error: { code: "internal", message: "download failed: upstream 503" },
            }),
            { status: 502, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Promise<Response>((resolve) => {
          resolveUpdate = resolve;
        });
      },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider fetchFn={fetchFn as typeof fetch} disableSSE>
          <GeoIPTab />
        </AuthProvider>
      </QueryClientProvider>,
    );

    const btn = await screen.findByRole("button", { name: /download \/ update db-ip lite/i });
    expect(screen.getByTestId("geoip-country-status")).toHaveTextContent(/not loaded/i);

    // 1. First attempt fails and displays error without corrupting existing status.
    await user.click(btn);
    expect(await screen.findByRole("alert")).toHaveTextContent(/upstream 503/i);
    expect(screen.getByTestId("geoip-country-status")).toHaveTextContent(/not loaded/i);

    // 2. Second attempt enters loading state, then resolves and immediately refreshes status.
    shouldFailNext = false;
    await user.click(btn);
    await waitFor(() => {
      expect(btn).toBeDisabled();
    });

    geoState = {
      country: true,
      asn: true,
      country_path: "/var/lib/kman/geoip/dbip-country-lite.mmdb",
      asn_path: "/var/lib/kman/geoip/dbip-asn-lite.mmdb",
      updated_at: "2026-12-14T06:00:00Z",
      age_days: 0,
    };
    resolveUpdate(
      new Response(JSON.stringify(geoState), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("geoip-country-status")).toHaveTextContent(/loaded/i);
    });
    expect(screen.getByTestId("geoip-asn-status")).toHaveTextContent(/loaded/i);
    expect(screen.getByTestId("geoip-asn-status")).toHaveTextContent(
      "/var/lib/kman/geoip/dbip-asn-lite.mmdb",
    );
    expect(screen.getByTestId("geoip-age-days")).toHaveTextContent("0 days");
    expect(screen.getByTestId("geoip-update-success")).toBeInTheDocument();
  });

  it("sends optional mirror URL override when provided", async () => {
    const user = userEvent.setup();
    const seenBodies: unknown[] = [];

    const fetchFn = createGeoIPFetch({
      getStatus: () => ({
        version: "v0.4.0",
        commit: "abc123",
        built_at: "2026-12-14T00:00:00Z",
        proxy_url: "http://127.0.0.1:8080",
        dashboard_url: "http://kman.localhost:8081",
        key_source: "file",
        can_rekey_online: true,
        rekey_guidance: "",
        demo: false,
        geoip: { country: false, asn: false, age_days: 0 },
        update: { enabled: false, available: false },
        unpriced_models: [],
      }),
      onUpdate: (body) => {
        seenBodies.push(body);
        return new Response(
          JSON.stringify({
            country: true,
            asn: true,
            country_path: "/var/lib/kman/geoip/dbip-country-lite.mmdb",
            asn_path: "/var/lib/kman/geoip/dbip-asn-lite.mmdb",
            updated_at: "2026-12-14T06:00:00Z",
            age_days: 0,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider fetchFn={fetchFn as typeof fetch} disableSSE>
          <GeoIPTab />
        </AuthProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("geoip-update-btn");
    await user.click(screen.getByText(/mirror url override/i));
    await user.type(
      screen.getByLabelText(/db-ip lite mirror base url/i),
      "  http://127.0.0.1:9000/free  ",
    );
    await user.click(screen.getByTestId("geoip-update-btn"));

    await waitFor(() => {
      expect(seenBodies).toEqual([{ source: "http://127.0.0.1:9000/free" }]);
    });
  });
});
