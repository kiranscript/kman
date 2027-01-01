import * as incidents from "../admin/incidents.ts";
import { handle, type Route } from "./route.ts";
import { endpoints } from "./spec.ts";

export const incidentRoutes: readonly Route[] = [
  handle(endpoints.listIncidents, (service, caller, { query }) => incidents.listIncidents(service, caller, query)),
  handle(endpoints.getIncident, (service, caller, { params }) => incidents.getIncident(service, caller, params)),
  handle(endpoints.acknowledgeIncident, (service, caller, { params }) => incidents.acknowledgeIncident(service, caller, params)),
  handle(endpoints.resolveIncident, (service, caller, { params, body }) => incidents.resolveIncident(service, caller, params, body)),
  handle(endpoints.thisWasMe, (service, caller, { params, body }) => incidents.thisWasMe(service, caller, params, body)),
];
