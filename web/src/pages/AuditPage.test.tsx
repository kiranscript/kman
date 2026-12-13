import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { components } from "../api/types.ts";
import { AuthProvider } from "../auth/AuthProvider.tsx";
import { AuditPage } from "./AuditPage.tsx";

type AuditEntry = components["schemas"]["AuditEntry"];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeMockAuditServer(initialEntries: AuditEntry[]) {
  const entries = [...initialEntries];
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

    if (url === "/ui/api/v1/audit/names") {
      const actors = Array.from(new Set(entries.map((e) => e.actor))).sort();
      const actions = Array.from(new Set(entries.map((e) => e.action))).sort();
      return jsonResponse({ actors, actions });
    }

    if (url.startsWith("/ui/api/v1/audit")) {
      const parsed = new URL(url, "http://kman.localhost");
      const actor = parsed.searchParams.get("actor") ?? "";
      const action = parsed.searchParams.get("action") ?? "";
      const beforeParam = parsed.searchParams.get("before");
      const before = beforeParam ? Number(beforeParam) : 0;
      const limit = Number(parsed.searchParams.get("limit") ?? "100");

      const matching = entries
        .filter((e) => (!actor || e.actor === actor) && (!action || e.action === action))
        .filter((e) => (before > 0 ? e.id < before : true))
        .sort((a, b) => a.id - b.id); // Store returns oldest first

      const more = matching.length > limit;
      const pageEntries = more ? matching.slice(matching.length - limit) : matching;
      return jsonResponse({ entries: pageEntries, more });
    }

    return jsonResponse({ error: { code: "not_found", message: `Unhandled: ${url}` } }, 404);
  });

  return { entries, fetchFn, calls };
}

function renderAuditPage(initialEntries: AuditEntry[]) {
  const mock = makeMockAuditServer(initialEntries);
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  const view = render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={["/audit"]}>
        <AuthProvider fetchFn={mock.fetchFn as unknown as typeof fetch} disableSSE>
          <AuditPage />
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, ...mock, qc };
}

