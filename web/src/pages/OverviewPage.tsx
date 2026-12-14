import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  BellOff,
  CheckCircle2,
  Coins,
  KeyRound,
  ShieldAlert,
} from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import type { ApiClient } from "../api/client.ts";
import type { components } from "../api/types.ts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { UsageCharts } from "../components/overview/UsageCharts.tsx";
import {
  buildOverviewSummary,
  formatMoneyMicro,
  formatRelativeTime,
  keyLabel,
  rulesText,
  sanitizeUntrustedText,
} from "../components/overview/overviewLogic.ts";
import { Alert, Badge } from "../components/ui/alert.tsx";
import { Button } from "../components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../components/ui/card.tsx";

type Incident = components["schemas"]["Incident"];

async function fetchAllOpenIncidents(api: ApiClient): Promise<Incident[]> {
  const all: Incident[] = [];
  let before: number | undefined;
  for (let pageIdx = 0; pageIdx < 10; pageIdx += 1) {
    const page = await api.v1.get("/admin/v1/incidents", {
      query: { open: true, limit: 500, before },
    });
    all.push(...page.incidents);
    if (!page.more || page.incidents.length === 0) break;
    before = page.incidents[page.incidents.length - 1]!.id;
  }
  return all;
}

export function severityBadgeVariant(
  severity: string,
): "danger" | "warn" | "accent" | "neutral" {
  switch (severity) {
    case "critical":
    case "high":
      return "danger";
    case "medium":
      return "warn";
    case "low":
      return "accent";
    default:
      return "neutral";
  }
}

export function severityLabel(severity: string): string {
  switch (severity) {
    case "critical":
      return "Critical";
    case "high":
      return "High";
    case "medium":
      return "Medium";
    case "low":
      return "Low";
    default:
      return severity;
  }
}

export function incidentStateBadge(inc: Incident): {
  label: string;
  variant: "danger" | "warn" | "neutral";
} {
  if (inc.state === "open") {
    return { label: "Open", variant: "danger" };
  }
  if (inc.state === "acknowledged") {
    return { label: "Acknowledged", variant: "warn" };
  }
  switch (inc.resolution) {
    case "confirmed":
      return { label: "Resolved: confirmed", variant: "neutral" };
    case "false_positive":
      return { label: "Resolved: false positive", variant: "neutral" };
    case "expired":
      return { label: "Resolved: expired", variant: "neutral" };
    default:
      return { label: "Resolved", variant: "neutral" };
  }
}

function exposureRuleLabel(rule: string): string {
  switch (rule) {
    case "open_to_every_address":
      return "Open to any address";
    case "never_expires":
      return "Never expires";
    case "unused":
      return "Unused 30+ days";
    default:
      return rule.replace(/_/g, " ");
  }
}

function watchingText(keys: number, canaries: number): string {
  const keyWord = keys === 1 ? "1 key" : `${keys} keys`;
  if (canaries === 0) return `Watching ${keyWord}`;
  const canaryWord = canaries === 1 ? "1 canary" : `${canaries} canaries`;
  return `Watching ${keyWord} and ${canaryWord}`;
}

function IncidentRow({ inc, resolved = false }: { inc: Incident; resolved?: boolean }) {
  const st = incidentStateBadge(inc);
  const label = keyLabel(inc.key_name, inc.planted, inc.key_id);
  const subText =
    inc.planted && inc.key_name
      ? `Canary planted at ${sanitizeUntrustedText(inc.planted)}`
      : rulesText(inc.rules);
  const countText =
    inc.detection_count === 1 ? "1 detection" : `${inc.detection_count} detections`;

  return (
    <li>
      <Link
        to={`/incidents/${inc.id}`}
        className={
          resolved
            ? "flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 hover:bg-[var(--muted)]/70 transition-colors"
            : "flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-[var(--muted)]/70 transition-colors"
        }
      >
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-sm">
              <bdi>{label}</bdi>
            </span>
            <Badge variant={severityBadgeVariant(inc.severity)}>
              {severityLabel(inc.severity)}
            </Badge>
            <Badge variant={st.variant}>{st.label}</Badge>
            {!resolved && inc.quiet && <Badge variant="neutral">Quiet</Badge>}
          </div>
          <p className="text-xs text-[var(--muted-fg)]">
            <bdi>{subText}</bdi> · {countText} ·{" "}
            {resolved && inc.resolved_at
              ? `resolved ${formatRelativeTime(inc.resolved_at)}`
              : formatRelativeTime(inc.last_fired_at)}
          </p>
        </div>
        {resolved ? (
          <span className="text-xs text-[var(--muted-fg)]">Incident #{inc.id}</span>
        ) : (
          <span className="text-xs font-medium text-[var(--accent)] inline-flex items-center gap-1 shrink-0">
            Respond
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </span>
        )}
      </Link>
    </li>
  );
}

