import * as admin from "../admin/settings.ts";
import { route } from "./route.ts";

export const settingsRoutes = [
  route({
    method: "GET",
    path: "/settings",
    id: "getSettings",
    summary: "Read the install's settings",
    response: admin.Settings,
    run: admin.getSettings,
  }),
  route({
    method: "PATCH",
    path: "/settings",
    id: "updateSettings",
    summary: "Change some settings; each change is audited",
    body: admin.SettingsUpdate,
    response: admin.Settings,
    run: (service, caller, { body }) => admin.updateSettings(service, caller, body),
  }),
];
