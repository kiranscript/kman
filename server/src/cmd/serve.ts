import fs from "node:fs";
import path from "node:path";
import type { Worker } from "node:worker_threads";
import { noDashboard, planDashboard, type DashboardPlan } from "../run/dashboard-plan.ts";
import type { GeoLookup } from "../run/demo.ts";
import { runGateway, type Served } from "../run/gateway-thread.ts";
import type { DemoStart, Start } from "../run/messages.ts";
import { warmUpMs } from "../run/warm.ts";
import type { GeoIP } from "../policy/geoip.ts";
import { databaseFile } from "../store/store.ts";
import { textLogger, type Logger, type LogLevel } from "../token/log.ts";
import { errorText } from "../token/text.ts";
import { configFile, keyFileVariable, loadConfig } from "./config.ts";
import { parseCommand } from "./flags.ts";
import { openGeoIP } from "./geoip.ts";
import { hardened } from "./harden.ts";
import { sentenceOf } from "./help.ts";
import { hasOutsideKey, initialize, keyInDataDir } from "./init.ts";
import { isInside, resolveConfigDir } from "./paths.ts";
import { movingSteps } from "./service-plan.ts";
import type { Sys } from "./sys.ts";
import { logEvent, startedByServiceManager } from "./windows.ts";

const command = {
  usage: "serve [--config-dir dir] [--allow-debug]",
  summary: sentenceOf("serve"),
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

export async function serve(args: string[], sys: ServeSys): Promise<number> {
  const parsed = parseCommand(command, args, sys.stderr);
  if (!parsed.ok) return parsed.code;
  const { "config-dir": configDir, "allow-debug": allowDebug } = parsed.flags;
  try {
    if (process.platform === "win32" && startedByServiceManager()) {
      const why = `kman serve: ${movingSteps({ configDir: configDir || "<your config directory>", allowDebug })}`;
      logEvent(why); // nobody sees the stderr of a Windows service
      sys.stderr.write(why);
      return 1;
    }
    return await serveInstall(sys, { configDir, allowDebug, makesKey: false });
  } catch (err) {
    sys.stderr.write(`kman serve: ${errorText(err)}\n`);
    return 1;
  }
}

export type Install = {
  configDir: string; // empty for the system's
  allowDebug: boolean;
  makesKey: boolean; // of its own, for a new install that is given none
  demo?: DemoStart;
  geoip?: GeoLookup;
  logLevel?: LogLevel;
  stop?: AbortSignal;
  ready?: (served: Served) => Promise<void>; // called once kman serves
};

// Runs kman until SIGINT or SIGTERM, and returns its exit code.
export async function serveInstall(sys: ServeSys, { configDir, allowDebug, makesKey, demo, geoip: fallbackGeo, logLevel, stop: givenStop, ready }: Install): Promise<number> {
  const log = textLogger((line) => sys.stderr.write(line), sys.now, logLevel);
  const owned = givenStop ? undefined : new AbortController();
  const signals = ["SIGINT", "SIGTERM"] as const;
  const onSignal = () => {
    for (const signal of signals) process.off(signal, onSignal); // so a second one ends the process at once
    owned?.abort();
  };
  if (owned) for (const signal of signals) process.on(signal, onSignal);
  try {
    if (!allowDebug) hardened();
    const { start, geoip } = await prepare(configDir, makesKey, demo, sys, log);
    const { now, monotonic } = sys;
    await runGateway(sys.startControl(start), {
      config: start.config,
      geoip: geoip ?? fallbackGeo,
      demo: Boolean(demo),
      log,
      now,
      monotonic,
      warmUpMs: sys.safeMode ? 0 : warmUpMs,
      ready,
      stop: givenStop ?? owned!.signal,
    });
    log.info("stopped");
    return 0;
  } finally {
    if (owned) for (const signal of signals) process.off(signal, onSignal);
  }
}

// Reads kman.yaml, which it writes first when this is a new install, and refuses what kman can't run safely.
async function prepare(asked: string, makesKey: boolean, demo: DemoStart | undefined, sys: Sys, log: Logger): Promise<{ start: Start; geoip: GeoIP | undefined }> {
  process.umask(0o077); // a worker thread can't set it, and what kman makes is private, such as its admin socket
  const configDir = resolveConfigDir(asked, sys.env);
  const file = path.join(configDir, configFile);
  const isNew = !fs.existsSync(file);
  if (isNew) {
    if (!makesKey && !hasOutsideKey(sys.env)) {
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
  const effectiveKeyPath =
    config.master_key_file !== ""
      ? config.master_key_file
      : config.key_source === "systemd-creds" && sys.env["CREDENTIALS_DIRECTORY"]
        ? path.join(sys.env["CREDENTIALS_DIRECTORY"], "master.key")
        : "";
  if (effectiveKeyPath !== "" && isInside(config.data_dir, effectiveKeyPath)) {
    if (!config.allow_key_in_data_dir) throw new Error(`${effectiveKeyPath}: ${keyInDataDir}. Move it out, or set allow_key_in_data_dir: true if you accept that`);
    log.warn("the master key file is inside the data directory (allow_key_in_data_dir is set)", { path: effectiveKeyPath });
  }
  const { geoip, paths } = openGeoIP(config);
  return { start: { config, dashboard, geoip: paths, ...(demo && { demo }) }, geoip };
}