export function OverviewPage() {
  const { api } = useAuth();
  const [showAllResolved, setShowAllResolved] = useState(false);

  const dailyUsageQuery = useQuery({
    queryKey: ["usage", "daily", 30],
    queryFn: () =>
      api.v1.get("/admin/v1/usage", {
        query: { granularity: "daily", days: 30 },
      }),
  });

  const hourlyUsageQuery = useQuery({
    queryKey: ["usage", "hourly", 24],
    queryFn: () =>
      api.v1.get("/admin/v1/usage", {
        query: { granularity: "hourly", hours: 24 },
      }),
  });

  const openIncidentsQuery = useQuery({
    queryKey: ["incidents", "open"],
    queryFn: () => fetchAllOpenIncidents(api),
  });

  const recentIncidentsQuery = useQuery({
    queryKey: ["incidents", "recent"],
    queryFn: () => api.v1.get("/admin/v1/incidents", { query: { limit: 100 } }),
  });

  const keysQuery = useQuery({
    queryKey: ["keys"],
    queryFn: () => api.v1.get("/admin/v1/keys", { query: {} }),
  });

  const upstreamsQuery = useQuery({
    queryKey: ["upstreams"],
    queryFn: () => api.v1.get("/admin/v1/upstreams"),
  });

  const canariesQuery = useQuery({
    queryKey: ["canaries"],
    queryFn: () => api.v1.get("/admin/v1/canaries"),
  });

  const channelsQuery = useQuery({
    queryKey: ["channels"],
    queryFn: () => api.v1.get("/admin/v1/channels"),
  });

  const exposureQuery = useQuery({
    queryKey: ["exposure"],
    queryFn: () => api.v1.get("/admin/v1/exposure"),
  });

  const pricesQuery = useQuery({
    queryKey: ["prices"],
    queryFn: () => api.v1.get("/admin/v1/prices", { query: {} }),
  });

  const unpricedEventsQuery = useQuery({
    queryKey: ["events", "unknown_model_price"],
    queryFn: () =>
      api.v1.get("/admin/v1/events", {
        query: { code: "unknown_model_price", limit: 200 },
      }),
  });

  const allResolvedIncidents = (recentIncidentsQuery.data?.incidents ?? [])
    .filter((i) => i.state === "resolved" && Boolean(i.resolved_at))
    .sort((a, b) => Date.parse(b.resolved_at!) - Date.parse(a.resolved_at!));

  const summary = buildOverviewSummary({
    openIncidents: openIncidentsQuery.data ?? [],
    recentIncidents: recentIncidentsQuery.data?.incidents ?? [],
    keys: keysQuery.data?.keys ?? [],
    upstreams: upstreamsQuery.data?.upstreams ?? [],
    canaries: canariesQuery.data?.canaries ?? [],
    channels: channelsQuery.data?.channels ?? [],
    exposure: exposureQuery.data,
    unpricedEvents: unpricedEventsQuery.data?.events ?? [],
    prices: pricesQuery.data,
  });

  const channelsLoaded = channelsQuery.isSuccess;
  const worstOpen = summary.openIncidents[0];
  const displayedResolved = showAllResolved
    ? allResolvedIncidents
    : summary.recentlyResolved;

  const extraUnusedOrExpiryFindings = summary.exposureFindings.filter(
    (f) => f.rule === "unused" || f.rule === "never_expires",
  );

  const loadError =
    openIncidentsQuery.error ??
    keysQuery.error ??
    dailyUsageQuery.error;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Overview</h1>
          <p className="text-sm text-[var(--muted-fg)]">
            Needs attention, exposure highlights, and 30-day spend and traffic activity.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--muted-fg)]">
          <span>
            {summary.upstreamsCount}{" "}
            {summary.upstreamsCount === 1 ? "upstream" : "upstreams"}
          </span>
          <span>·</span>
          <span>{watchingText(summary.activeKeysCount, summary.activeCanariesCount)}</span>
        </div>
      </div>

      {loadError instanceof Error && (
        <Alert variant="danger">
          Could not load full overview state: {loadError.message}
        </Alert>
      )}

      {/* Summary KPI cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader>
            <CardDescription>Open incidents</CardDescription>
            <CardTitle
              data-testid="overview-open-count"
              className="flex items-center justify-between gap-2"
            >
              <span>{summary.openIncidents.length}</span>
              {worstOpen ? (
                <Badge variant={severityBadgeVariant(worstOpen.severity)}>
                  {severityLabel(worstOpen.severity)}
                </Badge>
              ) : (
                <Badge variant="success">None open</Badge>
              )}
            </CardTitle>
          </CardHeader>
        </Card>

        <Card>
          <CardHeader>
            <CardDescription>Active keys &amp; canaries</CardDescription>
            <CardTitle
              data-testid="overview-active-keys"
              className="flex items-center justify-between gap-2"
            >
              <span>
                {summary.activeKeysCount}{" "}
                <span className="text-sm font-normal text-[var(--muted-fg)]">
                  {summary.activeCanariesCount > 0
                    ? `/ ${summary.activeCanariesCount} ${summary.activeCanariesCount === 1 ? "canary" : "canaries"}`
                    : "keys"}
                </span>
              </span>
              {summary.totalRiskyKeysCount > 0 ? (
                <Badge variant="warn">{summary.totalRiskyKeysCount} at risk</Badge>
              ) : summary.firedCanariesCount > 0 ? (
                <Badge variant="danger">{summary.firedCanariesCount} fired</Badge>
              ) : (
                <Badge variant="success">Hardened</Badge>
              )}
            </CardTitle>
          </CardHeader>
        </Card>

        <Card>
          <CardHeader>
            <CardDescription>
              Spend today (30-day:{" "}
              <span data-testid="overview-total-spend">
                {formatMoneyMicro(dailyUsageQuery.data?.total_cost_micro ?? 0)}
              </span>
              )
            </CardDescription>
            <CardTitle data-testid="overview-spend-today">
              {!summary.meteredAny && summary.activeKeysCount > 0
                ? "Not metered"
                : formatMoneyMicro(summary.spentTodayMicro)}
            </CardTitle>
          </CardHeader>
        </Card>

        <Card>
          <CardHeader>
            <CardDescription>
              30-day requests (24h blocked:{" "}
              <span data-testid="overview-total-blocked">
                {hourlyUsageQuery.data?.total_blocked ?? 0}
              </span>
              )
            </CardDescription>
            <CardTitle data-testid="overview-total-requests">
              {dailyUsageQuery.data?.total_requests ?? 0}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      {/* Operational warnings: Alerts off, Stale prices, Unpriced models */}
      {(channelsLoaded && summary.alertsOff) ||
      summary.priceStatus?.stale ||
      summary.unpricedModels.length > 0 ? (
        <div className="space-y-3">
          {channelsLoaded && summary.alertsOff && (
            <Alert
              variant="warn"
              data-testid="overview-alerts-off"
              className="flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-start gap-2.5">
                <BellOff
                  className="h-4 w-4 text-[var(--warn)] shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <div>
                  <p className="font-medium">Alerts are off: no channel configured</p>
                  <p className="text-xs text-[var(--muted-fg)]">
                    kman will not notify anyone when a leak, canary hit, or budget warning
                    fires.
                  </p>
                </div>
              </div>
              <Button asChild size="sm" variant="outline">
                <Link to="/alerts">
                  Add alert channel
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              </Button>
            </Alert>
          )}

          {summary.priceStatus?.stale && (
            <Alert
              variant="warn"
              data-testid="overview-stale-prices"
              className="flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-start gap-2.5">
                <Coins
                  className="h-4 w-4 text-[var(--warn)] shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <div>
                  <p className="font-medium">
                    Price data is {summary.priceStatus.age_days}{" "}
                    {summary.priceStatus.age_days === 1 ? "day" : "days"} old
                  </p>
                  <p className="text-xs text-[var(--muted-fg)]">
                    {summary.priceStatus.notice ??
                      "Built-in model pricing may be out of date. Review overrides or upgrade kman."}
                  </p>
                </div>
              </div>
              <Button asChild size="sm" variant="outline">
                <Link to="/pricing">Review pricing</Link>
              </Button>
            </Alert>
          )}

          {summary.unpricedModels.length > 0 && (
            <Alert
              variant="warn"
              data-testid="overview-unpriced-models"
              className="space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-2.5">
                  <Coins
                    className="h-4 w-4 text-[var(--warn)] shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="font-medium">
                      {summary.unpricedModels.length}{" "}
                      {summary.unpricedModels.length === 1 ? "model has" : "models have"} no
                      price
                    </p>
                    <p className="text-xs text-[var(--muted-fg)]">
                      Requests for unpriced models on spend-capped keys are refused until a
                      price override is set.
                    </p>
                  </div>
                </div>
                <Button asChild size="sm" variant="outline">
                  <Link to="/pricing">
                    Set prices
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                </Button>
              </div>
              <ul className="space-y-1 pl-6 text-xs">
                {summary.unpricedModels.map((item) => (
                  <li key={`${item.upstreamName}-${item.model}`} className="flex flex-wrap gap-1.5">
                    <span className="font-mono font-medium">
                      <bdi>{item.model ? sanitizeUntrustedText(item.model) : "Unnamed model"}</bdi>
                    </span>
                    <span className="text-[var(--muted-fg)]">
                      on <bdi>{sanitizeUntrustedText(item.upstreamName)}</bdi> ·{" "}
                      {item.refusedCount} refused · {formatRelativeTime(item.lastAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </Alert>
          )}
        </div>
      ) : null}

      {/* Needs attention: Open incidents + Keys at risk / Exposure */}
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2" data-testid="overview-open-incidents">
          <CardHeader>
            <div className="flex items-center justify-between gap-2">
              <div>
                <CardTitle className="flex items-center gap-2">
                  <ShieldAlert className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
                  <span>Open incidents</span>
                </CardTitle>
                <CardDescription>
                  Ordered by severity and most recent detection.
                </CardDescription>
              </div>
              {summary.openIncidents.length > 0 && (
                <Badge variant="danger">{summary.openIncidents.length} open</Badge>
              )}
            </div>
          </CardHeader>
          <CardContent>
            {openIncidentsQuery.isLoading ? (
              <p className="text-sm text-[var(--muted-fg)]">Loading open incidents…</p>
            ) : summary.openIncidents.length === 0 ? (
              <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/50 p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-3">
                  <CheckCircle2
                    className="h-5 w-5 text-[var(--ok)] shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                  <div>
                    <p className="text-sm font-medium">
                      {summary.firstRun
                        ? "No upstreams connected yet"
                        : summary.activeKeysCount === 0 && summary.activeCanariesCount === 0
                          ? "All clear — no keys watched yet"
                          : "All clear — no open incidents"}
                    </p>
                    <p className="text-xs text-[var(--muted-fg)]">
                      {summary.firstRun
                        ? "Connect an upstream and issue a virtual key to start watching traffic."
                        : summary.activeKeysCount === 0 && summary.activeCanariesCount === 0
                          ? "Create a virtual key or plant a canary key to monitor for leaks."
                          : `${watchingText(summary.activeKeysCount, summary.activeCanariesCount)}.`}
                    </p>
                  </div>
                </div>
                {summary.firstRun ? (
                  <Button asChild size="sm" variant="outline">
                    <Link to="/upstreams">Add upstream</Link>
                  </Button>
                ) : summary.activeKeysCount === 0 && summary.activeCanariesCount === 0 ? (
                  <Button asChild size="sm" variant="outline">
                    <Link to="/keys">Create virtual key</Link>
                  </Button>
                ) : null}
              </div>
            ) : (
              <ul className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
                {summary.openIncidents.map((inc) => (
                  <IncidentRow key={inc.id} inc={inc} />
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        {/* Keys at risk & Exposure highlights */}
        <Card data-testid="overview-keys-at-risk">
          <CardHeader>
            <div className="flex items-center justify-between gap-2">
              <div>
                <CardTitle className="flex items-center gap-2">
                  <AlertTriangle className="h-5 w-5 text-[var(--warn)]" aria-hidden="true" />
                  <span>Keys at risk</span>
                </CardTitle>
                <CardDescription>
                  Working keys that could cost more or be abused if leaked.
                </CardDescription>
              </div>
              <Button asChild size="sm" variant="ghost">
                <Link to="/exposure">Exposure report</Link>
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {summary.atRiskKeys.length === 0 && extraUnusedOrExpiryFindings.length === 0 ? (
              <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/50 p-3 text-xs text-[var(--muted-fg)]">
                {summary.totalRiskyKeysCount > 0
                  ? `${summary.totalRiskyKeysCount} key${summary.totalRiskyKeysCount === 1 ? "" : "s"} at risk (listed under Open incidents above).`
                  : "No unaddressed exposure or cap risks found."}
              </div>
            ) : (
              <ul className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
                {summary.atRiskKeys.slice(0, 6).map((item) => (
                  <li key={item.key.id}>
                    <Link
                      to={`/keys/${encodeURIComponent(item.key.id)}`}
                      className="flex items-start justify-between gap-2 px-3 py-2.5 hover:bg-[var(--muted)]/70 transition-colors"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-sm font-medium truncate">
                          <KeyRound
                            className="inline h-3.5 w-3.5 mr-1.5 text-[var(--muted-fg)]"
                            aria-hidden="true"
                          />
                          <bdi>{item.label}</bdi>
                        </p>
                        <p className="text-xs text-[var(--muted-fg)]">
                          {item.reasons.join(" · ")}
                        </p>
                      </div>
                      <Badge variant="warn" className="shrink-0">
                        At risk
                      </Badge>
                    </Link>
                  </li>
                ))}
                {summary.atRiskKeys.length === 0 &&
                  extraUnusedOrExpiryFindings.slice(0, 6).map((f, idx) => (
                    <li key={`${f.key_id}-${f.rule}-${idx}`}>
                      <Link
                        to={`/keys/${encodeURIComponent(f.key_id)}`}
                        className="flex items-start justify-between gap-2 px-3 py-2.5 hover:bg-[var(--muted)]/70 transition-colors"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <p className="text-sm font-medium truncate">
                            <bdi>{keyLabel(f.name, "", f.key_id)}</bdi>
                          </p>
                          <p className="text-xs text-[var(--muted-fg)]">
                            {exposureRuleLabel(f.rule)}
                          </p>
                        </div>
                        <Badge variant="warn" className="shrink-0">
                          Exposure
                        </Badge>
                      </Link>
                    </li>
                  ))}
              </ul>
            )}

            {summary.exposureFindings.length > 0 && (
              <p className="text-xs text-[var(--muted-fg)]">
                {summary.exposureFindings.length} total{" "}
                {summary.exposureFindings.length === 1 ? "finding" : "findings"} across{" "}
                {exposureQuery.data?.keys_checked ?? summary.activeKeysCount} active keys.{" "}
                <Link to="/exposure" className="text-[var(--accent)] hover:underline">
                  Review all in Exposure
                </Link>
              </p>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Recharts Spend & Request Charts */}
      <UsageCharts
        daily={dailyUsageQuery.data}
        hourly={hourlyUsageQuery.data}
        loading={dailyUsageQuery.isLoading}
      />

      {/* Recently resolved incidents */}
      {allResolvedIncidents.length > 0 && (
        <Card data-testid="overview-resolved-incidents">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <CardTitle>Recently resolved</CardTitle>
                <CardDescription>
                  Closed incidents across virtual keys and canaries.
                </CardDescription>
              </div>
              {allResolvedIncidents.length > 5 && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setShowAllResolved((prev) => !prev)}
                >
                  {showAllResolved
                    ? "Show recent 5"
                    : `Show all ${allResolvedIncidents.length}`}
                </Button>
              )}
            </div>
          </CardHeader>
          <CardContent>
            <ul className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
              {displayedResolved.map((inc) => (
                <IncidentRow key={inc.id} inc={inc} resolved />
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
