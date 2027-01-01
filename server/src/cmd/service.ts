// kman service: kman in the background, run by the system's own service manager.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { errorCode, errorText } from "../token/text.ts";
import { configFile } from "./config.ts";
import { parseCommand } from "./flags.ts";
import { hardened } from "./harden.ts";
import { initialize } from "./init.ts";
import { defaultDirs } from "./paths.ts";
import { checkServiceName, movingSteps, planService, serviceActions, taskFile, type ServiceAction, type ServiceCommand, type ServicePlan } from "./service-plan.ts";
import type { Env, Output, Sys } from "./sys.ts";

// Runs a program to its end. error says how it failed, in Go's words.
export type RunProgram = (name: string, args: string[]) => Promise<{ output: Buffer; error?: string }>;

const usage = "usage: kman service <install|uninstall|start|stop|status>";

const flags = [
  { name: "config-dir", takes: "string", usage: "the config directory holding kman.yaml (default ~/.config/kman, or %APPDATA%\\kman on Windows)" },
  { name: "name", takes: "string", otherwise: "kman", usage: "service or task name" },
  { name: "system", usage: "manage a system-wide service (systemd system unit, LaunchDaemon, or Windows Service) instead of a user service" },
] as const;

const command = (action: ServiceAction) => ({
  usage: `service ${action} [--config-dir dir] [--name kman] [--system]${action === "install" ? " [--allow-debug]" : ""}`,
  summary: "",
  flags: action === "install" ? ([{ name: "allow-debug", usage: "pass --allow-debug to kman serve" }, ...flags] as const) : flags,
  helpOnArguments: true,
});

export async function service([asked = "", ...args]: string[], sys: Sys & { run: RunProgram }): Promise<number> {
  const { stderr, env } = sys;
  const action = serviceActions.find((name) => name === asked);
  if (!action) {
    stderr.write(`${usage}\n`);
    return ["-h", "-help", "--help"].includes(asked) ? 0 : 1;
  }
  const parsed = parseCommand(command(action), args, stderr);
  if (!parsed.ok) return parsed.code;
  const { name, system } = parsed.flags;
  const allowDebug = "allow-debug" in parsed.flags && parsed.flags["allow-debug"] === true;
  try {
    const systemd = system && process.platform === "linux";
    const configDir = path.resolve(parsed.flags["config-dir"] || (systemd ? "/etc/kman" : defaultDirs(env).config));
    checkServiceName(name);
    const { HOME: home = "", XDG_CONFIG_HOME: xdgConfig = "" } = env;
    const exe = executable(env);
    const uid = process.platform === "darwin" ? String(process.getuid!()) : "";
    // The way from a Windows service to a task keeps what the service has.
    const kept = { name, configDir, allowDebug, ...(process.platform === "win32" && system && (await windowsService(name, sys.run))) };
    const plan = planService(process.platform, { action, system, exe, home, xdgConfig, uid, ...kept });
    if (action === "install" && !fs.existsSync(path.join(configDir, configFile))) {
      if (!allowDebug) hardened();
      await initialize(configDir, sys);
    }
    await carryOut(action, plan, sys);
    if (plan.manager === "schtasks") await warnOfWindowsService(name, sys);
    if (plan.manager === "sc" && action === "status") stderr.write(`kman: ${movingSteps(kept)}`);
    return 0;
  } catch (err) {
    stderr.write(`kman service ${action}: ${errorText(err)}\n`);
    return 1;
  }
}

