import { readUsage, UsageQuery, UsageSeries } from "../admin/usage.ts";
import { route } from "./route.ts";

export const usageRoutes = [
  route({
    method: "GET",
    path: "/usage",
    id: "getUsage",
    summary: "Aggregated spend and request counts by day or hour, install-wide or for one virtual key, backed by usage_hourly and spend_daily",
    query: UsageQuery,
    response: UsageSeries,
    run: (service, caller, { query }) => readUsage(service, caller, query),
  }),
];
