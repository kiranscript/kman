import { useQueries, useQuery } from "@tanstack/react-query";
import {
  Activity,
  AlertTriangle,
  ChevronRight,
  EyeOff,
  Pause,
  Play,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider.tsx";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Card,
  CardContent,
} from "../components/ui/card.tsx";
import { Label } from "../components/ui/label.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.tsx";
import { cn } from "../lib/cn.ts";
import { formatDateTime } from "../lib/format.ts";
import {
  buildFeedStreamURL,
  createInitialFeedState,
  evaluateEventMark,
  feedReducer,
  isFeedEngaged,
  REFUSAL_CODES,
  refusalDescription,
  type ApiEvent,
  type Incident,
  type IncidentDetail,
} from "./feedHelpers.ts";

type StreamStatus = "connecting" | "live" | "paused" | "disconnected";

const ALL_OPTION = "__all__";

function formatRelativeTime(isoTime: string, nowMs: number): string {
  const ms = Date.parse(isoTime);
  if (!Number.isFinite(ms)) return isoTime;
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function formatUTCClock(isoTime: string): string {
  const d = new Date(isoTime);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.toISOString().slice(11, 19)} UTC`;
}

function formatPlace(ev: ApiEvent): string {
  const parts: string[] = [];
  if (ev.country) parts.push(ev.country);
  if (ev.asn) {
    parts.push(ev.asn_label ? `AS${ev.asn} ${ev.asn_label}` : `AS${ev.asn}`);
  }
  return parts.join(" · ");
}

function formatClient(client?: string): string {
  if (!client) return "unknown client";
  if (client === "none") return "names no client";
  return client;
}

export function FeedPage() {
  const { api } = useAuth();

  // The key filter lives in the URL (?key=<id>), so links from Key Detail and
  // Incident pages pre-filter, and the sidebar's plain /feed link clears it.
  const [searchParams, setSearchParams] = useSearchParams();
  const keyFilter = searchParams.get("key") ?? "";
  const setKeyFilter = useCallback(
    (next: string) => {
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          if (next) params.set("key", next);
          else params.delete("key");
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [kindFilter, setKindFilter] = useState("");
  const [codeFilter, setCodeFilter] = useState("");
  const [refreshNonce, setRefreshNonce] = useState(0);

  const [loadingInitial, setLoadingInitial] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [withheldFromApi, setWithheldFromApi] = useState(false);
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("connecting");
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [state, dispatch] = useReducer(feedReducer, undefined, () =>
    createInitialFeedState(),
  );

  const tbodyRef = useRef<HTMLTableSectionElement | null>(null);
  const topAnchorRef = useRef<HTMLDivElement | null>(null);

  // Refresh relative timestamps periodically without modifying rows.
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.v1.get("/admin/v1/settings"),
  });

  const keysQuery = useQuery({
    queryKey: ["keys"],
    queryFn: () => api.v1.get("/admin/v1/keys", { query: {} }),
  });

  const canariesQuery = useQuery({
    queryKey: ["canaries"],
    queryFn: () => api.v1.get("/admin/v1/canaries"),
  });

  const openIncidentsQuery = useQuery({
    queryKey: ["incidents", "open"],
    queryFn: () =>
      api.v1.get("/admin/v1/incidents", {
        query: { open: true, limit: 500 },
      }),
  });

  const openIncidents = useMemo(
    () => openIncidentsQuery.data?.incidents ?? [],
    [openIncidentsQuery.data],
  );

  const incidentDetailQueries = useQueries({
    queries: openIncidents.map((inc) => ({
      queryKey: [
        "incidents",
        "detail",
        inc.id,
        inc.detection_count,
        inc.last_fired_at,
      ],
      queryFn: () =>
        api.v1.get("/admin/v1/incidents/{id}", {
          path: { id: inc.id },
        }),
    })),
  });

  const markContext = useMemo(() => {
    const canaryIds = new Set<string>();
    for (const c of canariesQuery.data?.canaries ?? []) {
      canaryIds.add(c.id);
    }
    const openIncidentsByKey = new Map<string, Incident>();
    for (const inc of openIncidents) {
      openIncidentsByKey.set(inc.key_id, inc);
    }
    const incidentDetailsById = new Map<number, IncidentDetail>();
    for (const q of incidentDetailQueries) {
      if (q.data) {
        incidentDetailsById.set(q.data.id, q.data);
      }
    }
    return { canaryIds, openIncidentsByKey, incidentDetailsById };
  }, [canariesQuery.data, openIncidents, incidentDetailQueries]);

  // Immediately strip client addresses if expose_client_addresses is turned off (ADR 0010).
  useEffect(() => {
    if (settingsQuery.data && !settingsQuery.data.expose_client_addresses) {
      dispatch({ type: "hide_client_addresses" });
    }
  }, [settingsQuery.data]);

  const keyOptions = useMemo(() => {
    const items: Array<{ id: string; label: string }> = [];
    const seen = new Set<string>();
    for (const c of canariesQuery.data?.canaries ?? []) {
      seen.add(c.id);
      const name = c.name || c.planted || c.id;
      const label = name === c.id ? `${c.id} (canary)` : `${name} (${c.id}, canary)`;
      items.push({ id: c.id, label });
    }
    for (const k of keysQuery.data?.keys ?? []) {
      if (seen.has(k.id)) continue;
      seen.add(k.id);
      const label = k.name && k.name !== k.id ? `${k.name} (${k.id})` : k.id;
      items.push({ id: k.id, label });
    }
    items.sort((a, b) => a.label.localeCompare(b.label));
    return items;
  }, [canariesQuery.data, keysQuery.data]);

  const loadStoredHead = useCallback(async () => {
    setLoadingInitial(true);
    setLoadError(null);
    try {
      const page = await api.v1.get("/admin/v1/events", {
        query: {
          key: keyFilter || undefined,
          kind: kindFilter || undefined,
          code: codeFilter || undefined,
          limit: 100,
        },
      });
      setWithheldFromApi(Boolean(page.client_addresses_withheld));
      dispatch({
        type: "seed_stored",
        events: page.events,
        more: page.more,
        nextBefore: page.next_before,
      });
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : "Failed to load stored events.",
      );
    } finally {
      setLoadingInitial(false);
    }
  }, [api, keyFilter, kindFilter, codeFilter]);

  // Initial fetch + SSE live stream lifecycle.
  useEffect(() => {
    let active = true;
    let source: EventSource | null = null;
    let catchupTimer: number | null = null;

    dispatch({ type: "reset" });

    const startStream = () => {
      if (!active || document.hidden || source !== null) return;
      if (typeof EventSource === "undefined") {
        setStreamStatus("disconnected");
        return;
      }
      setStreamStatus("connecting");
      const url = buildFeedStreamURL({
        keyId: keyFilter || undefined,
        kind: kindFilter || undefined,
        code: codeFilter || undefined,
      });
      const es = new EventSource(url);
      source = es;

      es.onopen = () => {
        if (active && source === es) {
          setStreamStatus("live");
        }
      };

      es.addEventListener("request", (ev: MessageEvent<string>) => {
        if (!active) return;
        try {
          const parsed = JSON.parse(ev.data) as ApiEvent;
          if (parsed.client_address_withheld) {
            setWithheldFromApi(true);
          }
          dispatch({ type: "receive_live", event: parsed });
        } catch {
          // Ignore malformed event frames.
        }
      });

      es.addEventListener("dropped", (ev: MessageEvent<string>) => {
        if (!active) return;
        try {
          const parsed = JSON.parse(ev.data) as { missed?: number };
          if (typeof parsed.missed === "number" && parsed.missed > 0) {
            dispatch({ type: "set_dropped", missed: parsed.missed });
          }
        } catch {
          // Ignore malformed dropped frames.
        }
      });

      es.addEventListener("session_ended", () => {
        if (!active) return;
        es.close();
        if (source === es) source = null;
        setStreamStatus("disconnected");
      });

      es.onerror = () => {
        if (!active) return;
        if (es.readyState === EventSource.CLOSED) {
          setStreamStatus("disconnected");
        } else {
          setStreamStatus("connecting");
        }
      };
    };

    const closeStream = () => {
      if (source) {
        source.close();
        source = null;
      }
    };

    const handleVisibility = () => {
      if (!active) return;
      if (document.hidden) {
        closeStream();
        setStreamStatus("paused");
      } else {
        startStream();
        void loadStoredHead();
      }
    };

    document.addEventListener("visibilitychange", handleVisibility);

    if (document.hidden) {
      setStreamStatus("paused");
    } else {
      startStream();
    }
    void loadStoredHead();

    catchupTimer = window.setTimeout(() => {
      if (active) {
        dispatch({ type: "end_catchup" });
      }
    }, 15_000);

    return () => {
      active = false;
      document.removeEventListener("visibilitychange", handleVisibility);
      if (catchupTimer !== null) {
        window.clearTimeout(catchupTimer);
      }
      closeStream();
    };
  }, [keyFilter, kindFilter, codeFilter, refreshNonce, loadStoredHead]);

  // Auto-pause when the operator scrolls past the top of the feed table.
  useEffect(() => {
    const tbody = tbodyRef.current;
    if (!tbody) return;
    // The page scrolls the window; on phones a sticky top bar covers the top edge.
    const topBar = document.querySelector<HTMLElement>("[data-app-topbar]");

    const checkScroll = () => {
      const currentTbody = tbodyRef.current;
      if (!currentTbody || state.rows.length === 0) {
        dispatch({ type: "set_scrolled_down", scrolledDown: false });
        return;
      }
      const barBottom = topBar ? topBar.getBoundingClientRect().bottom : 0;
      const containerTop = Math.max(barBottom, 0);
      const tbodyTop = currentTbody.getBoundingClientRect().top;
      dispatch({
        type: "set_scrolled_down",
        scrolledDown: tbodyTop < containerTop - 4,
      });
    };

    window.addEventListener("scroll", checkScroll, { passive: true });
    return () => window.removeEventListener("scroll", checkScroll);
  }, [state.rows.length]);

  const handleLoadOlder = async () => {
    if (!state.more || !state.nextBefore || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const page = await api.v1.get("/admin/v1/events", {
        query: {
          key: keyFilter || undefined,
          kind: kindFilter || undefined,
          code: codeFilter || undefined,
          before: state.nextBefore,
          limit: 100,
        },
      });
      if (page.client_addresses_withheld) {
        setWithheldFromApi(true);
      }
      dispatch({
        type: "append_older",
        events: page.events,
        more: page.more,
        nextBefore: page.next_before,
      });
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : "Failed to load older events.",
      );
    } finally {
      setLoadingOlder(false);
    }
  };

  const handleRefresh = () => {
    setRefreshNonce((n) => n + 1);
  };

  const handleFlushPill = () => {
    dispatch({ type: "flush_buffered" });
    topAnchorRef.current?.scrollIntoView({ block: "nearest" });
  };

  const handleRowClick = (e: MouseEvent<HTMLTableRowElement>, rowKey: string) => {
    const target = e.target as HTMLElement | null;
    if (target?.closest("a, button")) {
      return;
    }
    dispatch({
      type: "select_row",
      rowKey: state.selectedRowKey === rowKey ? null : rowKey,
    });
  };

  const showClientAddresses =
    settingsQuery.data?.expose_client_addresses === true ||
    (settingsQuery.data === undefined &&
      state.rows.some((r) => Boolean(r.event.client_address)));

  const engaged = isFeedEngaged(state);
  const selectedRow = state.selectedRowKey
    ? state.rows.find((r) => r.rowKey === state.selectedRowKey) ?? null
    : null;
  // When, Key, From, Request, Outcome, plus Client address when shown.
  const columnCount = showClientAddresses ? 6 : 5;

  const hasActiveFilter = Boolean(keyFilter || kindFilter || codeFilter);
  const codeOptions = useMemo(() => {
    if (!codeFilter || REFUSAL_CODES.includes(codeFilter)) {
      return REFUSAL_CODES;
    }
    return [codeFilter, ...REFUSAL_CODES];
  }, [codeFilter]);

  const streamBadgeVariant =
    streamStatus === "live"
      ? "success"
      : streamStatus === "connecting" || streamStatus === "paused"
        ? "warn"
        : "neutral";

  return (
    <div className="space-y-4" ref={topAnchorRef}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Live Event Feed</h1>
          <p className="text-sm text-[var(--muted-fg)]">
            Real-time proxy traffic, newest first. Request and response content is never
            recorded.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={streamBadgeVariant} data-testid="feed-stream-status">
            <Activity className="h-3 w-3" aria-hidden="true" />
            <span>
              {streamStatus === "live"
                ? "Feed live"
                : streamStatus === "connecting"
                  ? "Connecting…"
                  : streamStatus === "paused"
                    ? "Tab paused"
                    : "Disconnected"}
            </span>
          </Badge>

          <Button
            variant={state.manualPaused ? "primary" : "outline"}
            size="sm"
            data-testid="feed-pause-toggle"
            onClick={() =>
              dispatch({ type: "set_manual_paused", paused: !state.manualPaused })
            }
          >
            {state.manualPaused ? (
              <>
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Resume</span>
              </>
            ) : (
              <>
                <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Pause</span>
              </>
            )}
          </Button>

          <Button
            variant="outline"
            size="sm"
            onClick={handleRefresh}
            disabled={loadingInitial}
          >
            <RefreshCw
              className={cn("h-3.5 w-3.5", loadingInitial && "animate-spin")}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </Button>
        </div>
      </div>

      {/* Filters (folded on phones so the feed shows first; no card around the toggle there) */}
      <Card className="border-0 bg-transparent shadow-none sm:border sm:bg-[var(--card)] sm:shadow-xs">
        <CardContent className="p-0 sm:p-5">
          <Button
            variant="outline"
            size="sm"
            className="w-full justify-between sm:hidden"
            aria-expanded={filtersOpen}
            aria-controls="feed-filters"
            onClick={() => setFiltersOpen((v) => !v)}
          >
            <span>
              Filters
              {hasActiveFilter
                ? ` (${[keyFilter, kindFilter, codeFilter].filter(Boolean).length} on)`
                : ""}
            </span>
            <ChevronRight
              className={cn("h-4 w-4 transition-transform", filtersOpen && "rotate-90")}
              aria-hidden="true"
            />
          </Button>
          <div
            id="feed-filters"
            className={cn(
              "gap-4 items-end sm:grid sm:grid-cols-2 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]",
              filtersOpen ? "mt-4 grid sm:mt-0" : "hidden",
            )}
          >
            <div className="space-y-1.5">
              <Label htmlFor="feed-key-filter">Key</Label>
              <Select
                value={keyFilter || ALL_OPTION}
                onValueChange={(val) => setKeyFilter(val === ALL_OPTION ? "" : val)}
              >
                <SelectTrigger id="feed-key-filter">
                  <SelectValue placeholder="All keys" />
                </SelectTrigger>
                <SelectContent className="max-h-72">
                  <SelectItem value={ALL_OPTION}>All keys</SelectItem>
                  {keyOptions.map((opt) => (
                    <SelectItem key={opt.id} value={opt.id}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="feed-outcome-filter">Outcome</Label>
              <Select
                value={kindFilter || ALL_OPTION}
                onValueChange={(val) => {
                  const nextKind = val === ALL_OPTION ? "" : val;
                  setKindFilter(nextKind);
                  if (nextKind === "forwarded") {
                    setCodeFilter("");
                  }
                }}
              >
                <SelectTrigger id="feed-outcome-filter">
                  <SelectValue placeholder="All outcomes" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_OPTION}>All outcomes</SelectItem>
                  <SelectItem value="forwarded">Forwarded</SelectItem>
                  <SelectItem value="refused">Refused</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="feed-code-filter">Refusal code</Label>
              <Select
                value={codeFilter || ALL_OPTION}
                onValueChange={(val) => {
                  const nextCode = val === ALL_OPTION ? "" : val;
                  setCodeFilter(nextCode);
                  if (nextCode && kindFilter === "forwarded") {
                    setKindFilter("refused");
                  }
                }}
              >
                <SelectTrigger id="feed-code-filter">
                  <SelectValue placeholder="All codes" />
                </SelectTrigger>
                <SelectContent className="max-h-72">
                  <SelectItem value={ALL_OPTION}>All codes</SelectItem>
                  {codeOptions.map((code) => (
                    <SelectItem key={code} value={code}>
                      {code}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-center gap-2">
              {hasActiveFilter && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setKeyFilter("");
                    setKindFilter("");
                    setCodeFilter("");
                  }}
                >
                  Clear filters
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Banners (fixed slot above table so buffered/dropped notices stay clear) */}
      {loadError && (
        <Alert variant="danger" data-testid="feed-error-banner">
          {loadError}
        </Alert>
      )}

      {state.droppedCount > 0 && (
        <Alert
          variant="warn"
          data-testid="feed-dropped-banner"
          className="flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-[var(--warn)] shrink-0" aria-hidden="true" />
            <span>
              <strong>
                {state.droppedCount} {state.droppedCount === 1 ? "request" : "requests"} missed
              </strong>{" "}
              while this browser feed fell behind. All events are still stored in kman.
            </span>
          </div>
          <Button variant="outline" size="sm" onClick={handleRefresh}>
            Load newest
          </Button>
        </Alert>
      )}

      {!showClientAddresses && (withheldFromApi || settingsQuery.data?.expose_client_addresses === false) && (
        <Alert
          variant="info"
          data-testid="feed-addresses-hidden"
          className="flex flex-wrap items-center justify-between gap-2"
        >
          <span className="flex items-center gap-2 text-xs">
            <EyeOff className="h-3.5 w-3.5 text-[var(--muted-fg)] shrink-0" aria-hidden="true" />
            <span>
              Client addresses are hidden because the{" "}
              <strong className="font-semibold">Expose client addresses</strong> setting is off.
            </span>
          </span>
          <Link
            to="/settings"
            className="text-xs font-medium text-[var(--accent)] hover:underline"
          >
            Configure in Settings
          </Link>
        </Alert>
      )}

      {/* Status & Pause/Buffer Strip */}
      <div
        className={cn(
          "flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] px-3.5 py-2 text-xs sm:flex",
          state.manualPaused || engaged || state.buffered.length > 0 ? "flex" : "hidden",
        )}
      >
        <div className="flex flex-wrap items-center gap-2 text-[var(--muted-fg)]">
          {state.manualPaused ? (
            <span data-testid="feed-paused-held" className="font-medium text-[var(--fg)]">
              Paused — {state.buffered.length} new while paused
            </span>
          ) : engaged ? (
            <span data-testid="feed-auto-paused" className="font-medium text-[var(--fg)]">
              Auto-paused while inspecting rows
              {state.buffered.length > 0 ? ` (${state.buffered.length} buffered)` : ""}
            </span>
          ) : (
            <span data-testid="feed-state-text">
              {state.trimmed
                ? `Showing the newest ${state.maxRows} requests live.`
                : "New requests appear at the top as they happen."}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {!state.manualPaused && state.buffered.length > 0 && (
            <Button
              variant="primary"
              size="sm"
              data-testid="feed-buffered-pill"
              onClick={handleFlushPill}
            >
              {state.buffered.length} new — Show now
            </Button>
          )}
        </div>
      </div>

      {/* Feed Table */}
      <Card>
        <div className="overflow-x-auto">
          <table className="block w-full border-collapse text-left text-sm sm:table">
            <caption className="sr-only">Live requests seen by kman, newest first</caption>
            <thead className="hidden sm:table-header-group">
              <tr className="border-b border-[var(--border)] bg-[var(--muted)]/50 text-xs uppercase tracking-wide text-[var(--muted-fg)]">
                <th scope="col" className="px-4 py-2.5 font-medium">
                  When
                </th>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Key &amp; Client
                </th>
                <th scope="col" className="hidden px-4 py-2.5 font-medium sm:table-cell">
                  From
                </th>
                {showClientAddresses && (
                  <th scope="col" className="hidden px-4 py-2.5 font-medium lg:table-cell">
                    Client address
                  </th>
                )}
                <th scope="col" className="hidden px-4 py-2.5 font-medium md:table-cell">
                  Request
                </th>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Outcome &amp; Alerts
                </th>
              </tr>
            </thead>
            <tbody
              ref={tbodyRef}
              className="block sm:table-row-group"
              data-testid="feed-tbody"
              onMouseEnter={() => dispatch({ type: "set_hovered", hovered: true })}
              onMouseLeave={() => dispatch({ type: "set_hovered", hovered: false })}
              onFocusCapture={() =>
                dispatch({ type: "set_focused_within", focused: true })
              }
              onBlurCapture={(e) => {
                const nextFocus = e.relatedTarget as Node | null;
                if (!nextFocus || !e.currentTarget.contains(nextFocus)) {
                  dispatch({ type: "set_focused_within", focused: false });
                }
              }}
            >
              {state.rows.map((row) => {
                const ev = row.event;
                const mark = evaluateEventMark(ev, markContext);
                const isSelected = state.selectedRowKey === row.rowKey;
                const place = formatPlace(ev);
                const keyDisplay =
                  ev.key_name || ev.planted || ev.key_id || "(no key)";

                return (
                  <Fragment key={row.rowKey}>
                  <tr
                    data-testid="feed-row"
                    data-selected={isSelected ? "true" : undefined}
                    onClick={(e) => handleRowClick(e, row.rowKey)}
                    className={cn(
                      "flex flex-wrap border-b border-[var(--border)] last:border-b-0 cursor-pointer transition-colors align-top sm:table-row",
                      isSelected
                        ? "bg-[var(--accent)]/10"
                        : mark?.tone === "danger"
                          ? "bg-[var(--danger-bg)]/40 hover:bg-[var(--danger-bg)]/60"
                          : mark?.tone === "warn"
                            ? "bg-[var(--warn-bg)]/40 hover:bg-[var(--warn-bg)]/60"
                            : "hover:bg-[var(--muted)]/50",
                    )}
                  >
                    <td className="block w-28 shrink-0 px-3 pt-3 pb-1 whitespace-nowrap sm:table-cell sm:w-auto sm:px-4 sm:py-3">
                      <div className="flex items-center gap-1.5 font-medium text-[var(--fg)]">
                        <button
                          type="button"
                          data-testid="feed-row-toggle"
                          aria-expanded={isSelected}
                          aria-label={isSelected ? "Hide request details" : "Show request details"}
                          onClick={() =>
                            dispatch({
                              type: "select_row",
                              rowKey: isSelected ? null : row.rowKey,
                            })
                          }
                          className="-ml-1.5 inline-flex h-7 w-7 items-center justify-center rounded text-[var(--muted-fg)] hover:bg-[var(--muted)] hover:text-[var(--fg)] focus-visible:outline-2 focus-visible:outline-[var(--accent)] cursor-pointer"
                        >
                          <ChevronRight
                            className={cn("h-4 w-4 transition-transform", isSelected && "rotate-90")}
                            aria-hidden="true"
                          />
                        </button>
                        <span>{formatRelativeTime(ev.time, nowMs)}</span>
                      </div>
                      <time
                        dateTime={ev.time}
                        title={ev.time}
                        className="block pl-6 text-xs text-[var(--muted-fg)]"
                      >
                        {formatUTCClock(ev.time)}
                      </time>
                    </td>

                    <td className="block min-w-0 flex-1 px-3 pt-3 pb-1 sm:table-cell sm:min-w-[11rem] sm:px-4 sm:py-3">
                      <div className="font-medium [overflow-wrap:anywhere]">
                        {ev.key_id && !ev.unidentified_key ? (
                          <Link
                            to={
                              markContext.canaryIds.has(ev.key_id)
                                ? "/canaries"
                                : `/keys/${encodeURIComponent(ev.key_id)}`
                            }
                            className="text-[var(--accent)] hover:underline"
                          >
                            {keyDisplay}
                          </Link>
                        ) : (
                          <span className="text-[var(--muted-fg)]">(no key)</span>
                        )}
                      </div>
                      <div className="text-xs text-[var(--muted-fg)] sm:whitespace-nowrap">
                        {formatClient(ev.client)}
                      </div>
                      {place && (
                        <div className="text-xs text-[var(--muted-fg)] sm:hidden">{place}</div>
                      )}
                    </td>

                    <td className="hidden px-4 py-3 sm:table-cell">
                      <div className="text-[var(--fg)]">
                        {place || (
                          <span className="text-[var(--muted-fg)]">Place unknown</span>
                        )}
                      </div>
                    </td>

                    {showClientAddresses && (
                      <td className="hidden px-4 py-3 font-mono text-xs whitespace-nowrap lg:table-cell">
                        {ev.client_address || (
                          <span className="text-[var(--muted-fg)]">—</span>
                        )}
                      </td>
                    )}

                    {/* Phones show the request under the key; tablets hide it; desktops give it a column. */}
                    <td className="block w-full px-3 pb-1 pl-9 sm:hidden md:table-cell md:w-auto md:px-4 md:py-3">
                      <div className="font-mono text-xs text-[var(--fg)] [overflow-wrap:anywhere] md:whitespace-nowrap md:[overflow-wrap:normal]">
                        {ev.operation || "—"}
                      </div>
                      {ev.model && (
                        <div className="text-xs text-[var(--muted-fg)]">{ev.model}</div>
                      )}
                    </td>

                    <td className="block w-full px-3 pt-1 pb-3 pl-9 sm:table-cell sm:w-auto sm:px-4 sm:py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {ev.kind === "forwarded" ? (
                          <Badge variant="success">
                            {ev.status ? `${ev.status} Forwarded` : "Forwarded"}
                          </Badge>
                        ) : (
                          <Badge variant="warn">
                            {ev.status ? `${ev.status} Refused` : "Refused"}
                          </Badge>
                        )}

                        {mark?.kind === "canary" && (
                          <Badge variant="danger">
                            <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                            <span>{mark.label}</span>
                          </Badge>
                        )}

                        {mark?.incidentId !== undefined && mark.to && (
                          <Link to={mark.to} className="inline-flex">
                            <Badge variant="danger" className="hover:opacity-90">
                              <AlertTriangle className="h-3 w-3" aria-hidden="true" />
                              <span>Incident #{mark.incidentId}</span>
                            </Badge>
                          </Link>
                        )}

                        {mark?.kind === "canary" && !mark.incidentId && mark.to && (
                          <Link
                            to={mark.to}
                            className="text-xs font-medium text-[var(--danger)] hover:underline"
                          >
                            View canaries
                          </Link>
                        )}

                        {ev.refusal_code && (
                          <Badge variant="neutral" className="font-mono">
                            {ev.refusal_code}
                          </Badge>
                        )}
                      </div>

                      {mark?.detail && (
                        <div className="mt-1 text-xs text-[var(--muted-fg)]">
                          {mark.detail}
                        </div>
                      )}
                      {!mark?.detail && ev.refusal_code && (
                        <div className="mt-1 text-xs text-[var(--muted-fg)]">
                          {refusalDescription(ev.refusal_code)}
                        </div>
                      )}
                    </td>
                  </tr>
                  {isSelected && selectedRow && (
                    <tr data-testid="feed-row-inspector" className="block bg-[var(--accent)]/5 sm:table-row">
                      <td colSpan={columnCount} className="block px-3 pb-4 pt-1 sm:table-cell sm:px-4">
                        <div className="rounded-lg border border-[var(--border)] bg-[var(--card)] p-3">
                          <div className="mb-2 flex items-start justify-between gap-3">
                            <div>
                              <p className="text-sm font-semibold">Request details</p>
                            </div>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => dispatch({ type: "select_row", rowKey: null })}
                            >
                              Close
                            </Button>
                          </div>
                          <div className="mb-3 flex flex-wrap gap-2" data-testid="feed-inspector-actions">
                            {mark?.incidentId !== undefined && (
                              <Button asChild size="sm" variant="danger">
                                <Link to={`/incidents/${mark.incidentId}`}>
                                  Open incident #{mark.incidentId}
                                </Link>
                              </Button>
                            )}
                            {ev.key_id && !ev.unidentified_key && (
                              <Button asChild size="sm" variant="outline">
                                <Link
                                  to={
                                    markContext.canaryIds.has(ev.key_id)
                                      ? "/canaries"
                                      : `/keys/${encodeURIComponent(ev.key_id)}`
                                  }
                                >
                                  {markContext.canaryIds.has(ev.key_id)
                                    ? "View canary keys"
                                    : "Open key"}
                                </Link>
                              </Button>
                            )}
                            {ev.key_id && !ev.unidentified_key && keyFilter !== ev.key_id && (
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => setKeyFilter(ev.key_id!)}
                              >
                                Show only this key
                              </Button>
                            )}
                          </div>
                          <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3 [overflow-wrap:anywhere]">
                            <div>
                              <dt className="text-xs font-medium text-[var(--muted-fg)]">Timestamp</dt>
                              <dd className="text-xs" title={selectedRow.event.time}>{formatDateTime(selectedRow.event.time)}</dd>
                            </div>
                            <div>
                              <dt className="text-xs font-medium text-[var(--muted-fg)]">
                                {ev.key_id && markContext.canaryIds.has(ev.key_id)
                                  ? "Canary key"
                                  : "Virtual key"}
                              </dt>
                              <dd>
                                {selectedRow.event.key_name ||
                                  selectedRow.event.key_id ||
                                  "(unidentified)"}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-xs font-medium text-[var(--muted-fg)]">Client</dt>
                              <dd>{formatClient(selectedRow.event.client)}</dd>
                            </div>
                            <div>
                              <dt className="text-xs font-medium text-[var(--muted-fg)]">Operation</dt>
                              <dd className="font-mono text-xs">
                                {selectedRow.event.operation || "—"}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-xs font-medium text-[var(--muted-fg)]">Model</dt>
                              <dd>{selectedRow.event.model || "—"}</dd>
                            </div>
                            <div>
                              <dt className="text-xs font-medium text-[var(--muted-fg)]">Outcome</dt>
                              <dd>
                                {selectedRow.event.kind}
                                {selectedRow.event.status ? ` (${selectedRow.event.status})` : ""}
                                {selectedRow.event.refusal_code
                                  ? ` · ${selectedRow.event.refusal_code}`
                                  : ""}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-xs font-medium text-[var(--muted-fg)]">Location</dt>
                              <dd>{formatPlace(selectedRow.event) || "Unknown"}</dd>
                            </div>
                            {showClientAddresses && selectedRow.event.client_address && (
                              <div>
                                <dt className="text-xs font-medium text-[var(--muted-fg)]">
                                  Client address
                                </dt>
                                <dd className="font-mono text-xs">
                                  {selectedRow.event.client_address}
                                </dd>
                              </div>
                            )}
                            {selectedRow.event.planted && (
                              <div>
                                <dt className="text-xs font-medium text-[var(--muted-fg)]">
                                  Canary planted location
                                </dt>
                                <dd>{selectedRow.event.planted}</dd>
                              </div>
                            )}
                          </dl>
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>

          {state.rows.length === 0 && (
            <div
              data-testid="feed-empty"
              className="p-8 text-center text-sm text-[var(--muted-fg)]"
            >
              {loadingInitial
                ? "Loading recent events…"
                : hasActiveFilter
                  ? "No requests match these filters yet. Matching live requests will appear automatically."
                  : "No requests recorded yet. Requests sent through the proxy appear here in real time."}
            </div>
          )}
        </div>
      </Card>

      {state.more && state.nextBefore !== undefined && (
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleLoadOlder()}
            disabled={loadingOlder}
          >
            {loadingOlder ? "Loading older events…" : "Load older events"}
          </Button>
        </div>
      )}

    </div>
  );
}
