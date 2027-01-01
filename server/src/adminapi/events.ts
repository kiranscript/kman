import * as admin from "../admin/events.ts";
import { handle, handleStream } from "./route.ts";
import { endpoints } from "./spec.ts";

export const eventRoutes = [
  handle(endpoints.listEvents, (service, caller, { query }) => admin.listStoredEvents(service, caller, query)),
  handleStream(endpoints.streamEvents, (service, caller, { query }, options) => service.eventStreams.open(service, caller, query, options)),
];
