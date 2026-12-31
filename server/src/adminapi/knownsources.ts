import * as knownSources from "../admin/knownsources.ts";
import { handle, type Route } from "./route.ts";
import { endpoints } from "./spec.ts";

export const knownSourceRoutes: readonly Route[] = [
  handle(endpoints.listKnownSources, (service, caller, { query }) => knownSources.listKnownSources(service, caller, query)),
  handle(endpoints.addKnownSource, (service, caller, { body }) => knownSources.addKnownSource(service, caller, body)),
  handle(endpoints.removeKnownSource, (service, caller, { params }) => knownSources.removeKnownSource(service, caller, params)),
];
