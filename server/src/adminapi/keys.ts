import * as admin from "../admin/keys.ts";
import * as lifecycle from "../admin/lifecycle.ts";
import * as places from "../admin/places.ts";
import * as preview from "../admin/policy-preview.ts";
import * as rotation from "../admin/rotation.ts";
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
  route({
    method: "POST",
    path: "/keys/{id}/disable",
    id: "disableKey",
    summary: "Stop a virtual key from the next request until it is enabled again",
    params: keyParams,
    body: lifecycle.ContainKeyRequest,
    response: admin.Key,
    run: (service, caller, { params, body }) => lifecycle.disableKey(service, caller, params, body),
  }),
  route({
    method: "POST",
    path: "/keys/{id}/enable",
    id: "enableKey",
    summary: "Let a disabled virtual key work again; a revoked key cannot be enabled",
    params: keyParams,
    response: admin.Key,
    run: (service, caller, { params }) => lifecycle.enableKey(service, caller, params),
  }),
  route({
    method: "POST",
    path: "/keys/{id}/revoke",
    id: "revokeKey",
    summary: "End a virtual key for good, from the next request; it cannot be undone",
    params: keyParams,
    body: lifecycle.ContainKeyRequest,
    response: admin.Key,
    run: (service, caller, { params, body }) => lifecycle.revokeKey(service, caller, params, body),
  }),
  route({
    method: "GET",
    path: "/keys/{id}/places",
    id: "listKeyPlaces",
    summary:
      "List where a virtual key has been used from: each country, AS and network, and each client (the User-Agent reduced to a product and major version) that used it, with when it was first and last seen and how many requests were forwarded and refused",
    params: keyParams,
    query: places.PlaceQuery,
    response: places.KeyPlaces,
    run: (service, caller, { params, query }) => places.listKeyPlaces(service, caller, params, query),
  }),
  route({
    method: "GET",
    path: "/keys/{id}/clients",
    id: "getKeyClients",
    summary: "List the client addresses a virtual key was used from, grouped, from the events kept; refused unless the expose_client_addresses setting is on",
    params: keyParams,
    response: places.KeyClients,
    run: (service, caller, { params }) => places.listKeyClients(service, caller, params),
  }),
  route({
    method: "GET",
    path: "/keys/{id}/callers",
    id: "listKeyCallers",
    summary:
      "List who called a virtual key in the last 7 days, from the events kept: each client, country and AS, with how many requests were forwarded and refused and which known sources name it. A client address is left out unless the expose_client_addresses setting is on",
    params: keyParams,
    response: places.KeyCallers,
    run: (service, caller, { params }) => places.listKeyCallers(service, caller, params),
  }),
  route({
    method: "POST",
    path: "/keys/{id}/policy-preview",
    id: "previewKeyPolicy",
    summary: "Say which of the requests a virtual key was forwarded in the last 7 days a policy would refuse and its own does not; changes nothing",
    params: object("PolicyPreviewKey", { id: string }), // which the document says nothing of
    body: preview.PolicyPreviewRequest,
    response: preview.PolicyPreview,
    run: (service, caller, { params, body }) => preview.previewKeyPolicy(service, caller, params, body),
  }),
  route({
    method: "GET",
    path: "/keys/{id}/rotations",
    id: "listKeyRotations",
    summary: "List a virtual key's rotations from the audit log, newest first: who rotated it, the grace period, and when each old secret stopped working",
    params: keyParams,
    response: rotation.KeyRotations,
    run: (service, caller, { params }) => rotation.listKeyRotations(service, caller, params),
  }),
  route({
    method: "POST",
    path: "/keys/{id}/rotate",
    id: "rotateKey",
    summary: "Replace a virtual key's secret and keep the key; the new secret is returned only this once",
    params: keyParams,
    body: rotation.RotateKeyRequest,
    response: rotation.RotatedKey,
    run: (service, caller, { params, body }) => rotation.rotateKey(service, caller, params, body),
  }),
];
