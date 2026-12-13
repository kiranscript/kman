import { useState } from "react";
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

type UsageSeries = components["schemas"]["UsageSeries"];

interface UsageChartsProps {
  daily?: UsageSeries;
  hourly?: UsageSeries;
  loading?: boolean;
}

function formatBucketLabel(bucket: string, granularity: "daily" | "hourly"): string {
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
            onClick={() => setGranularity("daily")}
          >
            30 days (daily)
          </Button>
          <Button
            type="button"
            size="sm"
            variant={granularity === "hourly" ? "primary" : "outline"}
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
                    <XAxis dataKey="label" tick={{ fontSize: 11 }} minTickGap={16} />
                    <YAxis tick={{ fontSize: 11 }} width={48} />
                    <Tooltip />
                    <Area
                      type="monotone"
                      dataKey="dollars"
                      name="Spend ($)"
                      stroke="#1b4fd1"
                      fill="#1b4fd1"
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
                    <XAxis dataKey="label" tick={{ fontSize: 11 }} minTickGap={16} />
                    <YAxis tick={{ fontSize: 11 }} allowDecimals={false} width={40} />
                    <Tooltip />
                    <Bar
                      dataKey="requests"
                      name="Forwarded"
                      fill="#1b4fd1"
                      radius={[3, 3, 0, 0]}
                    />
                    {granularity === "hourly" && (
                      <Bar
                        dataKey="blocked"
                        name="Blocked"
                        fill="#dc2626"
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
