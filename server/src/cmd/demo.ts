import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DemoClock, demoGeo, demoHistoryMs, startDemoUpstream } from "../run/demo.ts";
import { errorText } from "../token/text.ts";
import { showDashboard, type Desktop } from "./browser.ts";
import { configFile } from "./config.ts";
import { describeFlags, parseFlags } from "./flags.ts";
import { initialize } from "./init.ts";
import { serveInstall, type ServeSys } from "./serve.ts";
import type { Env } from "./sys.ts";

const flags = [
  { name: "config-dir", takes: "string", usage: "refused: the demo makes an install of its own" },
  { name: "no-open", usage: "print the dashboard URL instead of opening a browser" },
  { name: "print-link", usage: "print the dashboard link and SSH tunnel commands instead of opening a browser" },
] as const;

// Strips every KMAN_ environment variable so the demo never reads or points at an operator's real install.
export function demoEnv(env: Env): Env {
  const out: Env = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.toUpperCase().startsWith("KMAN_")) out[key] = value;
  }
  return out;
}

export async function demo(args: string[], sys: ServeSys & { desktop: Desktop }): Promise<number> {
  const parsed = parseFlags(flags, args);
  if (!parsed.ok) {
    sys.stderr.write(`${parsed.message}Usage of demo:\n${describeFlags(flags)}`);
    return 1;
  }
  if (parsed.rest.length > 0) {
    sys.stderr.write("usage: kman demo [--no-open] [--print-link]\n");
    return 1;
  }
  const configDir = parsed.flags["config-dir"];
  if (configDir !== "") {
    const why = fs.existsSync(path.join(configDir, configFile))
      ? `${configDir} holds a kman install, and kman demo never runs against one`
      : "kman demo makes a throwaway install of its own and takes no config directory";
    sys.stderr.write(
      `kman demo: ${why}: it is a throwaway install, with a mock upstream and fake data, in a temporary directory that it deletes when it stops. Run it with no --config-dir.\n`,
    );
    return 1;
  }
  try {
    await runDemo(sys, parsed.flags["print-link"] || parsed.flags["no-open"]);
    return 0;
  } catch (err) {
    sys.stderr.write(`kman demo: ${errorText(err)}\n`);
    return 1;
  }
}

function tempBase(env: Env): string {
  const keys = process.platform === "win32" ? ["TEMP", "TMP", "TMPDIR"] : ["TMPDIR", "TMP", "TEMP"];
  for (const key of keys) {
    const value = env[key];
    if (value) return value;
  }
  return os.tmpdir();
}

async function runDemo(sys: ServeSys & { desktop: Desktop }, printLink: boolean): Promise<void> {
  const stop = new AbortController();
  const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  // Keep signal handlers registered until after cleanup so a second Ctrl+C cannot interrupt deleting the temp directory.
  const onSignal = () => stop.abort();
  for (const signal of signals) process.on(signal, onSignal);

  let dir = "";
  let primary: unknown;
  let failed = false;
  try {
    dir = fs.mkdtempSync(path.join(tempBase(sys.env), "kman-demo-"));
    const clock = new DemoClock(undefined, -demoHistoryMs);
    const demoSys: ServeSys = { ...sys, env: demoEnv(sys.env), now: clock.now, stdout: { write: () => {} } };
    await initialize(dir, demoSys, {
      demo: {
        dataDir: path.join(dir, "data"),
        proxyListen: "127.0.0.1:0",
        adminListen: "127.0.0.1:0",
        trustedProxies: ["127.0.0.1/32", "::1/128"],
      },
    });
    const mock = await startDemoUpstream();
    try {
      sys.stdout.write(
        `DEMO: a throwaway install in ${dir}, with a mock upstream and fake data.\n` +
          "Nothing leaves this machine, and everything here is deleted when you stop it.\n\nPreparing a week of traffic...\n",
      );
      await serveInstall(demoSys, {
        configDir: dir,
        allowDebug: true,
        makesKey: false,
        demo: { clock: clock.buffer, mockPort: mock.port, flushEveryMs: 100 },
        geoip: demoGeo,
        logLevel: "warn",
        stop: stop.signal,
        ready: async ({ dashboard }) => {
          sys.stdout.write("\nThe demo is ready. Press Ctrl+C to stop it and delete it.\n");
          if (!dashboard) return;
          const url = `${dashboard.url}/ui/`;
          const port = new URL(dashboard.url).port;
          await showDashboard({ url, port, configDir: dir }, printLink, sys);
        },
      });
    } finally {
      await mock.close();
    }
  } catch (err) {
    primary = err;
    failed = true;
  } finally {
    let cleanupErr: unknown;
    if (dir !== "" && fs.existsSync(dir)) {
      try {
        fs.rmSync(dir, { recursive: true });
      } catch (rerr) {
        cleanupErr = new Error(`could not delete ${dir}: ${errorText(rerr)}`, { cause: rerr });
      }
    }
    for (const signal of signals) process.off(signal, onSignal);
    if (cleanupErr && !failed) {
      primary = cleanupErr;
      failed = true;
    } else if (cleanupErr && failed) {
      sys.stderr.write(`kman demo: ${errorText(cleanupErr)}\n`);
    }
  }
  if (failed) throw primary;
}
