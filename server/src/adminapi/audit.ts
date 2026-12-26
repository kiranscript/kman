import * as admin from "../admin/audit.ts";
import { route } from "./route.ts";

export const auditRoutes = [
  route({
    method: "GET",
    path: "/audit",
    id: "listAudit",
    summary: "Read a page of the audit log, oldest entry first, narrowed by actor or action",
    query: admin.AuditQuery,
    response: admin.AuditPage,
    run: (service, caller, { query }) => admin.readAudit(service, caller, query),
  }),
  route({
    method: "GET",
    path: "/audit/names",
    id: "listAuditNames",
    summary: "List every actor and action the audit log holds",
    response: admin.AuditNames,
    run: admin.listAuditNames,
  }),
];
