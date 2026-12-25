import file from "../../../internal/pricing/table.json" with { type: "json" };
import { tableOf, type Table } from "./table.ts";

let table: Table | undefined;

// The table this kman was built with (docs/price-data.md). A test reads it, so a bad one never ships.
export const builtin = (): Table => (table ??= tableOf(file));
