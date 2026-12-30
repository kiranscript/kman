// The whole admin API. Each area has a file of its own, and a line here, by name.
import { auditRoutes } from "./audit.ts";
import { channelRoutes } from "./channels.ts";
import { credentialRoutes } from "./credentials.ts";
import { eventRoutes } from "./events.ts";
import { keyRoutes } from "./keys.ts";
import { maintenanceRoutes } from "./maintenance.ts";
import { priceRoutes } from "./prices.ts";
import type { Route } from "./route.ts";
import { settingsRoutes } from "./settings.ts";
import { tokenRoutes } from "./tokens.ts";
import { upstreamRoutes } from "./upstreams.ts";
import { usageRoutes } from "./usage.ts";

export const routes: readonly Route[] = [
  ...auditRoutes,
  ...channelRoutes,
  ...credentialRoutes,
  ...eventRoutes,
  ...keyRoutes,
  ...maintenanceRoutes,
  ...priceRoutes,
  ...settingsRoutes,
  ...tokenRoutes,
  ...upstreamRoutes,
  ...usageRoutes,
];
