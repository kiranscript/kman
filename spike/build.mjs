// Bundles the spike and builds the single-file executable for the platform this runs on.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
const win = process.platform === "win32", out = "build/kman-spike" + (win ? ".exe" : "");
fs.mkdirSync("build", { recursive: true });
const common = { bundle: true, platform: "node", format: "cjs", target: "node26", minify: false, logLevel: "warning" };
await build({ ...common, entryPoints: ["src/control.ts"], outfile: "build/control.cjs" });
await build({ ...common, entryPoints: ["src/main.ts"], outfile: "build/main.cjs" });
fs.writeFileSync("build/sea.json", JSON.stringify({ main: "build/main.cjs", output: out, disableExperimentalSEAWarning: true,
  execArgv: ["--disable-sigusr1", "--disable-warning=ExperimentalWarning"], execArgvExtension: "cli", assets: { "control.js": "build/control.cjs" } }));
fs.rmSync(out, { force: true });
execFileSync(process.execPath, ["--build-sea=build/sea.json"], { stdio: "inherit" });
if (process.platform === "darwin") execFileSync("codesign", ["--sign", "-", "--force", out], { stdio: "inherit" });
if (!win) {
  const include = path.join(path.dirname(path.dirname(process.execPath)), "include/node");
  const mac = process.platform === "darwin" ? ["-undefined", "dynamic_lookup"] : [];
  execFileSync("cc", ["-shared", "-fPIC", "-O2", "-Wall", "-Wextra", "-I", include, ...mac, "-o", "build/kman-harden.node", "src/harden.c"], { stdio: "inherit" });
}
console.log(out, (fs.statSync(out).size / 1e6).toFixed(1), "MB");
