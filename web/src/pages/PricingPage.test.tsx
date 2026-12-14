import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeAll, describe, expect, it } from "vitest";
import { AuthProvider } from "../auth/AuthProvider.tsx";
import type { components } from "../api/types.ts";
import { PricingPage } from "./PricingPage.tsx";

type PriceOverride = components["schemas"]["PriceOverride"];
type PriceOverrideSet = components["schemas"]["PriceOverrideSet"];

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

interface MockBackendState {
  stale: boolean;
  overrides: PriceOverride[];
  unpricedCleared: boolean;
}

function createPricingFetch(state: MockBackendState) {
  const requests: Array<{ method: string; url: string; body?: unknown }> = [];

  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = (init?.method ?? "GET").toUpperCase();
    const parsedBody =
      typeof init?.body === "string" && init.body.length > 0
        ? (JSON.parse(init.body) as unknown)
        : undefined;
    requests.push({ method, url, body: parsedBody });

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
      return json({
        version: "0.4.0",
        commit: "abc123",
        built_at: "2026-12-13T00:00:00Z",
        proxy_url: "http://127.0.0.1:4000",
        dashboard_url: "http://kman.localhost:4001",
        key_source: "file",
        can_rekey_online: true,
        rekey_guidance: "",
        demo: false,
        unpriced_models: state.unpricedCleared
          ? []
          : [
              {
                model: "custom-unpriced-model",
                upstream: "mock-openai",
                preset: "openai",
                refused: 2,
                keys: [{ id: "k_capped_1", name: "billing-worker" }],
                last_seen: "2026-12-13T18:00:00Z",
              },
            ],
      });
    }

    if (url === "/ui/api/v1/upstreams") {
      return json({
        upstreams: [
          {
            id: "u_openai",
            name: "mock-openai",
            profile: "openai",
            preset: "openai",
            base_url: "http://127.0.0.1:9000/v1",
            host: "127.0.0.1",
            port: 9000,
            tls: false,
            path_allowlist: ["* /**"],
            price_multiplier_ppm: 1_000_000,
          },
        ],
      });
    }

    const statusObj = {
      generated_at: "2026-09-01T00:00:00Z",
      age_seconds: state.stale ? 75 * 86400 : 3 * 86400,
      age_days: state.stale ? 75 : 3,
      stale: state.stale,
      ...(state.stale ? { notice: "price data is 75 days old, upgrade kman" } : {}),
    };

    if (url === "/ui/api/v1/prices/status") {
      return json(statusObj);
    }

    if (url.startsWith("/ui/api/v1/prices")) {
      return json({
        status: statusObj,
        models: [
          {
            model: "gpt-4o-mini",
            mode: "chat",
            input_micro: 150_000,
            output_micro: 600_000,
            cached_micro: 75_000,
            max_output: 16384,
            context_window: 128000,
            reviewed: true,
          },
          {
            preset: "groq",
            model: "llama-3.3-70b-versatile",
            mode: "chat",
            input_micro: 590_000,
            output_micro: 790_000,
            max_output: 32768,
            context_window: 131072,
            reviewed: false,
          },
        ],
        overrides: state.overrides,
      });
    }

    if (url === "/ui/api/v1/price-overrides" && method === "PUT") {
      const body = parsedBody as PriceOverrideSet;
      const upstreamName = body.upstream || undefined;
      const next: PriceOverride = {
        ...(upstreamName ? { upstream: upstreamName, upstream_id: "u_openai" } : {}),
        model: body.model,
        input_micro: body.input_micro,
        output_micro: body.output_micro,
        max_output: body.max_output,
        ...(body.cached_micro !== undefined ? { cached_micro: body.cached_micro } : {}),
        actor: "operator",
        updated_at: "2026-12-13T18:10:00Z",
      };
      const idx = state.overrides.findIndex(
        (o) => (o.upstream ?? "") === (upstreamName ?? "") && o.model === body.model,
      );
      if (idx >= 0) {
        state.overrides[idx] = next;
      } else {
        state.overrides.push(next);
      }
      if (body.model === "custom-unpriced-model") {
        state.unpricedCleared = true;
      }
      return json(next);
    }

    if (url.startsWith("/ui/api/v1/price-overrides") && method === "DELETE") {
      const parsed = new URL(url, "http://localhost");
      const model = parsed.searchParams.get("model") ?? "";
      const upstream = parsed.searchParams.get("upstream") ?? "";
      const idx = state.overrides.findIndex(
        (o) =>
          o.model === model &&
          (o.upstream === upstream || o.upstream_id === upstream || (!o.upstream && !upstream)),
      );
      const removed = state.overrides.splice(idx, 1)[0];
      return json(removed);
    }

    if (url === "/ui/api/v1/price-overrides/import" && method === "POST") {
      const body = parsedBody as { overrides: PriceOverrideSet[] };
      if (body.overrides.some((o) => o.upstream === "missing-upstream")) {
        return json(
          { error: { code: "not_found", message: 'upstream "missing-upstream" not found' } },
          404,
        );
      }
      const added: PriceOverride[] = body.overrides.map((o) => ({
        ...(o.upstream ? { upstream: o.upstream, upstream_id: "u_openai" } : {}),
        model: o.model,
        input_micro: o.input_micro,
        output_micro: o.output_micro,
        max_output: o.max_output,
        actor: "operator",
        updated_at: "2026-12-13T18:15:00Z",
      }));
      for (const a of added) {
        const idx = state.overrides.findIndex(
          (o) => (o.upstream ?? "") === (a.upstream ?? "") && o.model === a.model,
        );
        if (idx >= 0) state.overrides[idx] = a;
        else state.overrides.push(a);
      }
      return json({
        changed: added.length,
        unchanged: 0,
        overrides: added,
      });
    }

    return json({ error: { code: "not_found", message: `Unhandled ${method} ${url}` } }, 404);
  };

  return { fetchFn, requests };
}

