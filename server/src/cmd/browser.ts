// Opening the dashboard in the operator's browser, or saying where it is when there is none to open.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Env, Output } from "./sys.ts";
import { writePrivate } from "./windows.ts";

export type Desktop = {
  platform: string;
  env: Env;
  interactive: boolean; // a person reads kman's output on a terminal
  wsl: boolean;
  open: (file: string) => Promise<void>; // shows a page of this machine's, or throws
  oldMacOS: () => boolean; // whose Safari can't open the dashboard's host name
};

export type Target = {
  url: string;
  port: string; // of the listener, which a proxy in front of it may hide
  configDir: string;
};

type Sys = { stdout: Output; stderr: Output; now: () => number; desktop: Desktop };

// Opens the dashboard, or prints its address where there is nobody to see it or no way to open it.
export async function showDashboard({ url, port, configDir }: Target, noOpen: boolean, { stdout, stderr, now, desktop }: Sys): Promise<void> {
  const { env, wsl } = desktop;
  const ssh = Boolean(env["SSH_CONNECTION"] || env["SSH_TTY"]);
  if (!noOpen && !wsl && !ssh && desktop.interactive && hasScreen(desktop)) {
    let page: string | undefined;
    try {
      page = forwardingPage(configDir, url, now(), desktop.platform);
      await desktop.open(page);
      stdout.write(`Opened dashboard: ${url}\n`);
      if (desktop.oldMacOS()) stderr.write(safariNote(browserPort(url)));
      return;
    } catch {
      if (page !== undefined) fs.rmSync(page, { force: true });
    }
  }
  if (ssh) return stdout.write(tunnel(url, port));
  stdout.write(`${url}\n`);
  if (wsl) stderr.write("Under WSL, kman cannot check the browser's loopback addresses on Windows. Check that both are forwarded to WSL.\n");
}

const hasScreen = ({ platform, env }: Desktop) => ["darwin", "win32"].includes(platform) || Boolean(env["DISPLAY"] || env["WAYLAND_DISPLAY"]);

function browserPort(url: string): string {
  const { port, protocol } = new URL(url);
  return port || (protocol === "https:" ? "443" : "80");
}

const safariNote = (port: string) => `Safari before macOS 26 cannot open kman.localhost. Use another browser or set dashboard.url to a localhost origin, such as http://localhost:${port}.\n`;

function tunnel(url: string, listenPort: string): string {
  const port = browserPort(url);
  const to = `127.0.0.1:${listenPort || port}`;
  return `${url}

If kman runs on another machine and the dashboard uses a loopback origin, open this SSH tunnel there first.
  ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:${port}:${to} -L "[::1]:${port}:${to}" user@host
Use this command only if your machine has no IPv6 loopback.
  ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:${port}:${to} user@host
${safariNote(port)}`;
}

const pageName = /^dashboard-login-.*\.html$/;
const pageLifeMs = 60_000;

// Writes a page that only this user can read and that leads to url, which may hold a one-time token: a program's
// arguments, which is how a browser is told what to open, can be read by everybody. Returns its path.
export function forwardingPage(configDir: string, url: string, now: number, platform: string): string {
  const dir = path.resolve(configDir, "dashboard-login");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const old = path.join(dir, entry.name);
    if (entry.isFile() && pageName.test(entry.name) && now - fs.statSync(old).mtimeMs >= pageLifeMs) fs.rmSync(old, { force: true });
  }
  const to = url.replace(/[&<>"'+]/g, (c) => `&#${c.charCodeAt(0)};`);
  const page = `<!doctype html>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0; url=${to}">
<title>Open kman dashboard</title>
<a href="${to}">Open kman dashboard</a>
`;
  const file = path.join(dir, `dashboard-login-${randomBytes(16).toString("hex")}.html`);
  if (platform === "win32") writePrivate(file, page);
  else fs.writeFileSync(file, page, { flag: "wx", mode: 0o600 });
  return file;
}

const startMs = 300; // a program that could not show the page has ended by then

// The desktop that kman runs on.
export function desktop(env: Env, interactive: boolean): Desktop {
  const { platform } = process;
  const release = () => (platform === "linux" ? fs.readFileSync("/proc/sys/kernel/osrelease", "utf8").toLowerCase() : "");
  return {
    platform,
    env,
    interactive,
    wsl: Boolean(env["WSL_DISTRO_NAME"] || env["WSL_INTEROP"]) || release().includes("microsoft"),
    open: (file) => openPage(platform, file),
    oldMacOS: () => platform === "darwin" && macOSVersion() < 26,
  };
}

function openPage(platform: string, file: string): Promise<void> {
  const [program, ...args] = platform === "darwin" ? ["open", file] : platform === "win32" ? ["rundll32.exe", "url.dll,FileProtocolHandler", file] : ["xdg-open", file];
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: "ignore" });
    const started = setTimeout(resolve, startMs);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(started);
      if (code === 0) resolve();
      else reject(new Error(`${program} failed`));
    });
  });
}

function macOSVersion(): number {
  try {
    return Number.parseInt(execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" })) || Infinity;
  } catch {
    return Infinity;
  }
}
