import { useState } from "react";
import { chartColors, chartTick, chartTooltipProps } from "../../lib/chartTheme.ts";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { components } from "../../api/types.ts";
import { Button } from "../ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card.tsx";

/** Formats an axis tick in USD without float noise: $0, $0.0085, $0.025, $0.42, $12, $1.2k. */
export function formatUsdTick(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "$0";
  const abs = Math.abs(value);
  if (abs >= 1000) return `$${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (abs >= 1) return `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
  // Two significant digits keeps neighbouring ticks distinct ($0.025 vs $0.03).
  return `$${Number(value.toPrecision(2))}`;
}

/** Formats a tooltip value in USD with enough precision for sub-cent spend. */
export function formatUsdTooltip(value: unknown): string {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return String(value);
  return `$${n.toFixed(n !== 0 && Math.abs(n) < 0.01 ? 4 : 2)}`;
}


type UsageSeries = components["schemas"]["UsageSeries"];

interface UsageChartsProps {
  daily?: UsageSeries;
  hourly?: UsageSeries;
  loading?: boolean;
}

export function formatBucketLabel(bucket: string, granularity: "daily" | "hourly"): string {
  if (granularity === "daily") {
    return bucket.slice(5); // MM-DD
  }
  const d = new Date(bucket);
  if (Number.isNaN(d.getTime())) return bucket;
  return d.toISOString().slice(11, 16); // HH:MM UTC
}

export function UsageCharts({ daily, hourly, loading = false }: UsageChartsProps) {
  const [granularity, setGranularity] = useState<"daily" | "hourly">("daily");
  const activeSeries = granularity === "daily" ? daily : hourly;
  const tzLabel =
    granularity === "daily" ? (daily?.spend_timezone ?? "UTC") : "UTC";

  const chartPoints = (activeSeries?.points ?? []).map((p) => ({
    bucket: p.bucket,
    label: formatBucketLabel(p.bucket, granularity),
    dollars: Number((p.cost_micro / 1_000_000).toFixed(4)),
    requests: p.requests,
    blocked: p.blocked ?? 0,
  }));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Spend &amp; traffic</h2>
          <p className="text-xs text-[var(--muted-fg)]">
            Aggregated {granularity === "daily" ? "30-day daily" : "24-hour"} spend and request
            counts ({tzLabel}).
          </p>
        </div>
        <div className="flex items-center gap-1.5" role="group" aria-label="Usage timeframe">
          <Button
            type="button"
            size="sm"
            variant={granularity === "daily" ? "primary" : "outline"}
            aria-pressed={granularity === "daily"}
            onClick={() => setGranularity("daily")}
          >
            30 days (daily)
          </Button>
          <Button
            type="button"
            size="sm"
            variant={granularity === "hourly" ? "primary" : "outline"}
            aria-pressed={granularity === "hourly"}
            onClick={() => setGranularity("hourly")}
          >
            24 hours (hourly)
          </Button>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>
              {granularity === "daily" ? "Daily spend (30 days)" : "Hourly spend (24 hours)"}
            </CardTitle>
            <CardDescription>
              Metered spend in USD ({tzLabel}).
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="h-56 w-full" data-testid="overview-spend-chart">
              {loading && chartPoints.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-[var(--muted-fg)]">
                  Loading spend series…
                </div>
              ) : (
                <ResponsiveContainer width="100%" height={220}>
                  <AreaChart data={chartPoints}>
                    <CartesianGrid strokeDasharray="3 3" stroke="currentColor" strokeOpacity={0.15} />
                    <XAxis dataKey="label" tick={chartTick} minTickGap={16} />
                    <YAxis tick={chartTick} width={56} tickFormatter={formatUsdTick} />
                    <Tooltip {...chartTooltipProps} formatter={(value) => formatUsdTooltip(value)} />
                    <Area
                      type="linear"
                      dataKey="dollars"
                      name="Spend"
                      stroke={chartColors.primary}
                      fill={chartColors.primary}
                      fillOpacity={0.15}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>
              {granularity === "daily" ? "Daily requests (30 days)" : "Hourly requests (24 hours)"}
            </CardTitle>
            <CardDescription>
              {granularity === "hourly"
                ? "Forwarded requests and refused/blocked attempts (UTC)."
                : `Forwarded requests across all virtual keys (${tzLabel}).`}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="h-56 w-full" data-testid="overview-requests-chart">
              {loading && chartPoints.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-[var(--muted-fg)]">
                  Loading request series…
                </div>
              ) : (
                <ResponsiveContainer width="100%" height={220}>
                  <BarChart data={chartPoints}>
                    <CartesianGrid strokeDasharray="3 3" stroke="currentColor" strokeOpacity={0.15} />
                    <XAxis dataKey="label" tick={chartTick} minTickGap={16} />
                    <YAxis tick={chartTick} allowDecimals={false} width={56} />
                    <Tooltip {...chartTooltipProps} />
                    <Bar
                      dataKey="requests"
                      name="Forwarded"
                      fill={chartColors.primary}
                      radius={[3, 3, 0, 0]}
                    />
                    {granularity === "hourly" && (
                      <Bar
                        dataKey="blocked"
                        name="Blocked"
                        fill={chartColors.danger}
                        radius={[3, 3, 0, 0]}
                      />
                    )}
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
