import * as admin from "../admin/audit.ts";
import { handle } from "./route.ts";
import { endpoints } from "./spec.ts";

export const auditRoutes = [
  handle(endpoints.listAudit, (service, caller, { query }) => admin.readAudit(service, caller, query)),
  handle(endpoints.listAuditNames, admin.listAuditNames),
];
