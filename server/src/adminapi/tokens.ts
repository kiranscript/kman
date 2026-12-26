import { object, string } from "../admin/schema.ts";
import * as admin from "../admin/tokens.ts";
import { route } from "./route.ts";

const params = object("AdminTokenName", { name: string.doc("The admin token's name.") });

export const tokenRoutes = [
  route({
    method: "GET",
    path: "/whoami",
    id: "whoami",
    summary: "Name the admin token this request is made with",
    response: admin.Whoami,
    run: admin.whoami,
  }),
  route({
    method: "GET",
    path: "/admin-tokens",
    id: "listAdminTokens",
    summary: "List every admin token, live or revoked",
    response: admin.AdminTokenList,
    run: admin.listAdminTokens,
  }),
  route({
    method: "POST",
    path: "/admin-tokens",
    id: "createAdminToken",
    summary: "Create a named admin token; its secret is returned only this once",
    status: 201,
    body: admin.CreateAdminTokenRequest,
    response: admin.CreatedAdminToken,
    run: (service, caller, { body }) => admin.createAdminToken(service, caller, body),
  }),
  route({
    method: "POST",
    path: "/admin-tokens/{name}/rotate",
    id: "rotateAdminToken",
    summary: "Give an admin token a new secret; the old one stops working at once",
    params,
    response: admin.CreatedAdminToken,
    run: (service, caller, { params }) => admin.rotateAdminToken(service, caller, params),
  }),
  route({
    method: "POST",
    path: "/admin-tokens/{name}/revoke",
    id: "revokeAdminToken",
    summary: "Revoke an admin token; the install's last live token cannot be revoked",
    params,
    response: admin.AdminToken,
    run: (service, caller, { params }) => admin.revokeAdminToken(service, caller, params),
  }),
];
