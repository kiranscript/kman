import * as incidents from "../admin/incidents.ts";
import { int64, object } from "../admin/schema.ts";
import { route, type Route } from "./route.ts";

const incidentParams = object("IncidentRef", { id: int64.doc("The incident's id.") });

export const incidentRoutes: readonly Route[] = [
  route({
    method: "GET",
    path: "/incidents",
    id: "listIncidents",
    summary:
      "List incidents, newest first: the open case for each key whose rules fired, with its state, severity, rules and how many detections it has; filtered by open, and key, and paged",
    query: incidents.IncidentQuery,
    response: incidents.IncidentList,
    run: (service, caller, { query }) => incidents.listIncidents(service, caller, query),
  }),
  route({
    method: "GET",
    path: "/incidents/{id}",
    id: "getIncident",
    summary:
      "Read one incident with its detections and the actions taken on it, which are its timeline, and the places it saw that this was me could add as known sources. A client address or network in the evidence is left out unless the expose_client_addresses setting is on",
    params: incidentParams,
    response: incidents.IncidentDetail,
    run: (service, caller, { params }) => incidents.getIncident(service, caller, params),
  }),
  route({
    method: "POST",
    path: "/incidents/{id}/acknowledge",
    id: "acknowledgeIncident",
    summary: "Acknowledge an incident: its repeats stop alerting, and an escalation still alerts",
    params: incidentParams,
    response: incidents.Incident,
    run: (service, caller, { params }) => incidents.acknowledgeIncident(service, caller, params),
  }),
  route({
    method: "POST",
    path: "/incidents/{id}/resolve",
    id: "resolveIncident",
    summary: "Resolve an incident as confirmed (the default) or false_positive",
    params: incidentParams,
    body: incidents.ResolveIncidentRequest,
    response: incidents.Incident,
    run: (service, caller, { params, body }) => incidents.resolveIncident(service, caller, params, body),
  }),
  route({
    method: "POST",
    path: "/incidents/{id}/this-was-me",
    id: "thisWasMe",
    summary: "Resolve an incident as a false positive and, if asked, add the places it saw as known sources, for its key or for every key. Never for a canary",
    params: incidentParams,
    body: incidents.ThisWasMeRequest,
    response: incidents.ThisWasMeResult,
    run: (service, caller, { params, body }) => incidents.thisWasMe(service, caller, params, body),
  }),
];