function renderPricingPage(fetchFn: typeof fetch) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <AuthProvider fetchFn={fetchFn} disableSSE={true}>
          <PricingPage />
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PricingPage", () => {
  it("shows staleness warning, unpriced banner with key link, and one-click Set Price pre-filling & saving override", async () => {
    const user = userEvent.setup({ delay: null });
    const state: MockBackendState = {
      stale: true,
      overrides: [],
      unpricedCleared: false,
    };
    const { fetchFn, requests } = createPricingFetch(state);
    renderPricingPage(fetchFn);

    expect(await screen.findByTestId("price-staleness-warning")).toHaveTextContent(
      "price data is 75 days old, upgrade kman",
    );
    const banner = await screen.findByTestId("unpriced-models-banner");
    expect(banner).toHaveTextContent("custom-unpriced-model");
    expect(banner).toHaveTextContent("mock-openai");
    expect(within(banner).getByRole("link", { name: "billing-worker" })).toHaveAttribute(
      "href",
      "/keys/k_capped_1",
    );

    await user.click(screen.getByTestId("unpriced-set-price-custom-unpriced-model"));
    const dialog = await screen.findByTestId("price-override-dialog");
    expect(within(dialog).getByTestId("override-model-input")).toHaveValue("custom-unpriced-model");

    await user.type(within(dialog).getByTestId("override-input-price"), "1.50");
    await user.type(within(dialog).getByTestId("override-output-price"), "6.00");
    await user.type(within(dialog).getByTestId("override-max-output"), "4096");
    await user.click(within(dialog).getByTestId("override-submit-button"));

    await waitFor(() => {
      expect(screen.queryByTestId("price-override-dialog")).not.toBeInTheDocument();
    });

    const putCall = requests.find(
      (r) => r.method === "PUT" && r.url === "/ui/api/v1/price-overrides",
    );
    expect(putCall?.body).toEqual({
      upstream: "mock-openai",
      model: "custom-unpriced-model",
      input_micro: 1_500_000,
      output_micro: 6_000_000,
      max_output: 4096,
    });

    await waitFor(() => {
      expect(screen.queryByTestId("unpriced-models-banner")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("overrides-table")).toHaveTextContent("custom-unpriced-model");
    expect(screen.getByTestId("overrides-table")).toHaveTextContent("$1.50");
  });

  it("supports searching built-in prices, editing and deleting overrides, and atomic bulk import", async () => {
    const user = userEvent.setup({ delay: null });
    const pasteValue = async (el: HTMLElement, value: string) => {
      await user.click(el);
      await user.clear(el);
      await user.paste(value);
    };
    const state: MockBackendState = {
      stale: false,
      overrides: [
        {
          model: "gpt-4o-mini",
          input_micro: 200_000,
          output_micro: 800_000,
          max_output: 16384,
          hides: ["global"],
          actor: "operator",
          updated_at: "2026-12-13T17:00:00Z",
        },
      ],
      unpricedCleared: true,
    };
    const { fetchFn } = createPricingFetch(state);
    renderPricingPage(fetchFn);

    expect(screen.queryByTestId("price-staleness-warning")).not.toBeInTheDocument();
    const builtinTable = await screen.findByTestId("builtin-prices-table");
    expect(builtinTable).toHaveTextContent("gpt-4o-mini");
    expect(builtinTable).toHaveTextContent("llama-3.3-70b-versatile");

    await pasteValue(screen.getByTestId("builtin-search-input"), "llama");
    expect(screen.getByTestId("builtin-prices-table")).toHaveTextContent("llama-3.3-70b-versatile");
    expect(screen.getByTestId("builtin-prices-table")).not.toHaveTextContent("gpt-4o-mini");

    // Edit existing install-wide override
    await user.click(screen.getByTestId("edit-override-install-gpt-4o-mini"));
    const dialog = await screen.findByTestId("price-override-dialog");
    await pasteValue(within(dialog).getByTestId("override-input-price"), "0.25");
    await user.click(within(dialog).getByTestId("override-submit-button"));

    await waitFor(() => {
      expect(screen.getByTestId("overrides-table")).toHaveTextContent("$0.25");
    });

    // Bulk import invalid feedback + server rejection + valid atomic CSV import
    await user.click(screen.getByTestId("open-bulk-import"));
    const importDialog = await screen.findByTestId("bulk-import-dialog");
    const textarea = within(importDialog).getByTestId("bulk-import-textarea");

    await pasteValue(textarea, "bad csv");
    expect(within(importDialog).getByTestId("bulk-import-validation-errors")).toBeInTheDocument();
    expect(within(importDialog).getByTestId("bulk-import-submit")).toBeDisabled();

    await pasteValue(
      textarea,
      "upstream,model,input_usd,output_usd,max_output\nmissing-upstream,test-m,1,2,1024",
    );
    expect(within(importDialog).getByTestId("bulk-import-preview")).toHaveTextContent("test-m");
    await user.click(within(importDialog).getByTestId("bulk-import-submit"));
    expect(await within(importDialog).findByTestId("bulk-import-server-error")).toHaveTextContent(
      "missing-upstream",
    );

    await pasteValue(
      textarea,
      "upstream,model,input_usd,output_usd,max_output\nmock-openai,imported-m,1.25,2.50,8192",
    );
    await user.click(within(importDialog).getByTestId("bulk-import-submit"));

    await waitFor(() => {
      expect(screen.queryByTestId("bulk-import-dialog")).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("overrides-table")).toHaveTextContent("imported-m");

    // Remove override
    await user.click(screen.getByTestId("remove-override-mock-openai-imported-m"));
    const removeDialog = await screen.findByTestId("remove-override-dialog");
    await user.click(within(removeDialog).getByTestId("confirm-remove-override"));
    await waitFor(() => {
      expect(screen.getByTestId("overrides-table")).not.toHaveTextContent("imported-m");
    });

    // Inline validation prevents invalid override submission
    await user.click(screen.getByTestId("open-set-override"));
    const validationDialog = await screen.findByTestId("price-override-dialog");
    await pasteValue(within(validationDialog).getByTestId("override-model-input"), "bad model");
    await pasteValue(within(validationDialog).getByTestId("override-input-price"), "-1");
    await pasteValue(within(validationDialog).getByTestId("override-output-price"), "2");
    await pasteValue(within(validationDialog).getByTestId("override-max-output"), "0");
    await user.click(within(validationDialog).getByTestId("override-submit-button"));

    expect(within(validationDialog).getByText(/whitespace/i)).toBeInTheDocument();
    expect(within(validationDialog).getByText(/non-negative/i)).toBeInTheDocument();
    expect(within(validationDialog).getByText(/at least 1/i)).toBeInTheDocument();
  });
});
