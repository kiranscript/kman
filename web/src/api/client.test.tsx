import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "../auth/AuthProvider.tsx";
import { AuthOverlays } from "../components/AuthOverlays.tsx";
import { ShowOnceSecretModal } from "../components/ShowOnceSecretModal.tsx";
import { ApiError, createApiClient, type AuthChallengeHandler } from "./client.ts";

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read Blob"));
    reader.readAsArrayBuffer(blob);
  });
}

describe("createApiClient challenge retry queue", () => {
  it("coalesces concurrent step_up_required challenges and retries both requests once", async () => {
    let elevated = false;
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!elevated) {
        return new Response(
          JSON.stringify({
            error: {
              code: "step_up_required",
              message: "step-up password confirmation is required",
            },
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true, url }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const requireStepUp = vi.fn(async () => {
      await Promise.resolve();
      elevated = true;
      return true;
    });
    const challenge: AuthChallengeHandler = {
      requireReauth: vi.fn(async () => false),
      requireStepUp,
    };

    const api = createApiClient({ fetchFn: fetchFn as typeof fetch, challenge });
    const [a, b] = await Promise.all([
      api.fetchJson<{ ok: boolean; url: string }>("/ui/api/v1/admin-tokens", { method: "POST" }),
      api.fetchJson<{ ok: boolean; url: string }>("/ui/api/v1/backup", { method: "POST" }),
    ]);

    expect(a).toEqual({ ok: true, url: "/ui/api/v1/admin-tokens" });
    expect(b).toEqual({ ok: true, url: "/ui/api/v1/backup" });
    expect(requireStepUp).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it("parses Retry-After on 429 rate_limited responses", async () => {
    const fetchFn = vi.fn(async () => {
      return new Response(
        JSON.stringify({ error: { code: "rate_limited", message: "too many attempts" } }),
        {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "12" },
        },
      );
    });
    const api = createApiClient({ fetchFn: fetchFn as typeof fetch });
    await expect(api.fetchJson("/ui/api/auth/login", { method: "POST" })).rejects.toMatchObject({
      name: "ApiError",
      status: 429,
      code: "rate_limited",
      retryAfterSeconds: 12,
    });
  });

  it("fetchBlob retries binary download after step_up_required and parses Content-Disposition filename", async () => {
    let elevated = false;
    const payload = new Uint8Array([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65]);
    const fetchFn = vi.fn(async () => {
      if (!elevated) {
        return new Response(
          JSON.stringify({
            error: {
              code: "step_up_required",
              message: "step-up password confirmation is required",
            },
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(payload, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": 'attachment; filename="kman-backup-20261213T120000Z.db"',
        },
      });
    });

    const requireStepUp = vi.fn(async () => {
      elevated = true;
      return true;
    });
    const api = createApiClient({
      fetchFn: fetchFn as typeof fetch,
      challenge: { requireReauth: vi.fn(async () => false), requireStepUp },
    });

    const result = await api.fetchBlob("/ui/api/v1/backup", { method: "POST" });
    expect(requireStepUp).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(result.filename).toBe("kman-backup-20261213T120000Z.db");
    expect(await readBlobBytes(result.blob)).toEqual(payload);
  });

  it("fetchJson preserves FormData body across step_up_required and 401 reauth without forcing JSON Content-Type", async () => {
    let authed = false;
    let elevated = false;
    const seenBodies: unknown[] = [];
    const seenContentTypes: Array<string | null> = [];

    const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenContentTypes.push(headers.get("Content-Type"));
      seenBodies.push(init?.body);

      if (!authed) {
        return new Response(
          JSON.stringify({ error: { code: "unauthorized", message: "session ended" } }),
          {
            status: 401,
            headers: { "Content-Type": "application/json", "Kman-Session": "ended" },
          },
        );
      }
      if (!elevated) {
        return new Response(
          JSON.stringify({ error: { code: "step_up_required", message: "step-up required" } }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          schema_version: 4,
          install_id: "inst_1",
          data_key_id: "dek_1",
          revoked_sessions: 1,
          needs_setup: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const requireReauth = vi.fn(async () => {
      authed = true;
      return true;
    });
    const requireStepUp = vi.fn(async () => {
      elevated = true;
      return true;
    });
    const api = createApiClient({
      fetchFn: fetchFn as typeof fetch,
      challenge: { requireReauth, requireStepUp },
    });

    const form = new FormData();
    form.append("file", new File(["sqlite-bytes"], "backup.db", { type: "application/octet-stream" }));

    const res = await api.fetchJson<{ ok: boolean; install_id: string }>("/ui/api/system/restore", {
      method: "POST",
      body: form,
    });

    expect(res).toMatchObject({ ok: true, install_id: "inst_1" });
    expect(requireReauth).toHaveBeenCalledTimes(1);
    expect(requireStepUp).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(seenContentTypes).toEqual([null, null, null]);
    for (const b of seenBodies) {
      expect(b).toBeInstanceOf(FormData);
    }
  });

  it("fetchBlob decodes UTF-8 Content-Disposition safely and rejects when step-up is cancelled", async () => {
    const okFetch = vi.fn(async () => {
      return new Response(new Uint8Array([1, 2]), {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": "attachment; filename*=UTF-8''dir%2Fkman%20backup.db",
        },
      });
    });
    const okApi = createApiClient({ fetchFn: okFetch as typeof fetch });
    const dl = await okApi.fetchBlob("/ui/api/v1/backup", { method: "POST" });
    expect(dl.filename).toBe("kman backup.db");

    const deniedFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ error: { code: "step_up_required", message: "step-up required" } }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    });
    const deniedApi = createApiClient({
      fetchFn: deniedFetch as typeof fetch,
      challenge: {
        requireReauth: vi.fn(async () => false),
        requireStepUp: vi.fn(async () => false),
      },
    });
    await expect(deniedApi.fetchBlob("/ui/api/v1/backup", { method: "POST" })).rejects.toMatchObject({
      name: "ApiError",
      status: 403,
      code: "step_up_required",
      isStepUpRequired: true,
    });
  });
});

function MockFormPage() {
  const { api } = useAuth();
  const [draft, setDraft] = useState("");
  const [result, setResult] = useState("");

  const submitRegular = async () => {
    try {
      const data = await api.fetchJson<{ saved: string }>("/ui/api/v1/keys", {
        method: "POST",
        body: JSON.stringify({ name: draft }),
      });
      setResult(`saved:${data.saved}`);
    } catch (err) {
      if (err instanceof ApiError) {
        setResult(`err:${err.code}`);
      }
    }
  };

  const submitStepUp = async () => {
    try {
      const data = await api.fetchJson<{ ok: boolean }>("/ui/api/auth/password", {
        method: "POST",
        body: JSON.stringify({ new_password: draft }),
      });
      setResult(`pw:${String(data.ok)}`);
    } catch (err) {
      if (err instanceof ApiError) {
        setResult(`err:${err.code}`);
      }
    }
  };

  return (
    <div>
      <label htmlFor="draft-input">Draft value</label>
      <input
        id="draft-input"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
      />
      <button type="button" onClick={() => void submitRegular()}>
        Submit regular
      </button>
      <button type="button" onClick={() => void submitStepUp()}>
        Submit step-up
      </button>
      <p data-testid="form-result">{result}</p>
    </div>
  );
}

describe("AuthProvider inline overlays preserve form state and retry", () => {
  it("preserves unsaved form input across inline session-expired re-auth and retries request", async () => {
    let authed = false;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") {
        return new Response(
          JSON.stringify({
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
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/ui/api/auth/login") {
        authed = true;
        return new Response(
          JSON.stringify({
            session: {
              id: "ds_2",
              created_at: "2026-12-01T00:00:00Z",
              last_used_at: "2026-12-01T00:00:00Z",
              idle_until: "2026-12-01T12:00:00Z",
              expires_at: "2026-12-08T00:00:00Z",
              remembered: false,
              client: "Chrome",
              client_ip: "127.0.0.1",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/ui/api/v1/keys") {
        if (!authed) {
          return new Response(
            JSON.stringify({ error: { code: "unauthorized", message: "session ended" } }),
            {
              status: 401,
              headers: { "Content-Type": "application/json", "Kman-Session": "ended" },
            },
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
        return new Response(JSON.stringify({ saved: body.name }), {
          status: 201,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const qc = new QueryClient();
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider fetchFn={fetchFn as typeof fetch} disableSSE>
          <MockFormPage />
          <AuthOverlays />
        </AuthProvider>
      </QueryClientProvider>,
    );

    const input = await screen.findByLabelText(/draft value/i);
    await user.type(input, "unsaved-prod-key");
    await user.click(screen.getByRole("button", { name: /submit regular/i }));

    expect(await screen.findByRole("heading", { name: /session expired/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/draft value/i)).toHaveValue("unsaved-prod-key");

    await user.type(screen.getByLabelText(/operator password/i), "correct-horse-battery");
    await user.click(screen.getByRole("button", { name: /sign in and continue/i }));

    await waitFor(() => {
      expect(screen.getByTestId("form-result")).toHaveTextContent("saved:unsaved-prod-key");
    });
    expect(screen.getByLabelText(/draft value/i)).toHaveValue("unsaved-prod-key");
  });

  it("preserves unsaved form input across step-up password confirmation and retries request", async () => {
    let elevated = false;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/ui/api/auth/status") {
        return new Response(
          JSON.stringify({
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
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/ui/api/auth/step-up") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { password: string };
        if (body.password !== "correct-horse-battery") {
          return new Response(
            JSON.stringify({ error: { code: "unauthorized", message: "wrong password" } }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          );
        }
        elevated = true;
        return new Response(
          JSON.stringify({
            session: {
              id: "ds_1",
              created_at: "2026-12-01T00:00:00Z",
              last_used_at: "2026-12-01T00:00:00Z",
              idle_until: "2026-12-01T12:00:00Z",
              expires_at: "2026-12-08T00:00:00Z",
              remembered: false,
              elevated_until: "2026-12-01T00:05:00Z",
              client: "Chrome",
              client_ip: "127.0.0.1",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/ui/api/auth/password") {
        if (!elevated) {
          return new Response(
            JSON.stringify({
              error: {
                code: "step_up_required",
                message: "step-up password confirmation is required",
              },
            }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const qc = new QueryClient();
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider fetchFn={fetchFn as typeof fetch} disableSSE>
          <MockFormPage />
          <AuthOverlays />
        </AuthProvider>
      </QueryClientProvider>,
    );

    const input = await screen.findByLabelText(/draft value/i);
    await user.type(input, "new-secret-passphrase");
    await user.click(screen.getByRole("button", { name: /submit step-up/i }));

    expect(
      await screen.findByRole("heading", { name: /confirm password to continue/i }),
    ).toBeInTheDocument();

    await user.type(screen.getByLabelText(/current password/i), "wrong-pass");
    await user.click(screen.getByRole("button", { name: /confirm and continue/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/wrong password/i);
    expect(screen.getByLabelText(/draft value/i)).toHaveValue("new-secret-passphrase");

    await user.clear(screen.getByLabelText(/current password/i));
    await user.type(screen.getByLabelText(/current password/i), "correct-horse-battery");
    await user.click(screen.getByRole("button", { name: /confirm and continue/i }));

    await waitFor(() => {
      expect(screen.getByTestId("form-result")).toHaveTextContent("pw:true");
    });
    expect(screen.getByLabelText(/draft value/i)).toHaveValue("new-secret-passphrase");
  });

  it("auto-authenticates demo sessions when demo mode is active", async () => {
    function DemoProbe() {
      const { loading, authenticated, demo, session } = useAuth();
      if (loading) return <div>loading</div>;
      return (
        <div data-testid="demo-state">
          {String(authenticated)}:{String(demo)}:{session?.id ?? "none"}
        </div>
      );
    }

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/ui/api/auth/status") {
        return new Response(
          JSON.stringify({ needs_setup: false, authenticated: false, demo: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/ui/api/auth/demo" && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            session: {
              id: "ds_demo",
              created_at: "2026-12-01T00:00:00Z",
              last_used_at: "2026-12-01T00:00:00Z",
              idle_until: "2026-12-01T12:00:00Z",
              expires_at: "2026-12-08T00:00:00Z",
              remembered: false,
              client: "Chrome",
              client_ip: "127.0.0.1",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider fetchFn={fetchFn as typeof fetch} disableSSE>
          <DemoProbe />
        </AuthProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("demo-state")).toHaveTextContent("true:true:ds_demo");
  });

  it("does not open Session expired overlay when an in-flight request returns 401 after explicit logout", async () => {
    let resolveInFlight!: (res: Response) => void;
    const inFlightPromise = new Promise<Response>((resolve) => {
      resolveInFlight = resolve;
    });
    let inFlightStarted!: () => void;
    const inFlightReady = new Promise<void>((resolve) => {
      inFlightStarted = resolve;
    });

    function LogoutRaceProbe() {
      const { api, authenticated, logout } = useAuth();
      const [inFlightErr, setInFlightErr] = useState("");
      return (
        <div>
          <div data-testid="auth-flag">{String(authenticated)}</div>
          <div data-testid="inflight-err">{inFlightErr}</div>
          <button
            type="button"
            onClick={() => {
              void api.fetchJson("/ui/api/v1/incidents").catch((err: unknown) => {
                setInFlightErr(err instanceof ApiError ? String(err.status) : "err");
              });
            }}
          >
            start background fetch
          </button>
          <button type="button" onClick={() => void logout()}>
            sign out
          </button>
        </div>
      );
    }

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/ui/api/auth/status") {
        return new Response(
          JSON.stringify({
            needs_setup: false,
            authenticated: true,
            demo: true,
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
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/ui/api/v1/incidents") {
        inFlightStarted();
        return inFlightPromise;
      }
      if (url === "/ui/api/auth/logout" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    });

    const qc = new QueryClient();
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider fetchFn={fetchFn as typeof fetch} disableSSE>
          <LogoutRaceProbe />
          <AuthOverlays />
        </AuthProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("auth-flag")).toHaveTextContent("true");

    await user.click(screen.getByRole("button", { name: /start background fetch/i }));
    await inFlightReady;

    await user.click(screen.getByRole("button", { name: /sign out/i }));
    await waitFor(() => {
      expect(screen.getByTestId("auth-flag")).toHaveTextContent("false");
    });

    resolveInFlight(
      new Response(JSON.stringify({ error: { code: "unauthorized", message: "session ended" } }), {
        status: 401,
        headers: { "Content-Type": "application/json", "Kman-Session": "ended" },
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("inflight-err")).toHaveTextContent("401");
    });
    expect(screen.queryByRole("heading", { name: /session expired/i })).not.toBeInTheDocument();
  });

  it("clears an open ShowOnceSecretModal as soon as reauthOpen triggers on session revocation", async () => {
    let triggerRevoke!: () => void;
    function SecretModalProbe() {
      const { api } = useAuth();
      const [secret, setSecret] = useState<string | null>("kmn_secret_must_wipe");
      triggerRevoke = () => {
        void api.fetchJson("/ui/api/v1/keys").catch(() => {});
      };
      return (
        <div>
          <div data-testid="secret-state">{secret ?? "cleared"}</div>
          <ShowOnceSecretModal
            secret={secret}
            onClear={() => setSecret(null)}
            title="New virtual key"
          />
        </div>
      );
    }

    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/ui/api/auth/status") {
        return new Response(
          JSON.stringify({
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
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/ui/api/v1/keys") {
        return new Response(
          JSON.stringify({ error: { code: "unauthorized", message: "session ended" } }),
          {
            status: 401,
            headers: { "Content-Type": "application/json", "Kman-Session": "ended" },
          },
        );
      }
      return new Response("{}", { status: 404 });
    });

    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <AuthProvider fetchFn={fetchFn as typeof fetch} disableSSE>
          <SecretModalProbe />
          <AuthOverlays />
        </AuthProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("show-once-secret-value")).toHaveTextContent(
      "kmn_secret_must_wipe",
    );

    triggerRevoke();

    expect(await screen.findByRole("heading", { name: /session expired/i })).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTestId("secret-state")).toHaveTextContent("cleared");
    });
    expect(screen.queryByTestId("show-once-secret-value")).not.toBeInTheDocument();
  });
});
