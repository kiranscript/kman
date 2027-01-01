import * as exposure from "../admin/exposure.ts";
import { handle, type Route } from "./route.ts";
import { endpoints } from "./spec.ts";

export const exposureRoutes: readonly Route[] = [
  handle(endpoints.getExposure, (service, caller) => exposure.getExposure(service, caller)),
];
