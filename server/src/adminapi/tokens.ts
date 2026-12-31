import * as admin from "../admin/tokens.ts";
import { handle } from "./route.ts";
import { endpoints } from "./spec.ts";

export const tokenRoutes = [
  handle(endpoints.whoami, admin.whoami),
  handle(endpoints.listAdminTokens, admin.listAdminTokens),
  handle(endpoints.createAdminToken, (service, caller, { body }) => admin.createAdminToken(service, caller, body)),
  handle(endpoints.rotateAdminToken, (service, caller, { params }) => admin.rotateAdminToken(service, caller, params)),
  handle(endpoints.revokeAdminToken, (service, caller, { params }) => admin.revokeAdminToken(service, caller, params)),
];
