import * as compromise from "../admin/compromise.ts";
import * as admin from "../admin/credentials.ts";
import { handle } from "./route.ts";
import { credentialParams, endpoints } from "./spec.ts";

export { credentialParams };

export const credentialRoutes = [
  handle(endpoints.addCredential, (service, caller, { body }) => admin.addCredential(service, caller, body)),
  handle(endpoints.updateCredential, (service, caller, { params, body }) => admin.updateCredential(service, caller, params, body)),
  handle(endpoints.removeCredential, (service, caller, { params }) => admin.removeCredential(service, caller, params)),
  handle(endpoints.compromiseCredential, (service, caller, { params, body }) => compromise.compromiseCredential(service, caller, params, body)),
];
