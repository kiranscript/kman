import fs from "node:fs";
import path from "node:path";
import type { Worker } from "node:worker_threads";
import { noDashboard, planDashboard, type DashboardPlan } from "../run/dashboard-plan.ts";
import { runGateway } from "../run/gateway-thread.ts";
import type { Start } from "../run/messages.ts";
import { warmUpMs } from "../run/warm.ts";
import type { GeoIP } from "../policy/geoip.ts";
import { databaseFile } from "../store/store.ts";
import { textLogger, type Logger } from "../token/log.ts";
import { errorText } from "../token/text.ts";
import { harden } from "../vault/harden.ts";
import { configFile, keyFileVariable, loadConfig } from "./config.ts";
import { parseCommand } from "./flags.ts";
import { openGeoIP } from "./geoip.ts";
import { hasOutsideKey, initialize, keyInDataDir } from "./init.ts";
import { isInside, resolveConfigDir } from "./paths.ts";
import type { Sys } from "./sys.ts";

const command = {
  usage: "serve [--config-dir dir] [--allow-debug]",
  summary: "Run the proxy and the dashboard.",
  flags: [
    { name: "allow-debug", usage: "skip the process hardening that keeps the master key out of core dumps and debuggers" },
    { name: "config-dir", takes: "string", usage: "the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\\kman on Windows)" },
  ],
} as const;

export type ServeSys = Sys & {
  monotonic: () => number; // milliseconds, from a clock that nobody sets
  safeMode: boolean; // nothing is compiled, so there is nothing to warm up
  startControl: (start: Start) => Worker;
};

// Runs kman until SIGINT or SIGTERM.
export async function serve(args: string[], sys: ServeSys): Promise<number> {
  const parsed = parseCommand(command, args, sys.stderr);
  if (!parsed.ok) return parsed.code;
  const log = textLogger((line) => sys.stderr.write(line), sys.now);
  const stop = new AbortController();
  const signals = ["SIGINT", "SIGTERM"] as const;
  const onSignal = () => {
    for (const signal of signals) process.off(signal, onSignal); // so a second one ends the process at once
    stop.abort();
  };
  for (const signal of signals) process.on(signal, onSignal);
  try {
    if (!parsed.flags["allow-debug"]) hardened();
    const { start, geoip } = await prepare(parsed.flags["config-dir"], sys, log);
    await runGateway(sys.startControl(start), { config: start.config, geoip, log, now: sys.now, monotonic: sys.monotonic, warmUpMs: sys.safeMode ? 0 : warmUpMs, stop: stop.signal });
  } catch (err) {
    sys.stderr.write(`kman serve: ${errorText(err)}\n`);
    return 1;
  }
  log.info("stopped");
  return 0;
}

function hardened(): void {
  try {
    harden();
  } catch (err) {
    throw new Error(`harden the process before reading the master key (--allow-debug skips this): ${errorText(err)}`, { cause: err });
  }
}

// Reads kman.yaml, which it writes first when this is a new install, and refuses what kman can't run safely.
async function prepare(asked: string, sys: Sys, log: Logger): Promise<{ start: Start; geoip: GeoIP | undefined }> {
  process.umask(0o077); // a worker thread can't set it, and what kman makes is private, such as its admin socket
  const configDir = resolveConfigDir(asked, sys.env);
  const file = path.join(configDir, configFile);
  const isNew = !fs.existsSync(file);
  if (isNew) {
    if (!hasOutsideKey(sys.env)) {
      throw new Error(`${file} does not exist: run kman to initialize, or supply an external master key (KMAN_MASTER_KEY, ${keyFileVariable}, or CREDENTIALS_DIRECTORY)`);
    }
    await initialize(configDir, sys);
  }
  const config = loadConfig(file, sys.env);
  if (isNew) log.info("auto-initialized kman install", { config_dir: configDir, data_dir: config.data_dir, key_source: config.key_source });
  let dashboard: DashboardPlan = noDashboard;
  try {
    dashboard = planDashboard(config);
  } catch (err) {
    log.warn("dashboard disabled", { reason: err as Error });
  }
  // Opening the store would make a database.
  try {
    fs.statSync(path.join(config.data_dir, databaseFile));
  } catch (err) {
    throw new Error(`${config.data_dir} holds no kman database (${errorText(err)}): kman serve never creates a database when kman.yaml already exists`, { cause: err });
  }
  if (config.master_key_file !== "" && isInside(config.data_dir, config.master_key_file)) {
    if (!config.allow_key_in_data_dir) throw new Error(`${config.master_key_file}: ${keyInDataDir}. Move it out, or set allow_key_in_data_dir: true if you accept that`);
    log.warn("the master key file is inside the data directory (allow_key_in_data_dir is set)", { path: config.master_key_file });
  }
  const { geoip, paths } = openGeoIP(config);
  return { start: { config, dashboard, geoip: paths }, geoip };
}
