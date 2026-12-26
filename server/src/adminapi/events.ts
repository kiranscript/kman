import * as admin from "../admin/events.ts";
import { route, streamRoute } from "./route.ts";

export const eventRoutes = [
  route({
    method: "GET",
    path: "/events",
    id: "listEvents",
    summary:
      "List stored events, newest first: which key, from where, by what client, what operation, the status and any refusal code, never content; filtered by key, kind, refusal code and time, and paged. A client address is left out unless the expose_client_addresses setting is on",
    query: admin.EventQuery,
    response: admin.EventPage,
    run: (service, caller, { query }) => admin.listStoredEvents(service, caller, query),
  }),
  streamRoute({
    method: "GET",
    path: "/events/stream",
    id: "streamEvents",
    summary: "Follow new events as they happen, as server-sent events, with the filters of the list. A client that cannot keep up loses events and is told how many",
    query: admin.EventStreamQuery,
    message: admin.Event,
    open: (service, caller, { query }, options) => service.eventStreams.open(service, caller, query, options),
  }),
];
