import * as admin from "../admin/keys.ts";
import * as lifecycle from "../admin/lifecycle.ts";
import * as places from "../admin/places.ts";
import * as preview from "../admin/policy-preview.ts";
import * as rotation from "../admin/rotation.ts";
import { handle } from "./route.ts";
import { endpoints, keyParams } from "./spec.ts";

export { keyParams };

export const keyRoutes = [
  handle(endpoints.listKeys, (service, caller, { query }) => admin.listKeys(service, caller, query)),
  handle(endpoints.createKey, (service, caller, { body }) => admin.createKey(service, caller, body)),
  handle(endpoints.getKey, (service, caller, { params }) => admin.getKey(service, caller, params)),
  handle(endpoints.updateKey, (service, caller, { params, body }) => admin.updateKey(service, caller, params, body)),
  handle(endpoints.disableKey, (service, caller, { params, body }) => lifecycle.disableKey(service, caller, params, body)),
  handle(endpoints.enableKey, (service, caller, { params }) => lifecycle.enableKey(service, caller, params)),
  handle(endpoints.revokeKey, (service, caller, { params, body }) => lifecycle.revokeKey(service, caller, params, body)),
  handle(endpoints.listKeyPlaces, (service, caller, { params, query }) => places.listKeyPlaces(service, caller, params, query)),
  handle(endpoints.getKeyClients, (service, caller, { params }) => places.listKeyClients(service, caller, params)),
  handle(endpoints.listKeyCallers, (service, caller, { params }) => places.listKeyCallers(service, caller, params)),
  handle(endpoints.previewKeyPolicy, (service, caller, { params, body }) => preview.previewKeyPolicy(service, caller, params, body)),
  handle(endpoints.listKeyRotations, (service, caller, { params }) => rotation.listKeyRotations(service, caller, params)),
  handle(endpoints.rotateKey, (service, caller, { params, body }) => rotation.rotateKey(service, caller, params, body)),
];