async function carryOut(action: ServiceAction, { manager, id, file, content, commands }: ServicePlan, { stdout, run }: { stdout: Output; run: RunProgram }): Promise<void> {
  const perform = async (steps: ServiceCommand[], print = false) => {
    for (const { name, args, ignoreError } of steps) {
      const { output, error } = await run(name, args);
      if (print) stdout.write(output);
      if (error === undefined || ignoreError) continue;
      const said = output.toString().replace(/[\n\r ]+$/, "");
      throw new Error(`${name} [${args.join(" ")}]: ${error}${said && `\n${said}`}`);
    }
  };
  if (manager === "schtasks" || manager === "sc") {
    if (action === "install") await withTaskFile(content, (task) => perform(commands.map((c) => ({ ...c, args: c.args.map((arg) => (arg === taskFile ? task : arg)) }))));
    else await perform(commands, action === "status");
    if (action !== "status") stdout.write(`Windows ${manager} ${id}: ${action} completed.\n`);
    return;
  }
  switch (action) {
    case "install":
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
      fs.writeFileSync(file, content, { mode: 0o644 });
      await perform(commands);
      return stdout.write(`Installed ${manager} ${manager === "systemd" ? "unit" : "plist"} ${file} (${id}).\n`);
    case "uninstall":
      await perform(commands.slice(0, 1));
      fs.rmSync(file, { force: true });
      await perform(commands.slice(1)); // systemd is told that the file is gone
      return stdout.write(`Uninstalled ${manager} ${manager === "systemd" ? "unit" : "service"} ${id}.\n`);
    case "status": {
      const [{ name, args }] = commands;
      const { output, error } = await run(name, args);
      stdout.write(output);
      if (error === undefined) return;
      if (!fs.existsSync(file)) throw new Error(`service ${id} is not installed`);
      if (manager === "launchd") stdout.write(`Service ${id} is installed (${file}) and currently not loaded.\n`);
      return;
    }
    default:
      await perform(commands, true);
      stdout.write(`Service ${id}: ${action} completed.\n`);
  }
}

// Task Scheduler reads a task's definition from a file, in UTF-16 with a byte order mark.
async function withTaskFile(content: string, use: (file: string) => Promise<void>): Promise<void> {
  const file = path.join(os.tmpdir(), `kman-task-${randomBytes(8).toString("hex")}.xml`);
  fs.writeFileSync(file, Buffer.from(`\ufeff${content}`, "utf16le"), { flag: "wx" });
  try {
    await use(file);
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// The Windows service of this name that a Go build installed, if there is one: how it runs kman.
async function windowsService(name: string, run: RunProgram): Promise<{ configDir: string; allowDebug: boolean } | undefined> {
  const { output, error } = await run("sc.exe", ["qc", name, "8192"]); // the most it prints
  const found = error === undefined && / serve --config-dir "([^"]*)"( --allow-debug)?/.exec(output.toString());
  if (!found) return undefined;
  // sc.exe writes in the console's code page. What is not UTF-8 there can't be shown as it is.
  return { configDir: found[1].includes("\ufffd") ? `<the one that sc.exe qc ${name} shows>` : found[1], allowDebug: found[2] !== undefined };
}

// Tells the operator when the Windows service of this name can no longer run, with what to do.
export async function warnOfWindowsService(name: string, { run, stderr }: { run: RunProgram; stderr: Output }): Promise<void> {
  const there = await windowsService(name, run);
  if (there) stderr.write(`kman: the Windows service ${name} can't start kman any more: ${movingSteps({ name, ...there })}`);
}

export const runProgram: RunProgram = (name, args) =>
  new Promise((resolve) => {
    const child = spawn(name, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const output: Buffer[] = [];
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => output.push(chunk));
    child.on("error", (err) => {
      const where = process.platform === "win32" ? "%PATH%" : "$PATH";
      resolve({ output: Buffer.alloc(0), error: errorCode(err) === "ENOENT" ? `exec: "${name}": executable file not found in ${where}` : errorText(err) });
    });
    child.on("close", (code, signal) => resolve({ output: Buffer.concat(output), ...(code !== 0 && { error: code === null ? `signal: ${signal}` : `exit status ${code}` }) }));
  });

// The .deb and the .rpm put a launcher where the Go kman was, and the executable it starts here (packaging/node).
const packaged = { execPath: "/usr/lib/kman/kman", launcher: "/usr/bin/kman" };

// The path kman was started by. A package's is its launcher, which an earlier version has too. macOS gives it with symlinks followed, and Homebrew's link stays when an upgrade removes
// what it led to, so a service must name the link.
export function executable(env: Env, { execPath, argv0, platform }: Pick<NodeJS.Process, "execPath" | "argv0" | "platform"> = process): string {
  if (platform === "linux" && execPath === packaged.execPath) return packaged.launcher;
  if (platform !== "darwin") return execPath;
  const tried = argv0.includes("/") ? [path.resolve(argv0)] : (env["PATH"] ?? "").split(":").map((dir) => path.resolve(dir, argv0));
  const same = (file: string) => {
    try {
      return fs.realpathSync(file) === execPath;
    } catch {
      return false;
    }
  };
  return tried.find(same) ?? execPath;
}
