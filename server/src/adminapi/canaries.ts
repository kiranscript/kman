import * as canaries from "../admin/canaries.ts";
import { handle, type Route } from "./route.ts";
import { endpoints } from "./spec.ts";

export const canaryRoutes: readonly Route[] = [
  handle(endpoints.listCanaries, (service, caller) => canaries.listCanaries(service, caller)),
  handle(endpoints.createCanary, (service, caller, { body }) => canaries.createCanary(service, caller, body)),
  handle(endpoints.getCanary, (service, caller, { params }) => canaries.getCanary(service, caller, params)),
  handle(endpoints.updateCanary, (service, caller, { params, body }) => canaries.updateCanary(service, caller, params, body)),
  handle(endpoints.resetCanary, (service, caller, { params }) => canaries.resetCanary(service, caller, params)),
];
