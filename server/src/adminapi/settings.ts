import * as admin from "../admin/settings.ts";
import { handle } from "./route.ts";
import { endpoints } from "./spec.ts";

export const settingsRoutes = [
  handle(endpoints.getSettings, admin.getSettings),
  handle(endpoints.updateSettings, (service, caller, { body }) => admin.updateSettings(service, caller, body)),
];
