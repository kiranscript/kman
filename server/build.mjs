// Builds kman: bundles src/main.ts and puts it, with the Node running this script, into one executable.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

process.chdir(import.meta.dirname);
/** @type {string} */
const pinned = JSON.parse(fs.readFileSync("package.json", "utf8")).engines.node;
if (process.versions.node !== pinned) {
  console.error(`kman ships the Node that builds it, so build with the pinned ${pinned}, not ${process.versions.node}.`);
  process.exit(1);
}

const out = path.join("build", process.platform === "win32" ? "kman.exe" : "kman");
fs.rmSync("build", { recursive: true, force: true });
fs.mkdirSync("build");

// What kman version prints. A release names all three values. Any other build takes them from git, as the Go toolchain
// stamps a Go build: the version counts from the last tag, and the date is the commit's, never the time of the build.
function stamp() {
  const { KMAN_VERSION, KMAN_COMMIT, KMAN_DATE } = process.env;
  if (KMAN_VERSION && KMAN_COMMIT && KMAN_DATE) return { version: KMAN_VERSION, commit: KMAN_COMMIT, built: KMAN_DATE, modified: false };
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const [commit, seconds] = git("log", "-1", "--no-show-signature", "--format=%H %ct").split(" ");
  const built = new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
  const modified = git("status", "--porcelain", ":/") !== "";
  const release = (...args) =>
    git("-c", "versionsort.suffix=-", "tag", "--sort=-v:refname", ...args).split("\n").find((tag) => /^v[01]\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag));
  const since = `${built.replace(/\D/g, "")}-${commit.slice(0, 12)}`;
  const last = release("--merged", "HEAD");
  const next = !last ? "v0.0.0-" : last.includes("-") ? `${last}.0.` : `${last.replace(/\d+$/, (patch) => Number(patch) + 1)}-0.`;
  return { version: (release("--points-at", "HEAD") ?? next + since) + (modified ? "+dirty" : ""), commit, built, modified };
}
const nodeOptions = [
  "--disable-sigusr1",
  // OPENSSL_CONF can name a library to load.
  `--openssl-config=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
  // Nothing kman runs is new to it. Safe mode warns, as a plain Warning, that it can't use the code cache.
  "--disable-warning=ExperimentalWarning",
  "--disable-warning=Warning",
];
// src/cmd/runtime-options.ts refuses any other but safe mode's.
const define = { KMAN_STAMP: JSON.stringify(stamp()), KMAN_NODE_OPTIONS: JSON.stringify(nodeOptions) };

async function bundle(entry, name) {
  const outfile = path.join("build", name);
  const { warnings } = await build({ absWorkingDir: import.meta.dirname, entryPoints: [entry], outfile, bundle: true, platform: "node", format: "cjs", target: "node26", define });
  if (warnings.length > 0) process.exit(1);
  return outfile;
}

// Code that runs in a worker thread is a bundle of its own, carried as an asset: list src/run/<name>.ts here, and start
// it with new Worker(getAsset("<name>.js", "utf8"), { eval: true }).
/** @type {string[]} */
const workers = ["control-thread"];
const assets = {};
for (const name of workers) assets[`${name}.js`] = await bundle(`src/run/${name}.ts`, `${name}.cjs`);

// The dashboard's pages, as "ui/<path>": npm --prefix web run build makes them. Without them, kman says at /ui what is
// missing.
const pages = path.join("..", "internal", "dashboard", "spadist");
for (const entry of fs.readdirSync(pages, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || entry.name.startsWith(".")) continue;
  const file = path.join(entry.parentPath, entry.name);
  assets[`ui/${path.relative(pages, file).replaceAll("\\", "/")}`] = file;
}
if (!assets["ui/index.html"]) console.warn("The dashboard's pages are not built, so this kman has none: npm --prefix web run build makes them.");

// What turns off core dumps and ptrace in safe mode, where node:ffi can't run. It sits beside the executable. Its C API is
// Node's stable one, whose headers come with Node.
if (process.platform !== "win32") {
  const include = path.join(path.dirname(process.execPath), "..", "include", "node");
  const shared = process.platform === "darwin" ? ["-bundle", "-undefined", "dynamic_lookup"] : ["-shared", "-fPIC"];
  const args = [...shared, "-O2", "-Wall", "-Wextra", "-Werror", "-I", include, "-o", "build/kman-harden.node", "src/vault/harden.c"];
  execFileSync(process.env.CC || "cc", args, { stdio: "inherit" });
}

const config = {
  main: await bundle("src/main.ts", "main.cjs"),
  output: out,
  assets,
  disableExperimentalSEAWarning: true,
  execArgv: nodeOptions,
  // Otherwise NODE_COMPILE_CACHE can name a folder of compiled code to run instead of kman's.
  useCodeCache: true,
  // NODE_OPTIONS must load nothing into kman. Safe mode is asked for on the command line: --node-options=--jitless.
  execArgvExtension: "cli",
};
fs.writeFileSync("build/sea.json", JSON.stringify(config));
execFileSync(process.execPath, ["--build-sea=build/sea.json"], { stdio: ["ignore", "ignore", "inherit"] });
// Apple silicon runs no unsigned code. "-" is an ad-hoc signature.
if (process.platform === "darwin") execFileSync("codesign", ["--sign", "-", "--force", out], { stdio: "inherit" });
console.log(`built server/${out.replaceAll("\\", "/")} with Node ${pinned}`);