describe("AuditPage", () => {
  beforeEach(() => {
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

  it("displays entries newest-first, inspects before/after diffs without XSS, and updates live on invalidation", async () => {
    const user = userEvent.setup();
    const { entries, qc } = renderAuditPage([
      {
        id: 1,
        time: "2026-12-13T18:00:00Z",
        actor: "system:init",
        action: "key.create",
        target_kind: "key",
        target_id: "kmn_1",
        after: { name: "app-one" },
      },
      {
        id: 2,
        time: "2026-12-13T18:01:00Z",
        actor: "operator",
        action: "key.update",
        target_kind: "key",
        target_id: "kmn_1",
        client_ip: "127.0.0.1",
        before: { note: "old-note" },
        after: { note: '<script>alert("xss")</script>' },
      },
    ]);

    await waitFor(() => {
      expect(screen.getAllByTestId("audit-row")).toHaveLength(2);
    });

    // Newest entry (id 2) must appear first.
    const rows = screen.getAllByTestId("audit-row");
    expect(rows[0]).toHaveTextContent("#2");
    expect(rows[1]).toHaveTextContent("#1");

    // Expand diff on #2 and verify XSS payload is rendered safely as text.
    await user.click(screen.getByTestId("audit-expand-2"));
    const diffPanel = screen.getByTestId("audit-diff-2");
    expect(diffPanel).toHaveTextContent("old-note");
    expect(diffPanel).toHaveTextContent('<script>alert("xss")</script>');
    expect(document.querySelectorAll("script")).toHaveLength(0);

    // Simulate SSE invalidation after a new audited mutation.
    entries.push({
      id: 3,
      time: "2026-12-13T18:02:00Z",
      actor: "operator",
      action: "settings.set",
      target_kind: "setting",
      target_id: "expose_client_addresses",
      before: { expose_client_addresses: false },
      after: { expose_client_addresses: true },
    });

    await act(async () => {
      await qc.invalidateQueries({ queryKey: ["audit"] });
    });

    await waitFor(() => {
      expect(screen.getAllByTestId("audit-row")).toHaveLength(3);
    });
    expect(screen.getAllByTestId("audit-row")[0]).toHaveTextContent("#3");
    // Expanded diff on #2 remains expanded across live refresh!
    expect(screen.getByTestId("audit-diff-2")).toBeInTheDocument();
  });

  it("supports cursor pagination (before) and actor/action/search filtering", async () => {
    const user = userEvent.setup();
    const dataset: AuditEntry[] = Array.from({ length: 28 }, (_, idx) => {
      const id = idx + 1;
      return {
        id,
        time: `2026-12-13T18:${String(id).padStart(2, "0")}:00Z`,
        actor: id % 2 === 0 ? "operator" : "ci-bot",
        action: id % 3 === 0 ? "key.revoke" : "key.create",
        target_kind: "key",
        target_id: `kmn_${id}`,
      };
    });

    renderAuditPage(dataset);

    // Default page size 25: page 1 shows ids 28..4.
    await waitFor(() => {
      expect(screen.getAllByTestId("audit-row")).toHaveLength(25);
    });
    expect(screen.getAllByTestId("audit-row")[0]).toHaveTextContent("#28");
    expect(screen.getAllByTestId("audit-row")[24]).toHaveTextContent("#4");

    // Click "Older entries" -> fetches before=4 -> shows ids 3..1.
    await user.click(screen.getByRole("button", { name: /older entries/i }));
    await waitFor(() => {
      expect(screen.getAllByTestId("audit-row")).toHaveLength(3);
    });
    expect(screen.getAllByTestId("audit-row")[0]).toHaveTextContent("#3");
    expect(screen.getAllByTestId("audit-row")[2]).toHaveTextContent("#1");

    // Click "Back to newest" -> returns to ids 28..4.
    await user.click(screen.getByRole("button", { name: /back to newest/i }));
    await waitFor(() => {
      expect(screen.getAllByTestId("audit-row")).toHaveLength(25);
    });

    // Filter by actor=ci-bot and action=key.revoke.
    await user.click(screen.getByLabelText(/^actor$/i));
    await user.click(screen.getByRole("option", { name: "ci-bot" }));
    await user.click(screen.getByLabelText(/^action$/i));
    await user.click(screen.getByRole("option", { name: /key\.revoke/i }));

    await waitFor(() => {
      const filteredRows = screen.getAllByTestId("audit-row");
      expect(filteredRows.length).toBeGreaterThan(0);
      for (const row of filteredRows) {
        expect(row).toHaveTextContent("ci-bot");
        expect(row).toHaveTextContent("key.revoke");
      }
    });

    // Search input narrows displayed rows further.
    await user.type(screen.getByLabelText(/search/i), "kmn_27");
    await waitFor(() => {
      expect(screen.getAllByTestId("audit-row")).toHaveLength(1);
    });
    expect(screen.getByTestId("audit-row")).toHaveTextContent("kmn_27");
  });

  it("exports filtered entries to JSON and CSV via Blob download without inline styles", async () => {
    const user = userEvent.setup();
    const dataset: AuditEntry[] = [
      {
        id: 1,
        time: "2026-12-13T18:00:00Z",
        actor: "ci-bot",
        action: "key.create",
        target_kind: "key",
        target_id: "kmn_one",
      },
      {
        id: 2,
        time: "2026-12-13T18:01:00Z",
        actor: "operator",
        action: "key.revoke",
        target_kind: "key",
        target_id: "kmn_two",
      },
    ];

    const blobs: Blob[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURL = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return `blob:mock-${blobs.length}`;
    });
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: revokeObjectURL });

    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        // Ensure zero inline style attribute (strict CSP compliance).
        expect(this.getAttribute("style")).toBeNull();
      });

    try {
      renderAuditPage(dataset);
      await waitFor(() => {
        expect(screen.getAllByTestId("audit-row")).toHaveLength(2);
      });

      // Filter to operator only before exporting.
      await user.click(screen.getByLabelText(/^actor$/i));
      await user.click(screen.getByRole("option", { name: "operator" }));
      await waitFor(() => {
        expect(screen.getAllByTestId("audit-row")).toHaveLength(1);
      });

      await user.click(screen.getByTestId("audit-export-json"));
      await waitFor(() => {
        expect(blobs).toHaveLength(1);
      });
      const readBlob = (blob: Blob) =>
        new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ""));
          reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
          reader.readAsText(blob);
        });

      const jsonText = await readBlob(blobs[0]!);
      const parsed = JSON.parse(jsonText) as AuditEntry[];
      expect(parsed).toHaveLength(1);
      expect(parsed[0]!.actor).toBe("operator");

      await user.click(screen.getByTestId("audit-export-csv"));
      await waitFor(() => {
        expect(blobs).toHaveLength(2);
      });
      const csvText = await readBlob(blobs[1]!);
      expect(csvText).toContain("id,time,actor,action");
      expect(csvText).toContain("operator,key.revoke,key,kmn_two");
      expect(csvText).not.toContain("ci-bot");
      expect(clickSpy).toHaveBeenCalledTimes(2);
    } finally {
      clickSpy.mockRestore();
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: origCreateObjectURL,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        value: origRevokeObjectURL,
      });
    }
  });
});
