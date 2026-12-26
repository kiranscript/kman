// Plain kman: opens the dashboard of the kman that runs here, or sets kman up, serves and opens that one's.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import tls from "node:tls";
import { originURL, parseOrigin, type Origin } from "../dashboard/origin.ts";
import { planDashboard } from "../run/dashboard-plan.ts";
import { errorText } from "../token/text.ts";
import { showDashboard, type Desktop } from "./browser.ts";
import { configFile, loadConfig, unixPrefix, type Config } from "./config.ts";
import { parseCommand } from "./flags.ts";
import { isLoopbackHost, joinHostPort, splitHostPort } from "./hostport.ts";
import { addressFile, resolveConfigDir } from "./paths.ts";
import { serveInstall, type ServeSys } from "./serve.ts";
import { warnOfWindowsService, type RunProgram } from "./service.ts";
import type { Env } from "./sys.ts";

const command = {
  usage: "[--no-open] [--config-dir dir] [--allow-debug]",
  summary: "Launch kman in the foreground and open the dashboard (or open it if already running).",
  flags: [
    { name: "allow-debug", usage: "skip process hardening that keeps the master key out of core dumps and debuggers" },
    { name: "config-dir", takes: "string", usage: "the config directory (default ~/.config/kman, or %APPDATA%\\kman on Windows)" },
    { name: "no-open", usage: "print the dashboard URL instead of opening a browser" },
  ],
  helpOnArguments: true,
} as const;

export async function launch(args: string[], sys: ServeSys & { desktop: Desktop; run: RunProgram }): Promise<number> {
  const parsed = parseCommand(command, args, sys.stderr);
  if (!parsed.ok) return parsed.code;
  const { "no-open": noOpen, "allow-debug": allowDebug } = parsed.flags;
  const fail = (why: string) => {
    sys.stderr.write(`kman: ${why}\n`);
    return 1;
  };
  try {
    const configDir = resolveConfigDir(parsed.flags["config-dir"], sys.env);
    const show = (url: string, port: string) => showDashboard({ url, port, configDir }, noOpen, sys);
    const there = whereToLook(path.join(configDir, configFile), sys.env);
    if (there && !there.origin && (await servesAdmin(there.address))) return fail("server is already running with the dashboard disabled");
    if (there?.origin && (await servesDashboard(there.address, there.origin))) {
      await show(`${originURL(there.origin)}/ui/`, splitHostPort(there.address)[1]);
      return 0;
    }
    if (process.platform === "win32") await warnOfWindowsService("kman", sys);
    return await serveInstall(sys, {
      configDir,
      allowDebug,
      makesKey: true,
      ready: async ({ dashboard }) => {
        if (dashboard) await show(dashboard.setupURL || `${dashboard.url}/ui/`, new URL(dashboard.url).port);
      },
    });
  } catch (err) {
    return fail(errorText(err));
  }
}

// Where a kman that runs here would answer. Without an origin its dashboard is off, and only the admin API is there.
type Place = { address: string; origin?: Origin };

// The place that the environment, kman.yaml or, for a port the system chose, the running kman itself names.
export function whereToLook(file: string, env: Env): Place | undefined {
  const config = readConfig(file, env);
  const plan = config && planned(config);
  const named = namedAdmin(env);
  if (named) {
    if (config && !plan) return { address: named.address };
    return { address: named.address, origin: plan?.origin ?? parseOrigin(`${named.scheme}://kman.localhost:${splitHostPort(named.address)[1]}`, false) };
  }
  if (!config) return local(env["KMAN_ADMIN_LISTEN"] || "127.0.0.1:8081");
  if (plan) return local(plan.address, plan.origin) ?? leftAddress(config.data_dir, true);
  const admin = local(config.admin_listen);
  return admin ? { address: admin.address } : leftAddress(config.data_dir, false);
}

function readConfig(file: string, env: Env) {
  try {
    return fs.existsSync(file) ? loadConfig(file, env) : undefined;
  } catch {
    return undefined; // serving says what is wrong with it
  }
}

