import fs from "node:fs";
import path from "node:path";
import { createSetupToken } from "../admin/browser-auth.ts";
import { Admin } from "../admin/service.ts";
import { defaultSettings } from "../admin/settings.ts";
import { originURL, parseOrigin, type Origin } from "../dashboard/origin.ts";
import { planDashboard } from "../run/dashboard-plan.ts";
import { currentDataKey } from "../store/datakeys.ts";
import { databaseFile, Store } from "../store/store.ts";
import { errorText } from "../token/text.ts";
import { Vault } from "../vault/vault.ts";
import { configFile, loadConfig, unixPrefix, type Config } from "./config.ts";
import { parseCommand } from "./flags.ts";
import { hardened } from "./harden.ts";
import { sentenceOf } from "./help.ts";
import { splitHostPort } from "./hostport.ts";
import { keySource } from "./keysource.ts";
import { resolveConfigDir } from "./paths.ts";
import type { Env, Sys } from "./sys.ts";

const command = {
  usage: "reset-password [--config-dir dir] [--allow-debug]",
  summary: sentenceOf("reset-password"),
  flags: [
    { name: "allow-debug", usage: "skip the process hardening that keeps the master key out of core dumps and debuggers" },
    { name: "config-dir", takes: "string", usage: "the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\\kman on Windows)" },
  ],
} as const;

// Ends every dashboard session and prints a link that sets a new password. It is for whoever has this machine: it needs
// the master key. A kman that runs on the install sees both, because it reads sessions and links from the database.
export async function resetPassword(args: string[], sys: Sys): Promise<number> {
  const parsed = parseCommand(command, args, sys.stderr);
  if (!parsed.ok) return parsed.code;
  try {
    const link = await resetLink(parsed.flags["config-dir"], parsed.flags["allow-debug"], sys);
    sys.stdout.write(`Open this one-time password reset link in your browser (valid for 1 hour):\n\n  ${link}\n`);
    return 0;
  } catch (err) {
    sys.stderr.write(`kman reset-password: ${errorText(err)}\n`);
    return 1;
  }
}

async function resetLink(asked: string, allowDebug: boolean, { env, stderr, now }: Sys): Promise<string> {
  const config = loadConfig(path.join(resolveConfigDir(asked, env), configFile), env);
  const origin = dashboardOrigin(config, env);
  try {
    fs.statSync(path.join(config.data_dir, databaseFile));
  } catch (err) {
    throw new Error(`${config.data_dir} holds no kman database (${errorText(err)}): there is nothing to reset`, { cause: err });
  }
  const store = Store.open(config.data_dir, now());
  try {
    if (!allowDebug) hardened();
    const vault = await Vault.unlock(keySource(config, env, stderr), store.do(currentDataKey));
    vault.close(); // it only had to open: that is the proof of being allowed to
    const admin = new Admin({
      store,
      vault,
      now,
      publish: () => Promise.resolve(), // a link is nothing the gateway has to know
      presets: [],
      settingDefaults: defaultSettings,
      normalizePolicy: () => {
        throw new Error("reset-password sets no policy");
      },
      proxyURL: () => "",
      dashboardServed: true,
    });
    const { token } = await createSetupToken(admin, { actor: "system:reset", clientIP: "" }, "reset");
    return `${originURL(origin)}/ui/setup/${token}`;
  } finally {
    store.close();
  }
}

// Where the operator's browser finds the dashboard. A port the system chose is only in $KMAN_ADMIN_URL.
function dashboardOrigin(config: Config, env: Env): Origin {
  let plan;
  try {
    plan = planDashboard(config);
  } catch (err) {
    throw new Error(`dashboard is disabled: ${errorText(err)}`, { cause: err });
  }
  if (plan.address === "") throw new Error("the dashboard is disabled in configuration");
  if (plan.origin) return plan.origin;
  let [, port] = splitHostPort(plan.address);
  const named = env["KMAN_ADMIN_URL"] ?? "";
  if (port === "0" && !named.startsWith(unixPrefix)) port = URL.parse(named)?.port || port;
  if (port === "0") throw new Error("cannot determine dashboard port when listen address uses port 0; configure a fixed port or set KMAN_ADMIN_URL");
  return parseOrigin(`http://kman.localhost:${port}`, false);
}
