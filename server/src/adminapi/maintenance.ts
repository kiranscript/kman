import { createBackup } from "../admin/backup.ts";
import { pruneData, PruneRequest, PruneResult } from "../admin/prune.ts";
import { getUpdateStatus, UpdateStatus } from "../admin/update.ts";
import { downloadRoute, route } from "./route.ts";

export const maintenanceRoutes = [
  downloadRoute({
    method: "POST",
    path: "/backup",
    id: "createBackup",
    summary: "Download a consistent copy of the database, made while kman runs; it holds ciphertext only, so it opens only with the master key",
    download: createBackup,
  }),
  route({
    method: "POST",
    path: "/prune",
    id: "pruneData",
    summary: "Delete events, hourly usage and delivered alerts older than a date, and with audit_log the audit log's entries too; the prune is audited",
    body: PruneRequest,
    response: PruneResult,
    run: (service, caller, { body }) => pruneData(service, caller, body),
  }),
  route({
    method: "GET",
    path: "/update",
    id: "getUpdateStatus",
    summary: "Say whether a newer kman release is known; only an install with update_check on ever asks",
    response: UpdateStatus,
    run: getUpdateStatus,
  }),
];
