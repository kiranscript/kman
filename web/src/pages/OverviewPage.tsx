import { useQuery } from "@tanstack/react-query";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useAuth } from "../auth/AuthProvider.tsx";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card.tsx";

export function OverviewPage() {
  const { api } = useAuth();
  const usageQuery = useQuery({
    queryKey: ["usage", "daily", 30],
    queryFn: () =>
      api.v1.get("/admin/v1/usage", {
        query: { granularity: "daily", days: 30 },
      }),
  });

  const points = (usageQuery.data?.points ?? []).map((p) => ({
    bucket: p.bucket,
    dollars: Number((p.cost_micro / 1_000_000).toFixed(4)),
    requests: p.requests,
  }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Overview</h1>
        <p className="text-sm text-[var(--muted-fg)]">
          Needs attention, exposure highlights, and 30-day spend and traffic activity.
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader>
            <CardDescription>30-day spend</CardDescription>
            <CardTitle data-testid="overview-total-spend">
              ${((usageQuery.data?.total_cost_micro ?? 0) / 1_000_000).toFixed(2)}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>30-day requests</CardDescription>
            <CardTitle data-testid="overview-total-requests">
              {usageQuery.data?.total_requests ?? 0}
            </CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader>
            <CardDescription>Blocked requests</CardDescription>
            <CardTitle data-testid="overview-total-blocked">
              {usageQuery.data?.total_blocked ?? 0}
            </CardTitle>
          </CardHeader>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Daily spend (30 days)</CardTitle>
          <CardDescription>
            Aggregated spend across all virtual keys ({usageQuery.data?.spend_timezone ?? "UTC"}).
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="h-56 w-full" data-testid="overview-spend-chart">
            <ResponsiveContainer width="100%" height={220}>
              <AreaChart data={points}>
                <CartesianGrid strokeDasharray="3 3" stroke="currentColor" strokeOpacity={0.15} />
                <XAxis dataKey="bucket" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} />
                <Tooltip />
                <Area
                  type="monotone"
                  dataKey="dollars"
                  stroke="#1b4fd1"
                  fill="#1b4fd1"
                  fillOpacity={0.15}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
