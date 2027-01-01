import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(here, "..");
const repoRoot = path.resolve(webDir, "..");

export default async function globalSetup(): Promise<void> {
  if (process.env.KMAN_BIN) {
    process.env.KMAN_BIN = path.resolve(process.env.KMAN_BIN);
    return;
  }

  const indexHTML = path.join(repoRoot, "internal/dashboard/spadist/index.html");
  if (!fs.existsSync(indexHTML)) {
    execFileSync("npm", ["run", "build"], { cwd: webDir, stdio: "inherit" });
  }

  const outBin = path.join(webDir, ".vite/kman-e2e");
  fs.mkdirSync(path.dirname(outBin), { recursive: true });
  execFileSync("go", ["build", "-o", outBin, "./cmd/kman"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  process.env.KMAN_BIN = outBin;
}
