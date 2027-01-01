// Builds kman: bundles src/main.ts and puts it, with the Node running this script, into one executable. A release sets
// KMAN_VERSION, KMAN_COMMIT and KMAN_DATE. Two builds of one commit are the same, byte for byte.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

process.chdir(import.meta.dirname);

/** @returns {never} */
function fail(why) {
  console.error(why);
  process.exit(1);
}
const { KMAN_VERSION, KMAN_COMMIT, KMAN_DATE } = process.env;
const release = Boolean(KMAN_VERSION || KMAN_COMMIT || KMAN_DATE);
if (release && !(KMAN_VERSION && KMAN_COMMIT && KMAN_DATE)) fail("A release build needs all of KMAN_VERSION, KMAN_COMMIT and KMAN_DATE.");

/** @type {string} */
const pinned = JSON.parse(fs.readFileSync("package.json", "utf8")).engines.node;
if (process.versions.node !== pinned) fail(`kman ships the Node that builds it, so build with the pinned ${pinned}, not ${process.versions.node}.`);
const target = `${process.platform}-${process.arch}`;
const node = fs.readFileSync(process.execPath);
const runtime = JSON.parse(fs.readFileSync("node-runtime.json", "utf8"));
if (runtime.version !== pinned || createHash("sha256").update(node).digest("hex") !== runtime.sha256[target]) {
  fail(`${process.execPath} is not the Node ${pinned} that nodejs.org released for ${target}, as node-runtime.json names it. kman ships the Node that builds it, so build with that one.`);
}

const out = path.join("build", process.platform === "win32" ? "kman.exe" : "kman");
fs.rmSync("build", { recursive: true, force: true });
fs.mkdirSync("build");

// What kman version prints. A release names all three values. Any other build takes them from git, as the Go toolchain
// stamps a Go build: the version counts from the last tag, and the date is the commit's, never the time of the build.
function stamp() {
  if (release) return { version: KMAN_VERSION, commit: KMAN_COMMIT, built: KMAN_DATE, modified: false };
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const [commit, seconds] = git("log", "-1", "--no-show-signature", "--format=%H %ct").split(" ");
  const built = new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
  const modified = git("status", "--porcelain", ":/") !== "";
  const tagged = (...args) =>
    git("-c", "versionsort.suffix=-", "tag", "--sort=-v:refname", ...args).split("\n").find((tag) => /^v[01]\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag));
  const since = `${built.replace(/\D/g, "")}-${commit.slice(0, 12)}`;
  const last = tagged("--merged", "HEAD");
  const next = !last ? "v0.0.0-" : last.includes("-") ? `${last}.0.` : `${last.replace(/\d+$/, (patch) => Number(patch) + 1)}-0.`;
  return { version: (tagged("--points-at", "HEAD") ?? next + since) + (modified ? "+dirty" : ""), commit, built, modified };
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

const inputs = new Set();
async function bundle(entry, name) {
  const outfile = path.join("build", name);
  const { warnings, metafile } = await build({ absWorkingDir: import.meta.dirname, entryPoints: [entry], outfile, bundle: true, platform: "node", format: "cjs", target: "node26", define, metafile: true });
  if (warnings.length > 0) process.exit(1);
  for (const input of Object.keys(metafile.inputs)) inputs.add(input);
  return outfile;
}

// Code that runs in a worker thread is a bundle of its own, carried as an asset: list src/run/<name>.ts here, and start
// it with new Worker(getAsset("<name>.js", "utf8"), { eval: true }).
/** @type {string[]} */
const workers = ["control-thread", "backup-thread"];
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
// The packages in the pages, which the dashboard's own build lists.
const pagesPackages = path.join("..", "web", ".vite", "packages.json");
if (!assets["ui/index.html"] || !fs.existsSync(pagesPackages)) {
  const missing = "The dashboard's pages are not built, so this kman has none: npm --prefix web run build makes them.";
  if (release) fail(missing);
  console.warn(missing);
}

const cc = (...args) => execFileSync(process.env.CC || "cc", ["-O2", "-Wall", "-Wextra", "-Werror", ...args], { stdio: "inherit" });
// What turns off core dumps and ptrace in safe mode, where node:ffi can't run. It sits beside the executable. Its C API is
// Node's stable one, whose headers come with Node.
if (process.platform !== "win32") {
  const include = path.join(path.dirname(process.execPath), "..", "include", "node");
  const shared = process.platform === "darwin" ? ["-bundle", "-undefined", "dynamic_lookup"] : ["-shared", "-fPIC"];
  cc(...shared, "-I", include, "-o", "build/kman-harden.node", "src/vault/harden.c");
}
// /usr/bin/kman in the .deb and the .rpm. Static, so that it starts wherever Node does.
if (process.platform === "linux") cc("-static", "-s", "-o", "build/kman-launcher", path.join("..", "packaging", "node", "launcher.c"));

