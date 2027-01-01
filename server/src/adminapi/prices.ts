import * as overrides from "../admin/priceoverrides.ts";
import * as admin from "../admin/prices.ts";
import { handle } from "./route.ts";
import { endpoints } from "./spec.ts";

export const priceRoutes = [
  handle(endpoints.listPrices, (service, caller, { query }) => admin.listPrices(service, caller, query)),
  handle(endpoints.getPriceDataStatus, admin.priceDataStatus),
  handle(endpoints.setPriceOverride, (service, caller, { body }) => overrides.setPriceOverride(service, caller, body)),
  handle(endpoints.removePriceOverride, (service, caller, { query }) => overrides.removePriceOverride(service, caller, query)),
  handle(endpoints.importPriceOverrides, (service, caller, { body }) => overrides.importPriceOverrides(service, caller, body)),
];
