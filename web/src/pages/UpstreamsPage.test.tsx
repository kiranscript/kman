import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../auth/AuthProvider.tsx";
import { AuthOverlays } from "../components/AuthOverlays.tsx";
import { UpstreamsPage } from "./UpstreamsPage.tsx";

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

function renderUpstreamsPage(fetchFn: typeof fetch) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <AuthProvider fetchFn={fetchFn} disableSSE>
        <MemoryRouter initialEntries={["/upstreams"]}>
          <Routes>
            <Route path="/upstreams" element={<UpstreamsPage />} />
            <Route path="/keys" element={<div>Keys Page</div>} />
          </Routes>
        </MemoryRouter>
        <AuthOverlays />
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

describe("UpstreamsPage", () => {
  it("lists preset and custom upstreams with full specs and credentials with dependent key counts", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/presets") {
        return okJSON({
          presets: [
            {
              name: "openai",
              title: "OpenAI",
              version: 2,
              profile: "openai",
              base_url: "https://api.openai.com/v1",
              host: "api.openai.com",
              port: 443,
              tls: true,
              path_allowlist: ["POST /v1/chat/completions"],
              auth: { style: "header", header: "Authorization: Bearer {key}" },
              sdk_env: "OPENAI_API_KEY",
              sdk_base_path: "/v1",
            },
          ],
        });
      }
      if (url === "/ui/api/v1/upstreams") {
        return okJSON({
          upstreams: [
            {
              id: "up_openai",
              name: "openai",
              preset: "openai",
              preset_version: 1,
              update_available: true,
              profile: "openai",
              host: "api.openai.com",
              port: 443,
              tls: true,
              path_allowlist: ["POST /v1/chat/completions", "GET /v1/models"],
              inject_usage: true,
              auth: { style: "header", header: "Authorization: Bearer {key}" },
              sdk_env: "OPENAI_API_KEY",
              sdk_base_path: "/v1",
              base_url: "http://127.0.0.1:8080/v1",
              price_multiplier_ppm: 1_000_000,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
              credentials: [
                {
                  id: "cr_main",
                  name: "openai-main",
                  upstream_id: "up_openai",
                  upstream: "openai",
                  last4: "wxyz",
                  created_at: "2026-12-01T00:00:00Z",
                  rotated_at: "2026-12-02T12:00:00Z",
                },
                {
                  id: "cr_short",
                  name: "openai-dev",
                  upstream_id: "up_openai",
                  upstream: "openai",
                  created_at: "2026-12-02T00:00:00Z",
                },
              ],
            },
            {
              id: "up_custom",
              name: "local-llm",
              profile: "generic",
              host: "127.0.0.1",
              port: 11434,
              tls: false,
              path_allowlist: ["* /**"],
              inject_usage: false,
              auth: { style: "basic", basic_username: "svc" },
              price_multiplier_ppm: 1_250_000,
              created_at: "2026-12-02T00:00:00Z",
              updated_at: "2026-12-02T00:00:00Z",
              credentials: [],
            },
          ],
        });
      }
      if (url === "/ui/api/v1/keys") {
        return okJSON({
          keys: [
            {
              id: "key_1",
              name: "app-1",
              kind: "standard",
              upstream_id: "up_openai",
              credential_id: "cr_main",
              status: "active",
              expired: false,
              tags: [],
              policy: {},
              policy_version: 1,
              expires_at: "2027-01-01T00:00:00Z",
              created_at: "2026-12-01T00:00:00Z",
            },
            {
              id: "key_2",
              name: "app-old",
              kind: "standard",
              upstream_id: "up_openai",
              credential_id: "cr_main",
              status: "revoked",
              expired: false,
              tags: [],
              policy: {},
              policy_version: 1,
              expires_at: "2027-01-01T00:00:00Z",
              created_at: "2026-12-01T00:00:00Z",
            },
          ],
        });
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);

    const openaiCard = await screen.findByTestId("upstream-card-openai");
    const openaiScope = within(openaiCard);
    expect(openaiScope.getByText(/Preset: openai v1/i)).toBeInTheDocument();
    expect(openaiScope.getByText(/Update available/i)).toBeInTheDocument();
    expect(openaiScope.getByText("https://api.openai.com/v1")).toBeInTheDocument();
    expect(openaiScope.getByText("http://127.0.0.1:8080/v1")).toBeInTheDocument();
    expect(openaiScope.getByText("POST /v1/chat/completions")).toBeInTheDocument();
    expect(openaiScope.getByText("GET /v1/models")).toBeInTheDocument();
    expect(openaiScope.getByText(/Authorization: Bearer \{key\}/)).toBeInTheDocument();
    expect(openaiScope.getByText(/×1 \(1,000,000 ppm\)/)).toBeInTheDocument();

    const credMain = openaiScope.getByTestId("credential-row-openai-main");
    expect(within(credMain).getByText(/••••wxyz/)).toBeInTheDocument();
    expect(within(credMain).getByText(/1 dependent key/i)).toBeInTheDocument();
    expect(within(credMain).queryByText(/Never rotated/i)).not.toBeInTheDocument();

    const credDev = openaiScope.getByTestId("credential-row-openai-dev");
    expect(within(credDev).getByText(/0 dependent keys/i)).toBeInTheDocument();
    expect(within(credDev).getByText(/Never rotated/i)).toBeInTheDocument();

    const customCard = screen.getByTestId("upstream-card-local-llm");
    const customScope = within(customCard);
    expect(customScope.getByText(/Custom upstream/i)).toBeInTheDocument();
    expect(customScope.getByText("http://127.0.0.1:11434")).toBeInTheDocument();
    expect(customScope.getByText(/Basic auth \(username: svc\)/i)).toBeInTheDocument();
    expect(customScope.getByText(/×1\.25 \(1,250,000 ppm\)/)).toBeInTheDocument();
  });

  it("creates an upstream from preset with an optional initial credential and creates a custom upstream without one", async () => {
    const user = userEvent.setup({ delay: null });
    const upstreams: Array<Record<string, unknown>> = [];
    const postedBodies: Array<Record<string, unknown>> = [];

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/presets") {
        return okJSON({
          presets: [
            {
              name: "openai",
              title: "OpenAI",
              version: 1,
              profile: "openai",
              base_url: "https://api.openai.com/v1",
              host: "api.openai.com",
              port: 443,
              tls: true,
              path_allowlist: ["POST /v1/chat/completions"],
              auth: { style: "header", header: "Authorization: Bearer {key}" },
              sdk_env: "OPENAI_API_KEY",
              sdk_base_path: "/v1",
            },
            {
              name: "anthropic",
              title: "Anthropic",
              version: 1,
              profile: "anthropic",
              base_url: "https://api.anthropic.com",
              host: "api.anthropic.com",
              port: 443,
              tls: true,
              path_allowlist: ["POST /v1/messages"],
              auth: { style: "header", header: "x-api-key: {key}" },
              sdk_env: "ANTHROPIC_API_KEY",
            },
          ],
        });
      }
      if (url === "/ui/api/v1/upstreams" && method === "GET") {
        return okJSON({ upstreams });
      }
      if (url === "/ui/api/v1/keys" && method === "GET") {
        return okJSON({ keys: [] });
      }
      if (url === "/ui/api/v1/upstreams" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedBodies.push(body);
        const createdCred = body.credential
          ? [
              {
                id: "cr_init1",
                name: (body.credential as { name?: string }).name || body.name,
                upstream_id: `up_${upstreams.length + 1}`,
                upstream: body.name,
                last4: "6789",
                created_at: "2026-12-03T10:00:00Z",
              },
            ]
          : [];
        const created = {
          id: `up_${upstreams.length + 1}`,
          name: body.name ?? body.preset,
          preset: body.preset,
          preset_version: body.preset ? 1 : undefined,
          profile: body.profile ?? "anthropic",
          host: body.host ?? "api.anthropic.com",
          port: body.port ?? 443,
          tls: body.tls ?? true,
          path_allowlist: body.path_allowlist ?? ["POST /v1/messages"],
          inject_usage: body.inject_usage ?? false,
          auth: body.auth ?? { style: "header", header: "x-api-key: {key}" },
          price_multiplier_ppm: body.price_multiplier_ppm ?? 1_000_000,
          created_at: "2026-12-03T10:00:00Z",
          updated_at: "2026-12-03T10:00:00Z",
          credentials: createdCred,
        };
        upstreams.push(created);
        return okJSON(created, 201);
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);
    expect(await screen.findByText(/no upstreams configured yet/i)).toBeInTheDocument();

    // 1. Create from preset with initial credential.
    await user.click(screen.getByRole("button", { name: /add upstream/i }));
    const dialog = await screen.findByTestId("create-upstream-dialog");

    await user.click(within(dialog).getByRole("combobox", { name: /preset/i }));
    await user.click(await screen.findByRole("option", { name: /anthropic/i }));

    await fillValue(user, within(dialog).getByLabelText(/upstream name/i), "anthropic-prod");

    await user.click(within(dialog).getByRole("checkbox", { name: /add initial credential/i }));
    await fillValue(user, within(dialog).getByLabelText(/credential name/i), "anth-key");
    await fillValue(
      user,
      within(dialog).getByLabelText(/credential secret/i),
      "sk-ant-api03-0123456789abcdef-6789",
    );

    await user.click(within(dialog).getByRole("button", { name: /create upstream/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("create-upstream-dialog")).not.toBeInTheDocument();
    });

    expect(postedBodies[0]).toMatchObject({
      preset: "anthropic",
      name: "anthropic-prod",
      price_multiplier_ppm: 1_000_000,
      credential: {
        name: "anth-key",
        secret: "sk-ant-api03-0123456789abcdef-6789",
      },
    });
    expect(await screen.findByTestId("upstream-card-anthropic-prod")).toBeInTheDocument();
  });

  it("creates a custom upstream without an initial credential", async () => {
    const user = userEvent.setup({ delay: null });
    const upstreams: Array<Record<string, unknown>> = [];
    const postedBodies: Array<Record<string, unknown>> = [];

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/presets") return okJSON({ presets: [] });
      if (url === "/ui/api/v1/upstreams" && method === "GET") {
        return okJSON({ upstreams });
      }
      if (url === "/ui/api/v1/keys" && method === "GET") {
        return okJSON({ keys: [] });
      }
      if (url === "/ui/api/v1/upstreams" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedBodies.push(body);
        const created = {
          id: `up_${upstreams.length + 1}`,
          name: body.name,
          profile: body.profile ?? "generic",
          host: body.host,
          port: body.port,
          tls: body.tls,
          path_allowlist: body.path_allowlist,
          inject_usage: body.inject_usage ?? false,
          auth: body.auth,
          price_multiplier_ppm: body.price_multiplier_ppm ?? 1_000_000,
          created_at: "2026-12-03T10:00:00Z",
          updated_at: "2026-12-03T10:00:00Z",
          credentials: [],
        };
        upstreams.push(created);
        return okJSON(created, 201);
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);
    expect(await screen.findByText(/no upstreams configured yet/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /add upstream/i }));
    const customDialog = await screen.findByTestId("create-upstream-dialog");

    await fillValue(user, within(customDialog).getByLabelText(/upstream name/i), "local-vllm");
    await user.click(within(customDialog).getByRole("combobox", { name: /^profile$/i }));
    await user.click(await screen.findByRole("option", { name: /^openai$/i }));
    await fillValue(user, within(customDialog).getByLabelText(/^host$/i), "127.0.0.1");
    await user.click(within(customDialog).getByRole("checkbox", { name: /use tls/i }));
    await fillValue(user, within(customDialog).getByLabelText(/^port$/i), "8000");

    await fillValue(
      user,
      within(customDialog).getByLabelText(/path allowlist/i),
      "POST /v1/chat/completions",
    );

    await fillValue(user, within(customDialog).getByLabelText(/price multiplier/i), "1.1");

    await user.click(within(customDialog).getByRole("button", { name: /create upstream/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("create-upstream-dialog")).not.toBeInTheDocument();
    });

    expect(postedBodies[0]).toMatchObject({
      name: "local-vllm",
      profile: "openai",
      host: "127.0.0.1",
      port: 8000,
      tls: false,
      path_allowlist: ["POST /v1/chat/completions"],
      price_multiplier_ppm: 1_100_000,
    });
    expect(postedBodies[0]).not.toHaveProperty("credential");
    expect(await screen.findByTestId("upstream-card-local-vllm")).toBeInTheDocument();
  });

  it("shows explicit URL-redirect risk warning when editing endpoint and executes step-up retry on PATCH", async () => {
    const user = userEvent.setup({ delay: null });
    let elevated = false;
    let upstream = {
      id: "up_1",
      name: "openai",
      preset: "openai",
      preset_version: 1,
      profile: "openai",
      host: "api.openai.com",
      port: 443,
      tls: true,
      path_allowlist: ["POST /v1/chat/completions"],
      inject_usage: true,
      auth: { style: "header", header: "Authorization: Bearer {key}" },
      sdk_env: "OPENAI_API_KEY",
      sdk_base_path: "/v1",
      price_multiplier_ppm: 1_000_000,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      credentials: [],
    };
    let patchCalls = 0;

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/auth/step-up" && method === "POST") {
        elevated = true;
        return okJSON({
          session: { ...sessionPayload.session, elevated_until: "2099-01-01T00:00:00Z" },
        });
      }
      if (url === "/ui/api/v1/presets") return okJSON({ presets: [] });
      if (url === "/ui/api/v1/keys") return okJSON({ keys: [] });
      if (url === "/ui/api/v1/upstreams" && method === "GET") {
        return okJSON({ upstreams: [upstream] });
      }
      if (url === "/ui/api/v1/upstreams/up_1" && method === "PATCH") {
        patchCalls++;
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
        const patch = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        upstream = {
          ...upstream,
          host: (patch.host as string) ?? upstream.host,
          port: (patch.port as number) ?? upstream.port,
          tls: (patch.tls as boolean) ?? upstream.tls,
          price_multiplier_ppm:
            (patch.price_multiplier_ppm as number) ?? upstream.price_multiplier_ppm,
        };
        return okJSON(upstream);
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);
    const card = await screen.findByTestId("upstream-card-openai");

    await user.click(within(card).getByRole("button", { name: /^edit$/i }));
    const editDialog = await screen.findByTestId("edit-upstream-dialog");

    // Not shown initially before host/port/TLS/URL changes.
    expect(within(editDialog).queryByTestId("url-redirect-warning")).not.toBeInTheDocument();

    const hostInput = within(editDialog).getByLabelText(/^host$/i);
    await user.clear(hostInput);
    await user.type(hostInput, "proxy-gw.internal");

    // URL redirect warning appears immediately!
    const warning = within(editDialog).getByTestId("url-redirect-warning");
    expect(warning).toHaveTextContent(/redirect/i);

    await user.click(within(editDialog).getByRole("button", { name: /save changes/i }));

    // Step-up overlay opens cleanly; edit form remains preserved beneath it.
    const stepUp = await screen.findByTestId("step-up-overlay");
    await user.type(within(stepUp).getByLabelText(/current password/i), "correct-horse-battery-2026");
    await user.click(within(stepUp).getByRole("button", { name: /confirm and continue/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("step-up-overlay")).not.toBeInTheDocument();
      expect(screen.queryByTestId("edit-upstream-dialog")).not.toBeInTheDocument();
    });

    expect(patchCalls).toBe(2);
    expect(await within(card).findByText("https://proxy-gw.internal/v1")).toBeInTheDocument();
  });

  it("visualizes preset sync diff plan and applies sync with step-up confirmation", async () => {
    const user = userEvent.setup({ delay: null });
    let elevated = false;
    let upstream = {
      id: "up_sync",
      name: "openai",
      preset: "openai",
      preset_version: 1,
      update_available: true,
      profile: "openai",
      host: "custom-gw.internal",
      port: 443,
      tls: true,
      path_allowlist: ["POST /v1/chat/completions", "POST /v1/legacy"],
      inject_usage: true,
      auth: { style: "header", header: "Authorization: Bearer {key}" },
      sdk_env: "OPENAI_API_KEY",
      sdk_base_path: "/v1",
      price_multiplier_ppm: 1_000_000,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
      credentials: [],
    };
    let syncPostBody: Record<string, unknown> | null = null;

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/auth/step-up" && method === "POST") {
        elevated = true;
        return okJSON({
          session: { ...sessionPayload.session, elevated_until: "2099-01-01T00:00:00Z" },
        });
      }
      if (url === "/ui/api/v1/presets") return okJSON({ presets: [] });
      if (url === "/ui/api/v1/keys") return okJSON({ keys: [] });
      if (url === "/ui/api/v1/upstreams" && method === "GET") {
        return okJSON({ upstreams: [upstream] });
      }
      if (url === "/ui/api/v1/upstreams/up_sync/sync" && method === "GET") {
        return okJSON({
          upstream: "openai",
          preset: "openai",
          from_version: 1,
          to_version: 2,
          up_to_date: upstream.preset_version >= 2,
          generation: 7,
          changes:
            upstream.preset_version >= 2
              ? []
              : [
                  { field: "host", from: "custom-gw.internal", to: "api.openai.com" },
                  { field: "path_allowlist", to: "POST /v1/responses" },
                  { field: "path_allowlist", from: "POST /v1/legacy" },
                ],
        });
      }
      if (url === "/ui/api/v1/upstreams/up_sync/sync" && method === "POST") {
        if (!elevated) {
          return okJSON(
            { error: { code: "step_up_required", message: "step-up required" } },
            403,
          );
        }
        syncPostBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        upstream = {
          ...upstream,
          preset_version: 2,
          update_available: false,
          host: "api.openai.com",
          path_allowlist: ["POST /v1/chat/completions", "POST /v1/responses"],
        };
        return okJSON(upstream);
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);
    const card = await screen.findByTestId("upstream-card-openai");
    await user.click(within(card).getByRole("button", { name: /review & sync preset/i }));

    const syncDialog = await screen.findByTestId("preset-sync-dialog");
    expect(await within(syncDialog).findByText(/v1.*→.*v2/i)).toBeInTheDocument();
    expect(within(syncDialog).getByText(/- custom-gw\.internal/)).toBeInTheDocument();
    expect(within(syncDialog).getByText(/\+ api\.openai\.com/)).toBeInTheDocument();
    expect(within(syncDialog).getByText(/\+ POST \/v1\/responses/)).toBeInTheDocument();
    expect(within(syncDialog).getByText(/- POST \/v1\/legacy/)).toBeInTheDocument();

    await user.click(within(syncDialog).getByRole("button", { name: /apply preset sync/i }));
    const stepUp = await screen.findByTestId("step-up-overlay");
    await user.type(within(stepUp).getByLabelText(/current password/i), "correct-horse-battery-2026");
    await user.click(within(stepUp).getByRole("button", { name: /confirm and continue/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("preset-sync-dialog")).not.toBeInTheDocument();
    });

    expect(syncPostBody).toEqual({ to_version: 2, generation: 7 });
    expect(await within(card).findByText("https://api.openai.com/v1")).toBeInTheDocument();
    expect(within(card).queryByText(/Update available/i)).not.toBeInTheDocument();
  });

  it("requires step-up to remove an upstream and surfaces dependency conflict feedback cleanly", async () => {
    const user = userEvent.setup({ delay: null });
    let elevated = false;
    let hasKey = true;
    let upstreams = [
      {
        id: "up_del",
        name: "openai",
        preset: "openai",
        preset_version: 1,
        profile: "openai",
        host: "api.openai.com",
        port: 443,
        tls: true,
        path_allowlist: ["POST /v1/chat/completions"],
        inject_usage: true,
        auth: { style: "header", header: "Authorization: Bearer {key}" },
        price_multiplier_ppm: 1_000_000,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
        credentials: [
          {
            id: "cr_del",
            name: "openai-main",
            upstream_id: "up_del",
            upstream: "openai",
            last4: "1234",
            created_at: "2026-12-01T00:00:00Z",
          },
        ],
      },
    ];

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/auth/step-up" && method === "POST") {
        elevated = true;
        return okJSON({
          session: { ...sessionPayload.session, elevated_until: "2099-01-01T00:00:00Z" },
        });
      }
      if (url === "/ui/api/v1/presets") return okJSON({ presets: [] });
      if (url === "/ui/api/v1/keys") {
        return okJSON({
          keys: hasKey
            ? [
                {
                  id: "key_dep",
                  name: "app-1",
                  kind: "standard",
                  upstream_id: "up_del",
                  credential_id: "cr_del",
                  status: "active",
                  expired: false,
                  tags: [],
                  policy: {},
                  policy_version: 1,
                  expires_at: "2027-01-01T00:00:00Z",
                  created_at: "2026-12-01T00:00:00Z",
                },
              ]
            : [],
        });
      }
      if (url === "/ui/api/v1/upstreams" && method === "GET") {
        return okJSON({ upstreams });
      }
      if (url === "/ui/api/v1/upstreams/up_del" && method === "DELETE") {
        if (!elevated) {
          return okJSON(
            { error: { code: "step_up_required", message: "step-up required" } },
            403,
          );
        }
        if (hasKey) {
          return okJSON(
            {
              error: {
                code: "conflict",
                message:
                  "upstream openai cannot be deleted: 1 virtual keys depend on it (app-1). Revoke them first",
              },
            },
            409,
          );
        }
        const removed = upstreams[0];
        upstreams = [];
        return okJSON(removed);
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);
    const card = await screen.findByTestId("upstream-card-openai");

    // Click Remove on the upstream card (not credential row).
    const cardHeaderButtons = within(card).getAllByRole("button", { name: /^remove$/i });
    await user.click(cardHeaderButtons[0]!);

    const dialog = await screen.findByTestId("remove-upstream-dialog");
    expect(within(dialog).getByText(/1 dependent virtual key/i)).toBeInTheDocument();

    // First attempt triggers step-up then displays 409 dependency error cleanly.
    await user.click(within(dialog).getByRole("button", { name: /remove upstream/i }));
    const stepUp = await screen.findByTestId("step-up-overlay");
    await user.type(within(stepUp).getByLabelText(/current password/i), "correct-horse-battery-2026");
    await user.click(within(stepUp).getByRole("button", { name: /confirm and continue/i }));

    expect(
      await within(dialog).findByText(/1 virtual keys depend on it \(app-1\)/i),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: /virtual keys/i })).toHaveAttribute(
      "href",
      "/keys",
    );

    // Clear dependency and retry removal cleanly.
    hasKey = false;
    await user.click(within(dialog).getByRole("button", { name: /remove upstream/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("remove-upstream-dialog")).not.toBeInTheDocument();
    });
    expect(await screen.findByText(/no upstreams configured yet/i)).toBeInTheDocument();
  });

  it("validates and adds a new credential on an existing upstream", async () => {
    const user = userEvent.setup({ delay: null });
    const postedBodies: Array<Record<string, unknown>> = [];
    const upstreams = [
      {
        id: "up_openai",
        name: "openai",
        preset: "openai",
        preset_version: 1,
        profile: "openai",
        host: "api.openai.com",
        port: 443,
        tls: true,
        path_allowlist: ["POST /v1/chat/completions"],
        inject_usage: true,
        auth: { style: "header", header: "Authorization: Bearer {key}" },
        price_multiplier_ppm: 1_000_000,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
        credentials: [] as Array<Record<string, unknown>>,
      },
      {
        id: "up_basic",
        name: "basic-gw",
        profile: "generic",
        host: "127.0.0.1",
        port: 9000,
        tls: false,
        path_allowlist: ["* /**"],
        inject_usage: false,
        auth: { style: "basic" },
        price_multiplier_ppm: 1_000_000,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
        credentials: [] as Array<Record<string, unknown>>,
      },
    ];

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/presets") return okJSON({ presets: [] });
      if (url === "/ui/api/v1/keys") return okJSON({ keys: [] });
      if (url === "/ui/api/v1/upstreams" && method === "GET") {
        return okJSON({ upstreams });
      }
      if (url === "/ui/api/v1/credentials" && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedBodies.push(body);
        const created = {
          id: "cr_new1",
          name: String(body.name),
          upstream_id: "up_openai",
          upstream: "openai",
          last4: String(body.secret).slice(-4),
          created_at: "2026-12-03T10:00:00Z",
        };
        upstreams[0]!.credentials.push(created);
        return okJSON(created, 201);
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);

    // Check basic-auth validation first.
    const basicCard = await screen.findByTestId("upstream-card-basic-gw");
    await user.click(within(basicCard).getByRole("button", { name: /add credential/i }));
    const basicDialog = await screen.findByTestId("add-credential-dialog");
    await user.type(within(basicDialog).getByLabelText(/credential name/i), "svc-basic");
    await user.type(within(basicDialog).getByLabelText(/credential secret/i), "no-colon-here");
    await user.click(within(basicDialog).getByRole("button", { name: /save credential/i }));
    expect(within(basicDialog).getByText(/user:password/i)).toBeInTheDocument();
    await user.click(within(basicDialog).getByRole("button", { name: /cancel/i }));

    // Add valid credential to openai upstream.
    const openaiCard = screen.getByTestId("upstream-card-openai");
    await user.click(within(openaiCard).getByRole("button", { name: /add credential/i }));
    const dialog = await screen.findByTestId("add-credential-dialog");
    await user.type(within(dialog).getByLabelText(/credential name/i), "openai-backup");
    await user.click(within(dialog).getByLabelText(/credential secret/i));
    await user.paste("sk-backup-0123456789abcdef-9876");
    await user.click(within(dialog).getByRole("button", { name: /save credential/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("add-credential-dialog")).not.toBeInTheDocument();
    });
    expect(postedBodies).toEqual([
      {
        upstream: "up_openai",
        name: "openai-backup",
        secret: "sk-backup-0123456789abcdef-9876",
      },
    ]);
    const credRow = await within(openaiCard).findByTestId("credential-row-openai-backup");
    expect(within(credRow).getByText(/••••9876/)).toBeInTheDocument();
    expect(screen.queryByText("sk-backup-0123456789abcdef-9876")).not.toBeInTheDocument();
  });

  it("renames and replaces a credential secret with step-up confirmation while preserving form input", async () => {
    const user = userEvent.setup({ delay: null });
    let elevated = false;
    let patchCalls = 0;
    let patchBody: Record<string, unknown> | null = null;
    let cred = {
      id: "cr_main",
      name: "openai-main",
      upstream_id: "up_openai",
      upstream: "openai",
      last4: "1111",
      created_at: "2026-12-01T00:00:00Z",
    } as Record<string, unknown>;

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/auth/step-up" && method === "POST") {
        elevated = true;
        return okJSON({
          session: { ...sessionPayload.session, elevated_until: "2099-01-01T00:00:00Z" },
        });
      }
      if (url === "/ui/api/v1/presets") return okJSON({ presets: [] });
      if (url === "/ui/api/v1/keys") return okJSON({ keys: [] });
      if (url === "/ui/api/v1/upstreams" && method === "GET") {
        return okJSON({
          upstreams: [
            {
              id: "up_openai",
              name: "openai",
              profile: "openai",
              host: "api.openai.com",
              port: 443,
              tls: true,
              path_allowlist: ["POST /v1/chat/completions"],
              inject_usage: true,
              auth: { style: "header", header: "Authorization: Bearer {key}" },
              price_multiplier_ppm: 1_000_000,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
              credentials: [cred],
            },
          ],
        });
      }
      if (url === "/ui/api/v1/credentials/cr_main" && method === "PATCH") {
        patchCalls++;
        if (!elevated) {
          return okJSON(
            { error: { code: "step_up_required", message: "step-up required" } },
            403,
          );
        }
        patchBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        cred = {
          ...cred,
          name: (patchBody.name as string) ?? cred.name,
          last4: patchBody.secret ? String(patchBody.secret).slice(-4) : cred.last4,
          rotated_at: patchBody.secret ? "2026-12-04T12:00:00Z" : cred.rotated_at,
        };
        return okJSON(cred);
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);
    const credRow = await screen.findByTestId("credential-row-openai-main");
    await user.click(within(credRow).getByRole("button", { name: /rename \/ replace secret/i }));

    const dialog = await screen.findByTestId("edit-credential-dialog");
    // Unchanged submission displays guidance without calling backend.
    await user.click(within(dialog).getByRole("button", { name: /save changes/i }));
    expect(within(dialog).getByText(/enter a new name or a replacement secret/i)).toBeInTheDocument();
    expect(patchCalls).toBe(0);

    const nameInput = within(dialog).getByLabelText(/credential name/i);
    await user.clear(nameInput);
    await user.type(nameInput, "openai-primary");
    await user.click(within(dialog).getByLabelText(/replacement secret/i));
    await user.paste("sk-new-secret-0123456789-4321");

    await user.click(within(dialog).getByRole("button", { name: /save changes/i }));
    const stepUp = await screen.findByTestId("step-up-overlay");
    await user.type(within(stepUp).getByLabelText(/current password/i), "correct-horse-battery-2026");
    await user.click(within(stepUp).getByRole("button", { name: /confirm and continue/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("edit-credential-dialog")).not.toBeInTheDocument();
    });

    expect(patchCalls).toBe(2);
    expect(patchBody).toEqual({
      name: "openai-primary",
      secret: "sk-new-secret-0123456789-4321",
    });
    const updatedRow = await screen.findByTestId("credential-row-openai-primary");
    expect(within(updatedRow).getByText(/••••4321/)).toBeInTheDocument();
    expect(within(updatedRow).queryByText(/Never rotated/i)).not.toBeInTheDocument();
    expect(screen.queryByText("sk-new-secret-0123456789-4321")).not.toBeInTheDocument();
  });

  it("requires step-up to remove a credential and shows dependent key conflicts cleanly", async () => {
    const user = userEvent.setup({ delay: null });
    let elevated = false;
    let hasKey = true;
    let credentials = [
      {
        id: "cr_main",
        name: "openai-main",
        upstream_id: "up_openai",
        upstream: "openai",
        last4: "1111",
        created_at: "2026-12-01T00:00:00Z",
      },
    ];

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/auth/step-up" && method === "POST") {
        elevated = true;
        return okJSON({
          session: { ...sessionPayload.session, elevated_until: "2099-01-01T00:00:00Z" },
        });
      }
      if (url === "/ui/api/v1/presets") return okJSON({ presets: [] });
      if (url === "/ui/api/v1/keys") {
        return okJSON({
          keys: hasKey
            ? [
                {
                  id: "key_dep",
                  name: "app-1",
                  kind: "standard",
                  upstream_id: "up_openai",
                  credential_id: "cr_main",
                  status: "active",
                  expired: false,
                  tags: [],
                  policy: {},
                  policy_version: 1,
                  expires_at: "2027-01-01T00:00:00Z",
                  created_at: "2026-12-01T00:00:00Z",
                },
              ]
            : [],
        });
      }
      if (url === "/ui/api/v1/upstreams" && method === "GET") {
        return okJSON({
          upstreams: [
            {
              id: "up_openai",
              name: "openai",
              profile: "openai",
              host: "api.openai.com",
              port: 443,
              tls: true,
              path_allowlist: ["POST /v1/chat/completions"],
              inject_usage: true,
              auth: { style: "header", header: "Authorization: Bearer {key}" },
              price_multiplier_ppm: 1_000_000,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
              credentials,
            },
          ],
        });
      }
      if (url === "/ui/api/v1/credentials/cr_main" && method === "DELETE") {
        if (!elevated) {
          return okJSON(
            { error: { code: "step_up_required", message: "step-up required" } },
            403,
          );
        }
        if (hasKey) {
          return okJSON(
            {
              error: {
                code: "conflict",
                message:
                  "credential openai-main cannot be deleted: 1 virtual keys depend on it (app-1). Revoke them first",
              },
            },
            409,
          );
        }
        const removed = credentials[0];
        credentials = [];
        return okJSON(removed);
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);
    const credRow = await screen.findByTestId("credential-row-openai-main");
    await user.click(within(credRow).getByRole("button", { name: /^remove$/i }));

    const dialog = await screen.findByTestId("remove-credential-dialog");
    expect(within(dialog).getByText(/1 dependent virtual key/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/app-1/)).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: /remove credential/i }));
    const stepUp = await screen.findByTestId("step-up-overlay");
    await user.type(within(stepUp).getByLabelText(/current password/i), "correct-horse-battery-2026");
    await user.click(within(stepUp).getByRole("button", { name: /confirm and continue/i }));

    expect(
      await within(dialog).findByText(/1 virtual keys depend on it \(app-1\)/i),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: /virtual keys/i })).toHaveAttribute(
      "href",
      "/keys",
    );

    hasKey = false;
    await user.click(within(dialog).getByRole("button", { name: /remove credential/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("remove-credential-dialog")).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId("credential-row-openai-main")).not.toBeInTheDocument();
  });

  it("runs credential compromise with typed confirmation and displays all rotated virtual keys in ShowOnceSecretModal", async () => {
    const user = userEvent.setup({ delay: null });
    let compromiseBody: Record<string, unknown> | null = null;
    let cred = {
      id: "cr_main",
      name: "openai-main",
      upstream_id: "up_openai",
      upstream: "openai",
      last4: "1111",
      created_at: "2026-12-01T00:00:00Z",
    } as Record<string, unknown>;

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/presets") return okJSON({ presets: [] });
      if (url === "/ui/api/v1/keys") {
        return okJSON({
          keys: [
            {
              id: "key_web",
              name: "app-web",
              kind: "standard",
              upstream_id: "up_openai",
              credential_id: "cr_main",
              status: "active",
              expired: false,
              tags: [],
              policy: {},
              policy_version: 1,
              expires_at: "2027-01-01T00:00:00Z",
              created_at: "2026-12-01T00:00:00Z",
            },
            {
              id: "key_worker",
              name: "worker-batch",
              kind: "standard",
              upstream_id: "up_openai",
              credential_id: "cr_main",
              status: "disabled",
              expired: false,
              tags: [],
              policy: {},
              policy_version: 1,
              expires_at: "2027-01-01T00:00:00Z",
              created_at: "2026-12-01T00:00:00Z",
            },
            {
              id: "key_revoked",
              name: "old-revoked",
              kind: "standard",
              upstream_id: "up_openai",
              credential_id: "cr_main",
              status: "revoked",
              expired: false,
              tags: [],
              policy: {},
              policy_version: 1,
              expires_at: "2027-01-01T00:00:00Z",
              created_at: "2026-12-01T00:00:00Z",
            },
          ],
        });
      }
      if (url === "/ui/api/v1/upstreams" && method === "GET") {
        return okJSON({
          upstreams: [
            {
              id: "up_openai",
              name: "openai",
              profile: "openai",
              host: "api.openai.com",
              port: 443,
              tls: true,
              path_allowlist: ["POST /v1/chat/completions"],
              inject_usage: true,
              auth: { style: "header", header: "Authorization: Bearer {key}" },
              sdk_env: "OPENAI_API_KEY",
              price_multiplier_ppm: 1_000_000,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
              credentials: [cred],
            },
          ],
        });
      }
      if (url === "/ui/api/v1/credentials/cr_main/compromise" && method === "POST") {
        compromiseBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        cred = {
          ...cred,
          last4: String(compromiseBody.secret).slice(-4),
          rotated_at: "2026-12-05T10:00:00Z",
        };
        return okJSON({
          credential: cred,
          rotated_keys: [
            {
              key: {
                id: "key_web",
                name: "app-web",
                kind: "standard",
                upstream_id: "up_openai",
                credential_id: "cr_main",
                status: "active",
                expired: false,
                tags: [],
                policy: {},
                policy_version: 1,
                expires_at: "2027-01-01T00:00:00Z",
                created_at: "2026-12-01T00:00:00Z",
              },
              sdk_env: "OPENAI_API_KEY",
              secret: "kmn_rotated_web_111",
            },
            {
              key: {
                id: "key_worker",
                name: "worker-batch",
                kind: "standard",
                upstream_id: "up_openai",
                credential_id: "cr_main",
                status: "disabled",
                note: "Nightly batch job",
                expired: false,
                tags: [],
                policy: {},
                policy_version: 1,
                expires_at: "2027-01-01T00:00:00Z",
                created_at: "2026-12-01T00:00:00Z",
              },
              sdk_env: "OPENAI_API_KEY",
              secret: "kmn_rotated_worker_222",
            },
          ],
        });
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);
    const credRow = await screen.findByTestId("credential-row-openai-main");
    await user.click(within(credRow).getByRole("button", { name: /compromise/i }));

    const dialog = await screen.findByTestId("compromise-credential-dialog");
    expect(within(dialog).getByText(/rotates 2 virtual keys with no grace period/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/app-web/)).toBeInTheDocument();
    expect(within(dialog).getByText(/worker-batch/)).toBeInTheDocument();
    expect(within(dialog).queryByText(/old-revoked/)).not.toBeInTheDocument();

    const submitBtn = within(dialog).getByRole("button", { name: /replace & rotate 2 keys/i });
    expect(submitBtn).toBeDisabled();

    await user.click(within(dialog).getByLabelText(/new credential secret/i));
    await user.paste("sk-compromised-replacement-8888");
    expect(submitBtn).toBeDisabled();

    const confirmInput = within(dialog).getByLabelText(/type.*openai-main.*to confirm/i);
    await user.type(confirmInput, "wrong-name");
    expect(submitBtn).toBeDisabled();

    await user.clear(confirmInput);
    await user.type(confirmInput, "openai-main");
    expect(submitBtn).toBeEnabled();

    await user.click(submitBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("compromise-credential-dialog")).not.toBeInTheDocument();
    });

    expect(compromiseBody).toEqual({ secret: "sk-compromised-replacement-8888" });

    const modal = await screen.findByTestId("show-once-secret-modal");
    expect(within(modal).getByText("app-web")).toBeInTheDocument();
    expect(within(modal).getByText("worker-batch")).toBeInTheDocument();
    expect(within(modal).getByText("disabled")).toBeInTheDocument();
    expect(within(modal).getByText("Nightly batch job")).toBeInTheDocument();
    const values = within(modal).getAllByTestId("show-once-secret-value");
    expect(values.map((v) => v.textContent)).toEqual([
      "kmn_rotated_web_111",
      "kmn_rotated_worker_222",
    ]);

    await user.click(within(modal).getByRole("button", { name: /done/i }));
    await waitFor(() => {
      expect(screen.queryByTestId("show-once-secret-modal")).not.toBeInTheDocument();
    });
    expect(screen.queryByText("kmn_rotated_web_111")).not.toBeInTheDocument();
    expect(screen.queryByText("kmn_rotated_worker_222")).not.toBeInTheDocument();
    expect(screen.queryByText("sk-compromised-replacement-8888")).not.toBeInTheDocument();

    const updatedRow = await screen.findByTestId("credential-row-openai-main");
    expect(within(updatedRow).getByText(/••••8888/)).toBeInTheDocument();
  });

  it("handles zero-key credential compromise without opening ShowOnceSecretModal and clears typed secret on pagehide", async () => {
    const user = userEvent.setup({ delay: null });
    const cred = {
      id: "cr_unused",
      name: "openai-unused",
      upstream_id: "up_openai",
      upstream: "openai",
      last4: "0000",
      created_at: "2026-12-01T00:00:00Z",
    };

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === "/ui/api/auth/status") return okJSON(sessionPayload);
      if (url === "/ui/api/v1/presets") return okJSON({ presets: [] });
      if (url === "/ui/api/v1/keys") return okJSON({ keys: [] });
      if (url === "/ui/api/v1/upstreams" && method === "GET") {
        return okJSON({
          upstreams: [
            {
              id: "up_openai",
              name: "openai",
              profile: "openai",
              host: "api.openai.com",
              port: 443,
              tls: true,
              path_allowlist: ["POST /v1/chat/completions"],
              inject_usage: true,
              auth: { style: "header", header: "Authorization: Bearer {key}" },
              price_multiplier_ppm: 1_000_000,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
              credentials: [cred],
            },
          ],
        });
      }
      if (url === "/ui/api/v1/credentials/cr_unused/compromise" && method === "POST") {
        return okJSON({
          credential: { ...cred, last4: "9999", rotated_at: "2026-12-06T00:00:00Z" },
          rotated_keys: [],
        });
      }
      return okJSON({ error: { code: "not_found", message: "not found" } }, 404);
    });

    renderUpstreamsPage(fetchFn);
    const credRow = await screen.findByTestId("credential-row-openai-unused");
    await user.click(within(credRow).getByRole("button", { name: /compromise/i }));

    const dialog = await screen.findByTestId("compromise-credential-dialog");
    const secretEl = within(dialog).getByLabelText(/new credential secret/i) as HTMLInputElement;
    await fillValue(user, secretEl, "sk-temp-before-pagehide");
    expect(secretEl.value).toBe("sk-temp-before-pagehide");

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await waitFor(() => {
      expect(secretEl.value).toBe("");
    });

    await fillValue(user, secretEl, "sk-temp-before-bfcache");
    expect(secretEl.value).toBe("sk-temp-before-bfcache");
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    await waitFor(() => {
      expect(secretEl.value).toBe("");
    });

    await fillValue(user, secretEl, "sk-final-replacement-9999");
    await fillValue(user, within(dialog).getByLabelText(/type.*openai-unused.*to confirm/i), "openai-unused");
    await user.click(within(dialog).getByRole("button", { name: /^replace credential$/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("compromise-credential-dialog")).not.toBeInTheDocument();
    });
    expect(screen.queryByTestId("show-once-secret-modal")).not.toBeInTheDocument();
    expect(
      await screen.findByText(/no non-revoked virtual keys used it/i),
    ).toBeInTheDocument();
  });
});
