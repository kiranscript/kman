import { listPresets } from "../admin/presets.ts";
import * as sync from "../admin/sync.ts";
import * as admin from "../admin/upstreams.ts";
import { handle } from "./route.ts";
import { endpoints } from "./spec.ts";

export const upstreamRoutes = [
  handle(endpoints.listPresets, listPresets),
  handle(endpoints.listUpstreams, admin.listUpstreams),
  handle(endpoints.addUpstream, (service, caller, { body }) => admin.addUpstream(service, caller, body)),
  handle(endpoints.getUpstream, (service, caller, { params }) => admin.getUpstream(service, caller, params)),
  handle(endpoints.updateUpstream, (service, caller, { params, body }) => admin.updateUpstream(service, caller, params, body)),
  handle(endpoints.removeUpstream, (service, caller, { params }) => admin.removeUpstream(service, caller, params)),
  handle(endpoints.planUpstreamSync, (service, caller, { params }) => sync.planUpstreamSync(service, caller, params)),
  handle(endpoints.syncUpstream, (service, caller, { params, body }) => sync.syncUpstream(service, caller, params, body)),
];
