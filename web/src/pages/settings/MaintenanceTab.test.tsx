import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useParams } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../../auth/AuthProvider.tsx";
import { AuthOverlays } from "../../components/AuthOverlays.tsx";
import { MaintenanceTab } from "./MaintenanceTab.tsx";

const TEST_PASSWORD = "correct-horse-battery-2026";

function makeSession(elevated = false) {
  return {
    id: "ds_1",
    created_at: "2026-12-01T00:00:00Z",
    last_used_at: "2026-12-13T00:00:00Z",
    idle_until: "2026-12-14T00:00:00Z",
    expires_at: "2026-12-20T00:00:00Z",
    remembered: false,
    ...(elevated ? { elevated_until: "2026-12-14T01:00:00Z" } : {}),
    client: "vitest",
    client_ip: "127.0.0.1",
  };
}

function defaultSystemStatus(overrides: Record<string, unknown> = {}) {
  return {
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
    ...overrides,
  };
}

function SetupTokenProbe() {
  const { token } = useParams();
  return <div data-testid="setup-route">Setup Route: {token}</div>;
}

function renderMaintenance(opts: {
  fetchFn: typeof fetch;
  queryClient?: QueryClient;
}) {
  const qc = opts.queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/settings/maintenance"]}>
        <AuthProvider fetchFn={opts.fetchFn} disableSSE>
          <Routes>
            <Route path="/settings/maintenance" element={<MaintenanceTab />} />
            <Route path="/login" element={<div data-testid="login-route">Login Route</div>} />
            <Route path="/setup/:token" element={<SetupTokenProbe />} />
            <Route path="*" element={<div data-testid="fallback-route">Fallback</div>} />
          </Routes>
          <AuthOverlays />
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("MaintenanceTab", () => {
  it("downloads encrypted .db backup via step-up retry and blob anchor without inline styles", async () => {
    const user = userEvent.setup();
    let elevated = false;
    const backupPayload = new Uint8Array([0x53, 0x51, 0x4c, 0x69, 0x74, 0x65]);

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURLSpy = vi.fn(() => "blob:http://kman.localhost/backup-1");
    const revokeObjectURLSpy = vi.fn();
    URL.createObjectURL = createObjectURLSpy;
    URL.revokeObjectURL = revokeObjectURLSpy;

    const clickedDownloads: Array<{ download: string; href: string; hasInlineStyle: boolean }> = [];
    const origCreateElement = document.createElement.bind(document);
    const createElSpy = vi.spyOn(document, "createElement").mockImplementation((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === "a") {
        el.click = () => {
          clickedDownloads.push({
            download: (el as HTMLAnchorElement).download,
            href: (el as HTMLAnchorElement).href,
            hasInlineStyle: el.hasAttribute("style"),
          });
        };
      }
      return el;
    });

    try {
      const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const json = (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), {
            status,
            headers: { "Content-Type": "application/json" },
          });

        if (url === "/ui/api/auth/status") {
          return json({ needs_setup: false, authenticated: true, session: makeSession(elevated) });
        }
        if (url === "/ui/api/system/status") {
          return json(defaultSystemStatus());
        }
        if (url === "/ui/api/auth/step-up" && init?.method === "POST") {
          const parsed = JSON.parse(String(init.body)) as { password: string };
          if (parsed.password !== TEST_PASSWORD) {
            return json({ error: { code: "unauthorized", message: "wrong password" } }, 401);
          }
          elevated = true;
          return json({ session: makeSession(true) });
        }
        if (url === "/ui/api/v1/backup" && init?.method === "POST") {
          if (!elevated) {
            return json(
              { error: { code: "step_up_required", message: "step-up required" } },
              403,
            );
          }
          return new Response(backupPayload, {
            status: 200,
            headers: {
              "Content-Type": "application/octet-stream",
              "Content-Disposition": 'attachment; filename="kman-backup-20261214T060000Z.db"',
            },
          });
        }
        return json({ error: { code: "not_found", message: `Unhandled ${url}` } }, 404);
      });

      renderMaintenance({ fetchFn: fetchFn as typeof fetch });

      const backupBtn = await screen.findByTestId("maintenance-backup-btn");
      await user.click(backupBtn);

      const overlay = await screen.findByTestId("step-up-overlay");
      await user.type(overlay.querySelector("input")!, TEST_PASSWORD);
      await user.click(screen.getByRole("button", { name: /confirm and continue/i }));

      await waitFor(() => {
        expect(clickedDownloads).toHaveLength(1);
      });
      expect(clickedDownloads[0]).toEqual({
        download: "kman-backup-20261214T060000Z.db",
        href: "blob:http://kman.localhost/backup-1",
        hasInlineStyle: false,
      });
      expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
      expect(await screen.findByTestId("backup-success")).toHaveTextContent(
        "kman-backup-20261214T060000Z.db",
      );
    } finally {
      createElSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it("prunes historical data with future-date validation, typed PRUNE AUDIT gate, step-up retry, and deleted counts display", async () => {
    const user = userEvent.setup();
    let elevated = false;
    const seenBodies: Array<{ before: string; audit_log?: boolean }> = [];

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (url === "/ui/api/auth/status") {
        return json({ needs_setup: false, authenticated: true, session: makeSession(elevated) });
      }
      if (url === "/ui/api/system/status") {
        return json(defaultSystemStatus());
      }
      if (url === "/ui/api/auth/step-up" && init?.method === "POST") {
        elevated = true;
        return json({ session: makeSession(true) });
      }
      if (url === "/ui/api/v1/prune" && init?.method === "POST") {
        if (!elevated) {
          return json({ error: { code: "step_up_required", message: "step-up required" } }, 403);
        }
        const parsed = JSON.parse(String(init.body)) as { before: string; audit_log?: boolean };
        seenBodies.push(parsed);
        return json({
          before: parsed.before,
          events: 42,
          hourly_usage: 12,
          delivered_alerts: 7,
          audit_entries: parsed.audit_log ? 19 : 0,
        });
      }
      return json({ error: { code: "not_found", message: `Unhandled ${url}` } }, 404);
    });

    renderMaintenance({ fetchFn: fetchFn as typeof fetch });

    const cutoffInput = await screen.findByLabelText(/prune records older than/i);
    const pruneBtn = screen.getByTestId("maintenance-prune-btn");

    // 1. Future cutoff rejected client-side before making network call.
    fireEvent.change(cutoffInput, { target: { value: "2099-01-01T00:00" } });
    await user.click(pruneBtn);
    expect(await screen.findByTestId("prune-error")).toHaveTextContent(/future/i);
    expect(seenBodies).toHaveLength(0);

    // 2. Enable audit_log checkbox -> requires typing PRUNE AUDIT before submit is enabled.
    fireEvent.change(cutoffInput, { target: { value: "2026-11-15T10:30" } });
    await user.click(screen.getByLabelText(/also prune audit log entries/i));
    expect(pruneBtn).toBeDisabled();

    const confirmInput = screen.getByLabelText(/type PRUNE AUDIT/i);
    await user.type(confirmInput, "PRUNE");
    expect(pruneBtn).toBeDisabled();
    await user.type(confirmInput, " AUDIT");
    expect(pruneBtn).toBeEnabled();

    // 3. Submit -> triggers step-up -> retries -> shows deleted counts.
    await user.click(pruneBtn);
    const overlay = await screen.findByTestId("step-up-overlay");
    await user.type(overlay.querySelector("input")!, TEST_PASSWORD);
    await user.click(screen.getByRole("button", { name: /confirm and continue/i }));

    const resultBox = await screen.findByTestId("prune-result");
    expect(resultBox).toHaveTextContent("42");
    expect(resultBox).toHaveTextContent("12");
    expect(resultBox).toHaveTextContent("7");
    expect(resultBox).toHaveTextContent("19");
    expect(seenBodies).toHaveLength(1);
    expect(seenBodies[0]?.audit_log).toBe(true);
    expect(seenBodies[0]?.before).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  });

  it("uploads FormData for online restore, keeps session on invalid backup error, and clears query cache + redirects to /login on success", async () => {
    const user = userEvent.setup();
    let elevated = false;
    let restored = false;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["stale-key"], { count: 123 });

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (url === "/ui/api/auth/status") {
        return json({
          needs_setup: false,
          authenticated: !restored,
          ...(restored ? {} : { session: makeSession(elevated) }),
        });
      }
      if (url === "/ui/api/system/status") {
        return json(defaultSystemStatus());
      }
      if (url === "/ui/api/auth/step-up" && init?.method === "POST") {
        elevated = true;
        return json({ session: makeSession(true) });
      }
      if (url === "/ui/api/system/restore" && init?.method === "POST") {
        if (!elevated) {
          return json({ error: { code: "step_up_required", message: "step-up required" } }, 403);
        }
        expect(init.body).toBeInstanceOf(FormData);
        const uploaded = (init.body as FormData).get("file") as File;
        const text = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(reader.error);
          reader.readAsText(uploaded);
        });
        if (text === "corrupt") {
          return json(
            {
              error: {
                code: "invalid_argument",
                message: "the active master key does not open this backup",
              },
            },
            400,
          );
        }
        restored = true;
        return json({
          ok: true,
          schema_version: 4,
          install_id: "inst_restored",
          data_key_id: "dek_restored",
          revoked_sessions: 1,
          needs_setup: false,
        });
      }
      return json({ error: { code: "not_found", message: `Unhandled ${url}` } }, 404);
    });

    renderMaintenance({ fetchFn: fetchFn as typeof fetch, queryClient: qc });

    const fileInput = (await screen.findByTestId("restore-file-input")) as HTMLInputElement;
    const restoreBtn = screen.getByTestId("maintenance-restore-btn");
    expect(restoreBtn).toBeDisabled();

    // 1. Choose invalid file -> step-up -> server returns 400 error -> session & cache stay intact.
    const badFile = new File(["corrupt"], "bad.db", { type: "application/octet-stream" });
    await user.upload(fileInput, badFile);
    expect(screen.getByTestId("restore-selected-file")).toHaveTextContent("bad.db");
    expect(restoreBtn).toBeEnabled();

    await user.click(restoreBtn);
    const overlay = await screen.findByTestId("step-up-overlay");
    await user.type(overlay.querySelector("input")!, TEST_PASSWORD);
    await user.click(screen.getByRole("button", { name: /confirm and continue/i }));

    expect(await screen.findByTestId("restore-error")).toHaveTextContent(
      /active master key does not open this backup/i,
    );
    expect(qc.getQueryData(["stale-key"])).toEqual({ count: 123 });
    expect(screen.queryByTestId("login-route")).not.toBeInTheDocument();

    // 2. Drag-and-drop valid file -> succeeds -> clears query cache & redirects to /login.
    const goodFile = new File(["valid-sqlite-backup"], "good.db", {
      type: "application/octet-stream",
    });
    const dropzone = screen.getByTestId("restore-dropzone");
    fireEvent.drop(dropzone, {
      dataTransfer: { files: [goodFile] },
    });
    expect(screen.getByTestId("restore-selected-file")).toHaveTextContent("good.db");

    await user.click(restoreBtn);

    expect(await screen.findByTestId("login-route")).toBeInTheDocument();
    expect(qc.getQueryData(["stale-key"])).toBeUndefined();
  });

  it("redirects online restore to /setup/<token> when restored database has needs_setup=true", async () => {
    const user = userEvent.setup();
    let restored = false;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["stale-key"], { ok: true });

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (url === "/ui/api/auth/status") {
        return json({
          needs_setup: restored,
          authenticated: !restored,
          ...(restored ? {} : { session: makeSession(true) }),
        });
      }
      if (url === "/ui/api/system/status") {
        return json(defaultSystemStatus());
      }
      if (url === "/ui/api/system/restore" && init?.method === "POST") {
        restored = true;
        return json({
          ok: true,
          schema_version: 4,
          install_id: "inst_setup",
          data_key_id: "dek_setup",
          revoked_sessions: 1,
          needs_setup: true,
          setup_token: "st_restored_123",
          setup_path: "/ui/setup/st_restored_123",
        });
      }
      return json({ error: { code: "not_found", message: `Unhandled ${url}` } }, 404);
    });

    renderMaintenance({ fetchFn: fetchFn as typeof fetch, queryClient: qc });

    const fileInput = (await screen.findByTestId("restore-file-input")) as HTMLInputElement;
    await user.upload(
      fileInput,
      new File(["valid-v031"], "v031.db", { type: "application/octet-stream" }),
    );
    await user.click(screen.getByTestId("maintenance-restore-btn"));

    expect(await screen.findByTestId("setup-route")).toHaveTextContent("st_restored_123");
    expect(qc.getQueryData(["stale-key"])).toBeUndefined();
  });

  it("supports file-based online rekey with backup reminder, confirmation gate, step-up retry, and result summary", async () => {
    const user = userEvent.setup();
    let elevated = false;
    let rekeyCalls = 0;

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (url === "/ui/api/auth/status") {
        return json({ needs_setup: false, authenticated: true, session: makeSession(elevated) });
      }
      if (url === "/ui/api/system/status") {
        return json(defaultSystemStatus({ key_source: "file", can_rekey_online: true }));
      }
      if (url === "/ui/api/auth/step-up" && init?.method === "POST") {
        elevated = true;
        return json({ session: makeSession(true) });
      }
      if (url === "/ui/api/system/rekey" && init?.method === "POST") {
        if (!elevated) {
          return json({ error: { code: "step_up_required", message: "step-up required" } }, 403);
        }
        rekeyCalls++;
        return json({
          ok: true,
          data_key_id: "dek_new_999",
          kek_fingerprint: "sha256:abcdef012345",
          secrets: 3,
        });
      }
      return json({ error: { code: "not_found", message: `Unhandled ${url}` } }, 404);
    });

    renderMaintenance({ fetchFn: fetchFn as typeof fetch });

    expect(await screen.findByTestId("rekey-key-source")).toHaveTextContent("file");
    expect(screen.getByTestId("rekey-backup-reminder")).toBeInTheDocument();

    const rekeyBtn = screen.getByTestId("maintenance-rekey-btn");
    expect(rekeyBtn).toBeDisabled();

    await user.click(screen.getByLabelText(/i have downloaded a backup/i));
    expect(rekeyBtn).toBeEnabled();

    await user.click(rekeyBtn);
    const overlay = await screen.findByTestId("step-up-overlay");
    await user.type(overlay.querySelector("input")!, TEST_PASSWORD);
    await user.click(screen.getByRole("button", { name: /confirm and continue/i }));

    const resultBox = await screen.findByTestId("rekey-result");
    expect(resultBox).toHaveTextContent("dek_new_999");
    expect(resultBox).toHaveTextContent("sha256:abcdef012345");
    expect(resultBox).toHaveTextContent("3");
    expect(rekeyCalls).toBe(1);
    expect(rekeyBtn).toBeDisabled();
  });

  it("shows read-only rekey_guidance and disables rekey button for external key sources", async () => {
    const guidance =
      "Online rekey is unavailable because kman uses the env key source ($KMAN_MASTER_KEY). Rotate $KMAN_MASTER_KEY in your host environment manager.";
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (url === "/ui/api/auth/status") {
        return json({ needs_setup: false, authenticated: true, session: makeSession(true) });
      }
      if (url === "/ui/api/system/status") {
        return json(
          defaultSystemStatus({
            key_source: "env",
            can_rekey_online: false,
            rekey_guidance: guidance,
          }),
        );
      }
      return json({ error: { code: "not_found", message: `Unhandled ${url}` } }, 404);
    });

    renderMaintenance({ fetchFn: fetchFn as typeof fetch });

    expect(await screen.findByTestId("rekey-key-source")).toHaveTextContent("env");
    expect(screen.getByTestId("rekey-guidance")).toHaveTextContent(guidance);
    expect(screen.getByTestId("maintenance-rekey-btn")).toBeDisabled();
  });
});
