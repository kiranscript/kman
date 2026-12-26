import * as overrides from "../admin/priceoverrides.ts";
import * as admin from "../admin/prices.ts";
import { route } from "./route.ts";

export const priceRoutes = [
  route({
    method: "GET",
    path: "/prices",
    id: "listPrices",
    summary: "List the built-in price table, how old it is, and the price overrides",
    query: admin.PriceQuery,
    response: admin.PriceList,
    run: (service, caller, { query }) => admin.listPrices(service, caller, query),
  }),
  route({
    method: "GET",
    path: "/prices/status",
    id: "getPriceDataStatus",
    summary: "Say how old the built-in price table is, and whether to upgrade",
    response: admin.PriceDataStatus,
    run: admin.priceDataStatus,
  }),
  route({
    method: "PUT",
    path: "/price-overrides",
    id: "setPriceOverride",
    summary: "Set a price override, install-wide or on one upstream; it wins over the built-in entries until removed",
    body: overrides.PriceOverrideSet,
    response: overrides.PriceOverride,
    run: (service, caller, { body }) => overrides.setPriceOverride(service, caller, body),
  }),
  route({
    method: "DELETE",
    path: "/price-overrides",
    id: "removePriceOverride",
    summary: "Remove a price override",
    query: overrides.PriceOverrideRef,
    response: overrides.PriceOverride,
    run: (service, caller, { query }) => overrides.removePriceOverride(service, caller, query),
  }),
  route({
    method: "POST",
    path: "/price-overrides/import",
    id: "importPriceOverrides",
    summary: "Set many price overrides, all or none",
    body: overrides.PriceOverrideImport,
    response: overrides.PriceOverrideImportResult,
    run: (service, caller, { body }) => overrides.importPriceOverrides(service, caller, body),
  }),
];
