import * as admin from "../admin/keys.ts";
import { object, string } from "../admin/schema.ts";
import { route } from "./route.ts";

export const keyParams = object("KeyRef", { id: string.doc("The key id.") });

export const keyRoutes = [
  route({
    method: "GET",
    path: "/keys",
    id: "listKeys",
    summary: "List every virtual key, or the one with a name, never their secrets",
    query: admin.KeyQuery,
    response: admin.KeyList,
    run: (service, caller, { query }) => admin.listKeys(service, caller, query),
  }),
  route({
    method: "POST",
    path: "/keys",
    id: "createKey",
    summary: "Create a virtual key on an upstream; its secret is returned only this once",
    status: 201,
    body: admin.CreateKeyRequest,
    response: admin.CreatedKey,
    run: (service, caller, { body }) => admin.createKey(service, caller, body),
  }),
  route({
    method: "GET",
    path: "/keys/{id}",
    id: "getKey",
    summary: "Read one virtual key, by key id",
    params: keyParams,
    response: admin.Key,
    run: (service, caller, { params }) => admin.getKey(service, caller, params),
  }),
  route({
    method: "PATCH",
    path: "/keys/{id}",
    id: "updateKey",
    summary: "Change a virtual key's name, note, tags, expiry or policy",
    params: keyParams,
    body: admin.KeyUpdate,
    response: admin.Key,
    run: (service, caller, { params, body }) => admin.updateKey(service, caller, params, body),
  }),
];
