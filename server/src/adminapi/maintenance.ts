import { createBackup } from "../admin/backup.ts";
import { pruneData } from "../admin/prune.ts";
import { getUpdateStatus } from "../admin/update.ts";
import { handle, handleDownload } from "./route.ts";
import { endpoints } from "./spec.ts";

export const maintenanceRoutes = [
  handleDownload(endpoints.createBackup, createBackup),
  handle(endpoints.pruneData, (service, caller, { body }) => pruneData(service, caller, body)),
  handle(endpoints.getUpdateStatus, getUpdateStatus),
];