// The dashboard's plan, if there is one to serve.
function planned(config: Config) {
  try {
    const plan = planDashboard(config);
    return plan.address === "" ? undefined : plan;
  } catch {
    return undefined;
  }
}

// $KMAN_ADMIN_URL, when it is a URL.
function namedAdmin(env: Env): { scheme: string; address: string } | undefined {
  const url = URL.parse(env["KMAN_ADMIN_URL"]?.trim() ?? "");
  if (!url || !["http:", "https:"].includes(url.protocol)) return undefined;
  const scheme = url.protocol.slice(0, -1);
  return { scheme, address: joinHostPort(dialled(url.hostname.replace(/^\[(.*)\]$/, "$1")), url.port || (scheme === "https" ? "443" : "80")) };
}

// The place of a listen address with a port of its own.
function local(listen: string, origin?: Origin): Place | undefined {
  if (listen.startsWith(unixPrefix)) return undefined;
  try {
    const [host, port] = splitHostPort(listen);
    if (port === "" || port === "0") return undefined;
    return { address: joinHostPort(dialled(host), port), origin: origin ?? parseOrigin(`http://kman.localhost:${port}`, false) };
  } catch {
    return undefined;
  }
}

const dialled = (host: string) => (["", "0.0.0.0", "::"].includes(host) || host.toLowerCase() === "localhost" ? "127.0.0.1" : host);

// What a running kman wrote about itself.
function leftAddress(dataDir: string, dashboard: boolean): Place | undefined {
  try {
    const parts = fs.readFileSync(path.join(dataDir, addressFile), "utf8").trimEnd().split("\t");
    const [disabled, address, url = ""] = parts;
    if (parts.length > 3 || !address || (disabled === "true") === dashboard) return undefined;
    splitHostPort(address);
    return dashboard ? { address, origin: parseOrigin(url, false) } : { address };
  } catch {
    return undefined;
  }
}

const dashboardMs = 750;
const adminMs = 500;
const maxStatus = 4096;

// Whether kman's dashboard answers at address, and not some other server.
async function servesDashboard(address: string, origin: Origin): Promise<boolean> {
  const answer = await ask(address, origin, "/ui/api/auth/status", dashboardMs);
  if (answer?.status !== 200 || answer.headers["x-frame-options"] !== "DENY") return false;
  try {
    return typeof (JSON.parse(answer.body) as { needs_setup?: unknown } | null)?.needs_setup === "boolean";
  } catch {
    return false;
  }
}

const servesAdmin = async (address: string) => (await ask(address, { scheme: "http", host: address, port: "" }, "/admin/v1/openapi.json", adminMs))?.status === 200;

type Answer = { status: number; headers: http.IncomingHttpHeaders; body: string };

// Asks for origin's path at address, whatever the origin's name leads to. Undefined when nothing answers in time.
function ask(address: string, origin: Origin, target: string, timeoutMs: number): Promise<Answer | undefined> {
  const [host, port] = splitHostPort(address);
  const { hostname } = new URL(originURL(origin));
  const options = { host, port, path: target, agent: false, headers: { Host: origin.host }, signal: AbortSignal.timeout(timeoutMs) };
  // No other user can listen there without the operator's doing, and a certificate for this machine is often its own.
  const trust = isLoopbackHost(host) ? { rejectUnauthorized: false } : { ca: tls.getCACertificates("system") };
  return new Promise((resolve) => {
    const none = () => resolve(undefined);
    const answered = (res: http.IncomingMessage) => {
      let body = "";
      const done = () => {
        resolve({ status: res.statusCode!, headers: res.headers, body });
        res.destroy();
      };
      res.setEncoding("utf8").on("data", (chunk: string) => (body += chunk).length >= maxStatus && done());
      res.on("end", done).on("error", none);
    };
    const req = origin.scheme === "https" ? https.get({ ...options, ...trust, servername: hostname.startsWith("[") ? "" : hostname }, answered) : http.get(options, answered);
    req.on("error", none);
  });
}
