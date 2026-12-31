import { readUsage } from "../admin/usage.ts";
import { handle } from "./route.ts";
import { endpoints } from "./spec.ts";

export const usageRoutes = [
  handle(endpoints.getUsage, (service, caller, { query }) => readUsage(service, caller, query)),
];
