import { useQuery } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  FileJson,
  FileSpreadsheet,
  Radio,
  Search,
} from "lucide-react";
import { Fragment, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../auth/AuthProvider.tsx";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent } from "../components/ui/card.tsx";
import { Input } from "../components/ui/input.tsx";
import { Label } from "../components/ui/label.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select.tsx";
import {
  auditActionLabel,
  auditTargetDisplay,
  computeAuditDiff,
  formatAuditCSV,
  formatAuditJSON,
  matchesAuditSearch,
  type AuditEntry,
} from "./auditHelpers.ts";

const ALL_OPTION = "__all__";
const MAX_EXPORT_PAGES = 10;

function formatTimestamp(isoTime: string): string {
  const d = new Date(isoTime);
  if (Number.isNaN(d.getTime())) return isoTime;
  return d.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function triggerBlobDownload(
  content: string,
  mimeType: string,
  filename: string,
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.className = "sr-only";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

export function AuditPage() {
  const { api } = useAuth();

  const [actorFilter, setActorFilter] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [pageSize, setPageSize] = useState(25);
  const [beforeCursor, setBeforeCursor] = useState<number | undefined>(undefined);
  const [cursorHistory, setCursorHistory] = useState<Array<number | undefined>>([]);
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set());
  const [exportingFormat, setExportingFormat] = useState<"json" | "csv" | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const namesQuery = useQuery({
    queryKey: ["audit", "names"],
    queryFn: () => api.v1.get("/admin/v1/audit/names"),
  });

  const auditQuery = useQuery({
    queryKey: [
      "audit",
      "list",
      {
        actor: actorFilter,
        action: actionFilter,
        before: beforeCursor ?? 0,
        limit: pageSize,
      },
    ],
    queryFn: () =>
      api.v1.get("/admin/v1/audit", {
        query: {
          latest: beforeCursor === undefined ? true : undefined,
          before: beforeCursor,
          limit: pageSize,
          actor: actorFilter || undefined,
          action: actionFilter || undefined,
        },
      }),
  });

  const rawEntries = auditQuery.data?.entries ?? [];
  const newestFirstEntries = useMemo(
    () => [...rawEntries].reverse(),
    [rawEntries],
  );

  const displayedEntries = useMemo(
    () =>
      newestFirstEntries.filter((entry) =>
        matchesAuditSearch(entry, searchQuery),
      ),
    [newestFirstEntries, searchQuery],
  );

  const actorOptions = useMemo(() => {
    const set = new Set(namesQuery.data?.actors ?? []);
    if (actorFilter) set.add(actorFilter);
    return Array.from(set).sort();
  }, [namesQuery.data, actorFilter]);

  const actionOptions = useMemo(() => {
    const set = new Set(namesQuery.data?.actions ?? []);
    if (actionFilter) set.add(actionFilter);
    return Array.from(set).sort();
  }, [namesQuery.data, actionFilter]);

  const handleActorChange = (val: string) => {
    setActorFilter(val === ALL_OPTION ? "" : val);
    setBeforeCursor(undefined);
    setCursorHistory([]);
  };

  const handleActionChange = (val: string) => {
    setActionFilter(val === ALL_OPTION ? "" : val);
    setBeforeCursor(undefined);
    setCursorHistory([]);
  };

  const handlePageSizeChange = (val: string) => {
    const parsed = Number.parseInt(val, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      setPageSize(parsed);
      setBeforeCursor(undefined);
      setCursorHistory([]);
    }
  };

  const handleOlderPage = () => {
    if (!auditQuery.data?.more || rawEntries.length === 0) return;
    // Backend returns oldest-first, so index 0 holds the smallest ID on this page.
    const oldestId = rawEntries[0]!.id;
    setCursorHistory((prev) => [...prev, beforeCursor]);
    setBeforeCursor(oldestId);
  };

  const handleNewerPage = () => {
    if (cursorHistory.length === 0) return;
    const prev = cursorHistory[cursorHistory.length - 1];
    setCursorHistory((stack) => stack.slice(0, -1));
    setBeforeCursor(prev);
  };

  const handleBackToNewest = () => {
    setCursorHistory([]);
    setBeforeCursor(undefined);
  };

  const toggleExpanded = (id: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleExport = async (format: "json" | "csv") => {
    setExportingFormat(format);
    setExportError(null);
    try {
      const collected: AuditEntry[] = [];
      const seen = new Set<number>();
      let cursor: number | undefined;

      for (let pageIndex = 0; pageIndex < MAX_EXPORT_PAGES; pageIndex++) {
        const page = await api.v1.get("/admin/v1/audit", {
          query: {
            latest: cursor === undefined ? true : undefined,
            before: cursor,
            limit: 1000,
            actor: actorFilter || undefined,
            action: actionFilter || undefined,
          },
        });
        if (page.entries.length === 0) break;

        for (let i = page.entries.length - 1; i >= 0; i--) {
          const entry = page.entries[i]!;
          if (!seen.has(entry.id)) {
            seen.add(entry.id);
            collected.push(entry);
          }
        }
        if (!page.more) break;
        const nextCursor = page.entries[0]!.id;
        if (cursor !== undefined && nextCursor >= cursor) break;
        cursor = nextCursor;
      }

      const filtered = collected.filter((e) =>
        matchesAuditSearch(e, searchQuery),
      );
      const stamp = new Date().toISOString().slice(0, 10);
      if (format === "json") {
        triggerBlobDownload(
          formatAuditJSON(filtered),
          "application/json;charset=utf-8",
          `kman-audit-${stamp}.json`,
        );
      } else {
        triggerBlobDownload(
          formatAuditCSV(filtered),
          "text/csv;charset=utf-8",
          `kman-audit-${stamp}.csv`,
        );
      }
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : "Failed to export audit entries.",
      );
    } finally {
      setExportingFormat(null);
    }
  };

  const hasFilters = Boolean(actorFilter || actionFilter || searchQuery);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Audit Log</h1>
          <p className="text-sm text-[var(--muted-fg)]">
            Every audited change to kman, newest first, with actor, action, and
            before/after diffs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            data-testid="audit-export-json"
            disabled={exportingFormat !== null}
            onClick={() => void handleExport("json")}
          >
            <FileJson className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {exportingFormat === "json" ? "Exporting…" : "Export JSON"}
            </span>
          </Button>
          <Button
            variant="outline"
            size="sm"
            data-testid="audit-export-csv"
            disabled={exportingFormat !== null}
            onClick={() => void handleExport("csv")}
          >
            <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              {exportingFormat === "csv" ? "Exporting…" : "Export CSV"}
            </span>
          </Button>
        </div>
      </div>

      {/* Filters & Search */}
      <Card>
        <CardContent className="pt-5">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5 items-end">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="audit-search">Search</Label>
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-[var(--muted-fg)]"
                  aria-hidden="true"
                />
                <Input
                  id="audit-search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search actor, action, target, IP, or diff…"
                  className="pl-8"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="audit-actor-filter">Actor</Label>
              <Select
                value={actorFilter || ALL_OPTION}
                onValueChange={handleActorChange}
              >
                <SelectTrigger id="audit-actor-filter">
                  <SelectValue placeholder="All actors" />
                </SelectTrigger>
                <SelectContent className="max-h-72">
                  <SelectItem value={ALL_OPTION}>All actors</SelectItem>
                  {actorOptions.map((actor) => (
                    <SelectItem key={actor} value={actor}>
                      {actor}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="audit-action-filter">Action</Label>
              <Select
                value={actionFilter || ALL_OPTION}
                onValueChange={handleActionChange}
              >
                <SelectTrigger id="audit-action-filter">
                  <SelectValue placeholder="All actions" />
                </SelectTrigger>
                <SelectContent className="max-h-72">
                  <SelectItem value={ALL_OPTION}>All actions</SelectItem>
                  {actionOptions.map((action) => {
                    const label = auditActionLabel(action);
                    const text =
                      label !== action ? `${label} (${action})` : action;
                    return (
                      <SelectItem key={action} value={action}>
                        {text}
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-end gap-2">
              <div className="space-y-1.5 flex-1">
                <Label htmlFor="audit-page-size">Page size</Label>
                <Select
                  value={String(pageSize)}
                  onValueChange={handlePageSizeChange}
                >
                  <SelectTrigger id="audit-page-size">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="25">25</SelectItem>
                    <SelectItem value="50">50</SelectItem>
                    <SelectItem value="100">100</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              {hasFilters && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setActorFilter("");
                    setActionFilter("");
                    setSearchQuery("");
                    setBeforeCursor(undefined);
                    setCursorHistory([]);
                  }}
                >
                  Clear
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {auditQuery.isError && (
        <Alert variant="danger">
          {auditQuery.error instanceof Error
            ? auditQuery.error.message
            : "Failed to load audit log."}
        </Alert>
      )}

      {exportError && <Alert variant="danger">{exportError}</Alert>}

      {/* Status & Cursor Info Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--card)] px-3.5 py-2 text-xs">
        <div className="flex items-center gap-2 text-[var(--muted-fg)]">
          {beforeCursor === undefined ? (
            <Badge variant="success" data-testid="audit-live-badge">
              <Radio className="h-3 w-3" aria-hidden="true" />
              <span>Live updates active</span>
            </Badge>
          ) : (
            <span data-testid="audit-cursor-status">
              Viewing entries older than <strong>#{beforeCursor}</strong>
            </span>
          )}
          <span>
            Showing {displayedEntries.length}
            {searchQuery.trim()
              ? ` of ${newestFirstEntries.length} loaded`
              : ""}{" "}
            {displayedEntries.length === 1 ? "entry" : "entries"}
          </span>
        </div>

        <div className="flex items-center gap-2 text-[var(--muted-fg)]">
          <Download className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Exports include all entries matching active filters</span>
        </div>
      </div>

      {/* Audit Table */}
      <Card>
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <caption className="sr-only">Audit entries, newest first</caption>
            <thead>
              <tr className="border-b border-[var(--border)] bg-[var(--muted)]/50 text-xs uppercase tracking-wide text-[var(--muted-fg)]">
                <th scope="col" className="px-4 py-2.5 font-medium">
                  When &amp; Entry
                </th>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Actor
                </th>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Action
                </th>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Target
                </th>
                <th scope="col" className="px-4 py-2.5 font-medium">
                  Details
                </th>
              </tr>
            </thead>
            <tbody>
              {displayedEntries.map((entry) => {
                const target = auditTargetDisplay(entry);
                const diffs = computeAuditDiff(entry.before, entry.after);
                const hasDiffContent =
                  diffs.length > 0 ||
                  entry.before !== undefined ||
                  entry.after !== undefined;
                const isExpanded = expandedIds.has(entry.id);

                return (
                  <Fragment key={entry.id}>
                    <tr
                      data-testid="audit-row"
                      className="border-b border-[var(--border)] last:border-b-0 hover:bg-[var(--muted)]/40 align-top"
                    >
                      <td className="px-4 py-3 whitespace-nowrap">
                        <time
                          dateTime={entry.time}
                          className="block font-medium text-[var(--fg)]"
                        >
                          {formatTimestamp(entry.time)}
                        </time>
                        <span className="font-mono text-xs text-[var(--muted-fg)]">
                          #{entry.id}
                        </span>
                      </td>

                      <td className="px-4 py-3">
                        <div className="font-medium text-[var(--fg)]">
                          {entry.actor}
                        </div>
                        {entry.client_ip && (
                          <div className="font-mono text-xs text-[var(--muted-fg)]">
                            from {entry.client_ip}
                          </div>
                        )}
                      </td>

                      <td className="px-4 py-3">
                        <div className="font-medium text-[var(--fg)]">
                          {auditActionLabel(entry.action)}
                        </div>
                        <code className="text-xs text-[var(--muted-fg)]">
                          {entry.action}
                        </code>
                      </td>

                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs uppercase tracking-wide text-[var(--muted-fg)]">
                            {target.kindLabel}
                          </span>
                          {target.to ? (
                            <Link
                              to={target.to}
                              className="font-medium text-[var(--accent)] hover:underline"
                            >
                              {target.label || target.kindLabel}
                            </Link>
                          ) : (
                            <span className="font-medium text-[var(--fg)]">
                              {target.label}
                            </span>
                          )}
                        </div>
                        {target.subId && (
                          <div className="font-mono text-xs text-[var(--muted-fg)]">
                            {target.subId}
                          </div>
                        )}
                        {entry.incident_id !== undefined &&
                          entry.incident_id !== 0 &&
                          entry.target_kind !== "incident" && (
                            <div className="mt-0.5 text-xs">
                              <Link
                                to={`/incidents/${entry.incident_id}`}
                                className="text-[var(--accent)] hover:underline"
                              >
                                for incident #{entry.incident_id}
                              </Link>
                            </div>
                          )}
                      </td>

                      <td className="px-4 py-3 whitespace-nowrap">
                        {hasDiffContent ? (
                          <Button
                            variant="outline"
                            size="sm"
                            aria-expanded={isExpanded}
                            data-testid={`audit-expand-${entry.id}`}
                            onClick={() => toggleExpanded(entry.id)}
                          >
                            {isExpanded ? (
                              <>
                                <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Hide diff</span>
                              </>
                            ) : (
                              <>
                                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>
                                  Inspect diff
                                  {diffs.length > 0 ? ` (${diffs.length})` : ""}
                                </span>
                              </>
                            )}
                          </Button>
                        ) : (
                          <span className="text-xs text-[var(--muted-fg)]">—</span>
                        )}
                      </td>
                    </tr>

                    {isExpanded && hasDiffContent && (
                      <tr
                        data-testid={`audit-diff-${entry.id}`}
                        className="border-b border-[var(--border)] bg-[var(--muted)]/30"
                      >
                        <td colSpan={5} className="px-4 py-3">
                          <div className="space-y-3">
                            {diffs.length > 0 && (
                              <dl className="grid gap-2 sm:grid-cols-2">
                                {diffs.map((diff) => (
                                  <div
                                    key={diff.field}
                                    className="rounded-md border border-[var(--border)] bg-[var(--card)] p-2.5 text-xs"
                                  >
                                    <dt className="font-mono font-semibold text-[var(--fg)]">
                                      {diff.field}
                                    </dt>
                                    <dd className="mt-1 space-y-1 font-mono break-all">
                                      {diff.beforeText !== undefined && (
                                        <div className="text-[var(--danger)]">
                                          <span className="font-semibold select-none">
                                            -{" "}
                                          </span>
                                          <span>{diff.beforeText}</span>
                                        </div>
                                      )}
                                      {diff.afterText !== undefined && (
                                        <div className="text-[var(--ok)]">
                                          <span className="font-semibold select-none">
                                            +{" "}
                                          </span>
                                          <span>{diff.afterText}</span>
                                        </div>
                                      )}
                                    </dd>
                                  </div>
                                ))}
                              </dl>
                            )}

                            <div className="grid gap-3 md:grid-cols-2">
                              {entry.before !== undefined && (
                                <div className="space-y-1">
                                  <div className="text-xs font-medium text-[var(--muted-fg)]">
                                    Before JSON
                                  </div>
                                  <pre className="max-h-48 overflow-auto rounded-md border border-[var(--border)] bg-[var(--card)] p-2.5 text-xs">
                                    {JSON.stringify(entry.before, null, 2)}
                                  </pre>
                                </div>
                              )}
                              {entry.after !== undefined && (
                                <div className="space-y-1">
                                  <div className="text-xs font-medium text-[var(--muted-fg)]">
                                    After JSON
                                  </div>
                                  <pre className="max-h-48 overflow-auto rounded-md border border-[var(--border)] bg-[var(--card)] p-2.5 text-xs">
                                    {JSON.stringify(entry.after, null, 2)}
                                  </pre>
                                </div>
                              )}
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>

          {displayedEntries.length === 0 && (
            <div
              data-testid="audit-empty"
              className="p-8 text-center text-sm text-[var(--muted-fg)]"
            >
              {auditQuery.isLoading
                ? "Loading audit entries…"
                : "No audit entries match the active filters."}
            </div>
          )}
        </div>
      </Card>

      {/* Pagination Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={cursorHistory.length === 0}
            onClick={handleNewerPage}
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            <span>Newer entries</span>
          </Button>
          {beforeCursor !== undefined && (
            <Button variant="ghost" size="sm" onClick={handleBackToNewest}>
              Back to newest
            </Button>
          )}
        </div>

        <Button
          variant="outline"
          size="sm"
          disabled={!auditQuery.data?.more || rawEntries.length === 0}
          onClick={handleOlderPage}
        >
          <span>Older entries</span>
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
