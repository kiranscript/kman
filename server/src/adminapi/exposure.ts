import * as exposure from "../admin/exposure.ts";
import { route, type Route } from "./route.ts";

export const exposureRoutes: readonly Route[] = [
  route({
    method: "GET",
    path: "/exposure",
    id: "getExposure",
    summary: "List the keys that work now and would be easy to abuse: open to every address, never expiring, or unused for 30 days, each with its recommended remediation",
    response: exposure.Exposure,
    run: (service, caller) => exposure.getExposure(service, caller),
  }),
];
