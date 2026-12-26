import { listPresets, PresetList } from "../admin/presets.ts";
import { object, string } from "../admin/schema.ts";
import * as sync from "../admin/sync.ts";
import * as admin from "../admin/upstreams.ts";
import { route } from "./route.ts";

const params = object("UpstreamRef", { ref: string.doc("The upstream's name or id.") });

export const upstreamRoutes = [
  route({
    method: "GET",
    path: "/presets",
    id: "listPresets",
    summary: "List the presets an upstream can be added from",
    response: PresetList,
    run: listPresets,
  }),
  route({
    method: "GET",
    path: "/upstreams",
    id: "listUpstreams",
    summary: "List every upstream with its credentials, never their secrets",
    response: admin.UpstreamList,
    run: admin.listUpstreams,
  }),
  route({
    method: "POST",
    path: "/upstreams",
    id: "addUpstream",
    summary: "Add an upstream, copying a preset or built from the settings",
    status: 201,
    body: admin.AddUpstreamRequest,
    response: admin.Upstream,
    run: (service, caller, { body }) => admin.addUpstream(service, caller, body),
  }),
  route({
    method: "GET",
    path: "/upstreams/{ref}",
    id: "getUpstream",
    summary: "Read one upstream, by name or id",
    params,
    response: admin.Upstream,
    run: (service, caller, { params }) => admin.getUpstream(service, caller, params),
  }),
  route({
    method: "PATCH",
    path: "/upstreams/{ref}",
    id: "updateUpstream",
    summary: "Change some of an upstream's settings",
    params,
    body: admin.UpstreamUpdate,
    response: admin.Upstream,
    run: (service, caller, { params, body }) => admin.updateUpstream(service, caller, params, body),
  }),
  route({
    method: "DELETE",
    path: "/upstreams/{ref}",
    id: "removeUpstream",
    summary: "Delete an upstream, its credentials and its price overrides; refused while a virtual key that is not revoked depends on one",
    params,
    response: admin.Upstream,
    run: (service, caller, { params }) => admin.removeUpstream(service, caller, params),
  }),
  route({
    method: "GET",
    path: "/upstreams/{ref}/sync",
    id: "planUpstreamSync",
    summary: "Show how an upstream differs from a newer version of its preset, changing nothing",
    params,
    response: sync.UpstreamSyncPlan,
    run: (service, caller, { params }) => sync.planUpstreamSync(service, caller, params),
  }),
  route({
    method: "POST",
    path: "/upstreams/{ref}/sync",
    id: "syncUpstream",
    summary: "Apply a sync plan; refused if the upstream or the preset has moved since",
    params,
    body: sync.UpstreamSyncRequest,
    response: admin.Upstream,
    run: (service, caller, { params, body }) => sync.syncUpstream(service, caller, params, body),
  }),
];
