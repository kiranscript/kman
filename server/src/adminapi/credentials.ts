import * as admin from "../admin/credentials.ts";
import * as compromise from "../admin/compromise.ts";
import { object, string } from "../admin/schema.ts";
import { route } from "./route.ts";

export const credentialParams = object("CredentialRef", { ref: string.doc("The credential's name or id.") });

export const credentialRoutes = [
  route({
    method: "POST",
    path: "/credentials",
    id: "addCredential",
    summary: "Seal a secret as a credential on an upstream; it is never shown again",
    status: 201,
    body: admin.AddCredentialRequest,
    response: admin.Credential,
    run: (service, caller, { body }) => admin.addCredential(service, caller, body),
  }),
  route({
    method: "PATCH",
    path: "/credentials/{ref}",
    id: "updateCredential",
    summary: "Rename a credential or replace its secret",
    params: credentialParams,
    body: admin.CredentialUpdate,
    response: admin.Credential,
    run: (service, caller, { params, body }) => admin.updateCredential(service, caller, params, body),
  }),
  route({
    method: "DELETE",
    path: "/credentials/{ref}",
    id: "removeCredential",
    summary: "Delete a credential and wipe its secret; refused while a virtual key that is not revoked depends on it",
    params: credentialParams,
    response: admin.Credential,
    run: (service, caller, { params }) => admin.removeCredential(service, caller, params),
  }),
  route({
    method: "POST",
    path: "/credentials/{ref}/compromise",
    id: "compromiseCredential",
    summary: "Replace a leaked credential's secret and rotate every virtual key on it, with no grace, in one step; the new key secrets are returned only this once",
    params: credentialParams,
    body: compromise.CompromiseCredentialRequest,
    response: compromise.CompromisedCredential,
    run: (service, caller, { params, body }) => compromise.compromiseCredential(service, caller, params, body),
  }),
];
