import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, "..");
const specPath = path.resolve(webDir, "../docs/admin-api/openapi.json");
const generatedPath = path.resolve(webDir, "src/api/generated.ts");
const cliPath = path.resolve(webDir, "node_modules/.bin/openapi-typescript");

if (!fs.existsSync(generatedPath)) {
  console.error(`Missing generated OpenAPI types at ${generatedPath}. Run: npm --prefix web run gen:api`);
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kman-openapi-check-"));
const tmpOut = path.join(tmpDir, "generated.ts");
try {
  execFileSync(cliPath, [specPath, "-o", tmpOut], { stdio: "inherit" });
  const expected = fs.readFileSync(tmpOut, "utf8");
  const actual = fs.readFileSync(generatedPath, "utf8");
  if (expected !== actual) {
    console.error("src/api/generated.ts is out of date with docs/admin-api/openapi.json. Run: npm --prefix web run gen:api");
    process.exit(1);
  }
  console.log("OpenAPI TypeScript types are up to date.");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
