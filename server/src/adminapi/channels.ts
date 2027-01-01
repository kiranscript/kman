import * as admin from "../admin/channels.ts";
import { handle } from "./route.ts";
import { endpoints } from "./spec.ts";

export const channelRoutes = [
  handle(endpoints.listChannels, admin.listChannels),
  handle(endpoints.addChannel, (service, caller, { body }) => admin.addChannel(service, caller, body)),
  handle(endpoints.testChannel, (service, caller, { params }) => admin.testChannel(service, caller, params)),
  handle(endpoints.removeChannel, (service, caller, { params }) => admin.removeChannel(service, caller, params)),
];
