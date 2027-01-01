import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openAPI } from "../../server/src/adminapi/openapi.ts";
import { endpointList } from "../../server/src/adminapi/spec.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, "..");
const specPath = path.resolve(webDir, "../docs/admin-api/openapi.json");
const generatedPath = path.resolve(webDir, "src/api/generated.ts");

if (fs.existsSync(generatedPath)) {
  console.error(`Remove ${generatedPath}: the dashboard now imports types directly from server/src/adminapi/types.ts.`);
  process.exit(1);
}

const expected = openAPI(endpointList);
const actual = fs.readFileSync(specPath, "utf8").replaceAll("\r\n", "\n");
if (expected !== actual) {
  console.error("docs/admin-api/openapi.json is out of date with server/src/adminapi/spec.ts. Run: node tools/ts/reference/main.ts openapi --write");
  process.exit(1);
}

console.log("Admin API OpenAPI document matches the shared server definitions, and src/api/generated.ts is gone.");
