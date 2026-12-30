import * as knownSources from "../admin/knownsources.ts";
import { route, type Route } from "./route.ts";

export const knownSourceRoutes: readonly Route[] = [
  route({
    method: "GET",
    path: "/known-sources",
    id: "listKnownSources",
    summary: "List the known sources: labelled networks, countries, ASNs and clients the operator says are legitimate, for every key or one. They never silence a canary",
    query: knownSources.KnownSourceQuery,
    response: knownSources.KnownSourceList,
    run: (service, caller, { query }) => knownSources.listKnownSources(service, caller, query),
  }),
  route({
    method: "POST",
    path: "/known-sources",
    id: "addKnownSource",
    summary: "Add a known source: a labelled CIDR, country, ASN or client, for every key or one",
    status: 201,
    body: knownSources.AddKnownSourceRequest,
    response: knownSources.KnownSource,
    run: (service, caller, { body }) => knownSources.addKnownSource(service, caller, body),
  }),
  route({
    method: "DELETE",
    path: "/known-sources/{id}",
    id: "removeKnownSource",
    summary: "Remove a known source",
    params: knownSources.KnownSourceRef,
    response: knownSources.KnownSource,
    run: (service, caller, { params }) => knownSources.removeKnownSource(service, caller, params),
  }),
];
