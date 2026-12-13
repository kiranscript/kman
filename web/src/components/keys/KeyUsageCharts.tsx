import { useQuery } from "@tanstack/react-query";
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
import { useAuth } from "../../auth/AuthProvider.tsx";
import { formatMicroUSD } from "../../lib/policyBuilder.ts";
import { Button } from "../ui/button.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../ui/card.tsx";

function formatBucketLabel(bucket: string, granularity: "daily" | "hourly"): string {
  if (granularity === "daily") {
    return bucket;
  }
  const dt = new Date(bucket);
  if (Number.isNaN(dt.getTime())) return bucket;
  return `${String(dt.getUTCHours()).padStart(2, "0")}:00`;
}

export function KeyUsageCharts({ keyId }: { keyId: string }) {
  const { api } = useAuth();
  const [granularity, setGranularity] = useState<"daily" | "hourly">("daily");

  const usageQuery = useQuery({
    queryKey: ["usage", keyId, granularity],
    queryFn: () =>
      api.v1.get("/admin/v1/usage", {
        query:
          granularity === "daily"
            ? { granularity: "daily", days: 30, key_id: keyId }
            : { granularity: "hourly", hours: 24, key_id: keyId },
      }),
  });

  const points = (usageQuery.data?.points ?? []).map((p) => ({
    label: formatBucketLabel(p.bucket, granularity),
    dollars: Number((p.cost_micro / 1_000_000).toFixed(4)),
    requests: p.requests,
    blocked: p.blocked ?? 0,
    unmetered: p.unmetered_requests,
  }));

  return (
    <Card data-testid="key-usage-section">
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle>Spend &amp; Request Activity</CardTitle>
          <CardDescription>
            {granularity === "daily"
              ? `Last 30 days (${usageQuery.data?.spend_timezone ?? "UTC"})`
              : "Last 24 hours (UTC)"}
            {" · "}
            Total {formatMicroUSD(usageQuery.data?.total_cost_micro ?? 0)} across{" "}
            {usageQuery.data?.total_requests ?? 0} forwarded requests
            {(usageQuery.data?.total_blocked ?? 0) > 0
              ? ` (${usageQuery.data?.total_blocked} blocked)`
              : ""}
          </CardDescription>
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant={granularity === "daily" ? "primary" : "outline"}
            onClick={() => setGranularity("daily")}
            data-testid="usage-granularity-daily"
          >
            Daily (30d)
          </Button>
          <Button
            size="sm"
            variant={granularity === "hourly" ? "primary" : "outline"}
            onClick={() => setGranularity("hourly")}
            data-testid="usage-granularity-hourly"
          >
            Hourly (24h)
          </Button>
        </div>
      </CardHeader>

      <CardContent>
        {usageQuery.isError ? (
          <p className="text-sm text-[var(--danger)]">
            Could not load usage series for this key.
          </p>
        ) : (
          <div className="grid gap-6 lg:grid-cols-2">
            <div className="space-y-2">
              <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted-fg)]">
                Spend (USD)
              </p>
              <div className="h-52 w-full" data-testid="key-spend-chart">
                <ResponsiveContainer width="100%" height={208}>
                  <AreaChart data={points}>
                    <CartesianGrid
                      strokeDasharray="3 3"
                      stroke="currentColor"
                      strokeOpacity={0.15}
                    />
                    <XAxis dataKey="label" tick={{ fontSize: 11 }} />
                    <YAxis tick={{ fontSize: 11 }} />
                    <Tooltip />
                    <Area
                      type="monotone"
                      dataKey="dollars"
                      name="Spend ($)"
                      stroke="#1b4fd1"
                      fill="#1b4fd1"
                      fillOpacity={0.18}
                    />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="space-y-2">
              <p className="text-xs font-medium uppercase tracking-wide text-[var(--muted-fg)]">
                Requests
              </p>
              <div className="h-52 w-full" data-testid="key-requests-chart">
                <ResponsiveContainer width="100%" height={208}>
                  <BarChart data={points}>
                    <CartesianGrid
                      strokeDasharray="3 3"
                      stroke="currentColor"
                      strokeOpacity={0.15}
                    />
                    <XAxis dataKey="label" tick={{ fontSize: 11 }} />
                    <YAxis allowDecimals={false} tick={{ fontSize: 11 }} />
                    <Tooltip />
                    <Bar
                      dataKey="requests"
                      name="Forwarded"
                      fill="#15803d"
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
              </div>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
