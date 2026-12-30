import * as canaries from "../admin/canaries.ts";
import { object, string } from "../admin/schema.ts";
import { route, type Route } from "./route.ts";

const canaryParams = object("CanaryRef", { id: string.doc("The canary's key id.") });

export const canaryRoutes: readonly Route[] = [
  route({
    method: "GET",
    path: "/canaries",
    id: "listCanaries",
    summary:
      "List every canary, with where it was planted, whether it has fired and when it last did, and where its last use came from; the address is left out unless the expose_client_addresses setting is on",
    response: canaries.CanaryList,
    run: (service, caller) => canaries.listCanaries(service, caller),
  }),
  route({
    method: "POST",
    path: "/canaries",
    id: "createCanary",
    summary:
      "Make a canary: a key in the standard format with no credential, which forwards nothing and raises a critical alert when used. Its secret and the snippet to plant are returned only this once",
    status: 201,
    body: canaries.CreateCanaryRequest,
    response: canaries.CreatedCanary,
    run: (service, caller, { body }) => canaries.createCanary(service, caller, body),
  }),
  route({
    method: "GET",
    path: "/canaries/{id}",
    id: "getCanary",
    summary: "Read one canary, by key id",
    params: canaryParams,
    response: canaries.Canary,
    run: (service, caller, { params }) => canaries.getCanary(service, caller, params),
  }),
  route({
    method: "PATCH",
    path: "/canaries/{id}",
    id: "updateCanary",
    summary: "Change where a canary was planted, its tags and its ignore list",
    params: canaryParams,
    body: canaries.CanaryUpdate,
    response: canaries.Canary,
    run: (service, caller, { params, body }) => canaries.updateCanary(service, caller, params, body),
  }),
  route({
    method: "POST",
    path: "/canaries/{id}/reset",
    id: "resetCanary",
    summary: "Arm a fired canary again, so its next use alerts; what it recorded stays",
    params: canaryParams,
    response: canaries.Canary,
    run: (service, caller, { params }) => canaries.resetCanary(service, caller, params),
  }),
];