// Node's own executable is signed by its makers. With kman inside, that signature is no longer true, so it goes: kman.exe
// is unsigned, as the Go one is. The signature is the end of the file, and the headers say where it starts.
function unsigned(exe) {
  const headers = exe.readUInt32LE(0x3c) + 24;
  const entry = headers + (exe.readUInt16LE(headers) === 0x20b ? 112 : 96) + 4 * 8;
  const [start, size] = [exe.readUInt32LE(entry), exe.readUInt32LE(entry + 4)];
  if (size === 0 || start + size !== exe.length) fail("node.exe does not end with its signature.");
  const bare = Buffer.from(exe.subarray(0, start));
  bare.fill(0, entry, entry + 8);
  return bare;
}
// Node for Linux comes with its symbol table, a quarter of its size, which only a debugger reads. Without it the image and
// the packages keep within the limits of #297. What add-ons link to is in another table, which stays.
const changed = process.platform === "win32" || process.platform === "linux";
const executable = changed ? path.join("build", "node") : process.execPath;
if (process.platform === "win32") fs.writeFileSync(executable, unsigned(node));
if (process.platform === "linux") execFileSync("strip", ["--strip-all", "-o", executable, process.execPath], { stdio: "inherit" });

const config = {
  main: await bundle("src/main.ts", "main.cjs"),
  output: out,
  executable,
  assets,
  disableExperimentalSEAWarning: true,
  execArgv: nodeOptions,
  // Covers main.cjs; worker threads run via eval, so src/cmd/runtime.ts strips NODE_* via execve on Unix and refuses
  // NODE_COMPILE_CACHE on Windows so workers never read or write a compile cache directory.
  useCodeCache: true,
  // NODE_OPTIONS must load nothing into kman. Safe mode is asked for on the command line: --node-options=--jitless.
  execArgvExtension: "cli",
};
fs.writeFileSync("build/sea.json", JSON.stringify(config));
// Compiled code has the order of V8's hash tables in it, which is random unless it is given a seed. That is for this step
// alone: kman picks its own seed each time it starts. V8 would refuse code compiled under --hash-seed.
execFileSync(process.execPath, ["--random-seed=1", "--build-sea=build/sea.json"], { stdio: ["ignore", "ignore", "inherit"] });
if (changed) fs.rmSync(executable);
// Apple silicon runs no unsigned code. "-" is an ad-hoc signature.
if (process.platform === "darwin") execFileSync("codesign", ["--sign", "-", "--force", out], { stdio: "inherit" });

// What is inside, for the release's SBOM (tools/ts/release), and the licences that must travel with it.
const read = (file) => fs.readFileSync(file, "utf8");
const folders = [...new Set([...inputs].map((input) => /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1]).filter((folder) => folder !== undefined))];
const own = folders.sort().map((folder) => {
  const { name, version, license } = JSON.parse(read(path.join(folder, "package.json")));
  const notice = fs.readdirSync(folder).filter((file) => /^(licen[cs]e|notice)/i.test(file)).sort().map((file) => read(path.join(folder, file))).join("\n");
  return { name, version, license, notice, in: "the server" };
});
const inPages = fs.existsSync(pagesPackages) ? JSON.parse(read(pagesPackages)).map((one) => ({ ...one, in: "the dashboard" })) : [];
const packages = [...own, ...inPages];
fs.writeFileSync("build/contents.json", `${JSON.stringify({ target, node: process.versions, packages: packages.map(({ name, version, license, in: where }) => ({ name, version, license, in: where })) }, null, 2)}\n`);
const license = [path.join(path.dirname(process.execPath), "LICENSE"), path.join(path.dirname(process.execPath), "..", "LICENSE")].find((file) => fs.existsSync(file));
if (!license && release) fail(`Node's LICENSE, which must travel with it, is not beside ${process.execPath}.`);
const heading = (title) => `${"=".repeat(80)}\n${title}\n${"=".repeat(80)}\n\n`;
const notices = [
  `kman's executable holds Node.js ${pinned} and the npm packages below. Their licences follow.\n\n`,
  heading(`Node.js ${pinned}`) + (license ? read(license) : ""),
  ...packages.map((one) => heading(`${one.name} ${one.version} (${one.license}), in ${one.in}`) + one.notice),
];
fs.writeFileSync("build/NOTICE-third-party", `${notices.map((text) => text.replaceAll("\r\n", "\n").trimEnd()).join("\n\n")}\n`);

console.log(`built server/${out.replaceAll("\\", "/")} with Node ${pinned}`);
