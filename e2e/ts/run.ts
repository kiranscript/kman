// Runs the suite against the kman executable KMAN_E2E_BIN names.
//
//   npm test                    every group but those that run alone
//   npm test -- spend gateway   these groups
//   npm test -- canary_deadline a group that runs alone
//   npm test -- --node          only what node-groups.json switches on, for the Node build
//   npm test -- --node --safe   the Node build in safe mode (--node-options=--jitless), on Linux
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readSwitches } from "./lib/switches.ts";

const args = process.argv.slice(2);
const node = args.includes("--node");
const safe = args.includes("--safe");
const asked = args.filter((arg) => arg !== "--node" && arg !== "--safe");
const files = readdirSync(import.meta.dirname).filter((file) => file.endsWith(".test.ts"));
const all = files.map((file) => file.slice(0, -".test.ts".length));
const on = node ? Object.keys(readSwitches()) : all;
/** Groups that measure time: they run by themselves, when they are asked for. */
const alone = ["canary_deadline"];

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

// npm runs this in e2e/ts: a relative path is from where npm was called.
const kman = resolve(process.env.INIT_CWD ?? "", process.env.KMAN_E2E_BIN ?? "");
if (!process.env.KMAN_E2E_BIN || !existsSync(kman)) stop("set KMAN_E2E_BIN to the kman executable to test");
if (safe && !node) stop("--safe is only for the Node build (pass --node too)");
if (safe && process.platform !== "linux") stop("--safe is supported on Linux");
if (safe && !existsSync(join(dirname(kman), "kman-harden.node")) && !existsSync("/usr/lib/kman/kman-harden.node")) {
  stop("safe mode needs kman-harden.node beside KMAN_E2E_BIN or at /usr/lib/kman/kman-harden.node");
}
const missing = [...asked, ...on].filter((group) => !all.includes(group));
if (missing.length > 0) stop(`there is no group ${missing.join(", ")}; there are ${all.join(", ")}.`);
const off = asked.filter((group) => !on.includes(group));
if (off.length > 0) stop(`node-groups.json does not switch on ${off.join(", ")}`);
const crowded = asked.length > 1 ? asked.filter((group) => alone.includes(group)) : [];
if (crowded.length > 0) stop(`${crowded.join(", ")} runs alone: ask for nothing else with it`);
const groups = asked.length > 0 ? asked : on.filter((group) => !alone.includes(group));
if (groups.length === 0) {
  console.log("node-groups.json switches on no group yet: nothing to run");
  process.exit(0);
}

const { status } = spawnSync(
  process.execPath,
  // Each file is a process that starts several kmans at a time (lib/suite.ts).
  ["--test", `--test-concurrency=${Math.min(4, availableParallelism())}`, ...groups.map((group) => join(import.meta.dirname, `${group}.test.ts`))],
  { stdio: "inherit", env: { ...process.env, KMAN_E2E_BIN: kman, KMAN_E2E_SERVER: node ? "node" : "", KMAN_E2E_SAFE: safe ? "1" : "" } },
);
process.exit(status ?? 1);
