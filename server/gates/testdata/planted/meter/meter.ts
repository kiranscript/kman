// Clean: a comment is no import, import "../admin/admin.ts", and data outside src is no module.
import "../store/store.ts";
import table from "../../../table.json" with { type: "json" };
export const text = 'import "../admin/admin.ts"';
export default table;
