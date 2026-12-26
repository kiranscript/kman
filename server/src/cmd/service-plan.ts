// What each kman service command writes and runs, on each system. It is what the Go build writes and runs, to the byte, so
// that either build can start, stop and remove a service that the other installed.
import path from "node:path";
import { quote } from "../token/text.ts";

export const serviceActions = ["install", "uninstall", "start", "stop", "status"] as const;
export type ServiceAction = (typeof serviceActions)[number];

export type ServiceOptions = {
  action: ServiceAction;
  configDir: string;
  name: string;
  system: boolean; // for the whole machine, not only for this user
  allowDebug: boolean;
  exe: string;
  home: string;
  xdgConfig: string;
  uid: string; // on macOS
};

export type ServiceCommand = { name: string; args: string[]; ignoreError: boolean };

export type ServicePlan = {
  manager: "systemd" | "launchd" | "schtasks" | "sc";
  id: string; // what the manager knows it by
  file: string; // of the unit or the plist; empty on Windows, which keeps its own
  content: string; // of that file, or of the task's definition
  commands: ServiceCommand[];
};

export const taskFile = "{{XML}}"; // stands in a command for the file that holds the task's definition

export function checkServiceName(name: string): void {
  if (name === "" || Buffer.byteLength(name) > 64) throw new Error("service --name must be 1..64 characters");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error(`service --name ${quote(name)} may contain only letters, digits, '-', '_', and '.'`);
  if (name.includes("..")) throw new Error(`service --name ${quote(name)} may not contain '..'`);
}

export function planService(platform: string, options: ServiceOptions): ServicePlan {
  checkServiceName(options.name);
  if (platform === "linux") return systemd(options);
  if (platform === "darwin") return launchd(options);
  if (platform === "win32") return options.system ? serviceManager(options) : taskScheduler(options);
  throw new Error(`kman service is not supported on ${platform}`);
}

const run = (name: string, args: string[], ignoreError = false): ServiceCommand => ({ name, args, ignoreError });

function systemd({ action, configDir, name, system, allowDebug, exe, home, xdgConfig }: ServiceOptions): ServicePlan {
  const unit = `${name}.service`;
  let folder = "/etc/systemd/system";
  if (!system) {
    if (!xdgConfig.startsWith("/") && home === "") throw new Error("$HOME or $XDG_CONFIG_HOME is required for user systemd services");
    folder = path.posix.join(xdgConfig.startsWith("/") ? xdgConfig : path.posix.join(home, ".config"), "systemd/user");
  }
  const quoted = (arg: string) => `"${arg.replace(/[\\"]/g, "\\$&")}"`;
  const ctl = (args: string[], ignoreError = false) => run("systemctl", [...(system ? [] : ["--user"]), ...args], ignoreError);
  const commands = {
    install: [ctl(["daemon-reload"]), ctl(["enable", unit])],
    uninstall: [ctl(["disable", "--now", unit], true), ctl(["daemon-reload"])],
    start: [ctl(["start", unit])],
    stop: [ctl(["stop", unit])],
    status: [ctl(["status", "--no-pager", unit])],
  };
  const content = `[Unit]
Description=kman key manager and LLM proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${quoted(exe)} serve --config-dir ${quoted(configDir)}${allowDebug ? " --allow-debug" : ""}
Restart=on-failure
RestartSec=5s
UMask=0077
LimitCORE=0

[Install]
WantedBy=${system ? "multi-user.target" : "default.target"}
`;
  return { manager: "systemd", id: unit, file: path.posix.join(folder, unit), content, commands: commands[action] };
}

function launchd({ action, configDir, name, system, allowDebug, exe, home, uid }: ServiceOptions): ServicePlan {
  const label = `dev.kman.${name}`;
  if (!system && home === "") throw new Error("$HOME is required for macOS LaunchAgents");
  if (!system && uid === "") throw new Error("current UID is required for launchd user domain");
  const [folder, logs, domain] = system
    ? ["/Library/LaunchDaemons", "/var/log", "system"]
    : [path.posix.join(home, "Library/LaunchAgents"), path.posix.join(home, "Library/Logs"), `gui/${uid}`];
  const file = path.posix.join(folder, `${label}.plist`);
  const target = `${domain}/${label}`;
  const args = [exe, "serve", "--config-dir", configDir, ...(allowDebug ? ["--allow-debug"] : [])];
  const bootout = (ignoreError: boolean) => run("launchctl", ["bootout", target], ignoreError);
  const bootstrap = (ignoreError: boolean) => run("launchctl", ["bootstrap", domain, file], ignoreError);
  const commands = {
    install: [bootout(true), bootstrap(false)],
    uninstall: [bootout(true)],
    start: [bootstrap(true), run("launchctl", ["kickstart", "-k", target])],
    stop: [bootout(false)],
    status: [run("launchctl", ["print", target])],
  };
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${xml(label)}</string>
	<key>ProgramArguments</key>
	<array>
${args.map((arg) => `\t\t<string>${xml(arg)}</string>\n`).join("")}	</array>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>StandardOutPath</key>
	<string>${xml(path.posix.join(logs, `${name}.log`))}</string>
	<key>StandardErrorPath</key>
	<string>${xml(path.posix.join(logs, `${name}.err.log`))}</string>
</dict>
</plist>
`;
  return { manager: "launchd", id: label, file, content, commands: commands[action] };
}

function taskScheduler({ action, configDir, name, allowDebug, exe }: ServiceOptions): ServicePlan {
  const task = `\\kman\\${name}`;
  const schtasks = (args: string[], ignoreError = false) => run("schtasks.exe", args, ignoreError);
  const commands = {
    install: [schtasks(["/Create", "/TN", task, "/XML", taskFile, "/F"])],
    uninstall: [schtasks(["/End", "/TN", task], true), schtasks(["/Delete", "/TN", task, "/F"])],
    start: [schtasks(["/Run", "/TN", task])],
    stop: [schtasks(["/End", "/TN", task])],
    status: [schtasks(["/Query", "/TN", task, "/V", "/FO", "LIST"])],
  };
  const content = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
    </LogonTrigger>
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(exe)}</Command>
      <Arguments>${xml(serveCommand(configDir, allowDebug))}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
  return { manager: "schtasks", id: task, file: "", content, commands: commands[action] };
}

// A service that a Go build made for the Service Control Manager, which can't run this build. All that is left to do with
// one is to look at it and to remove it.
function serviceManager({ action, name, configDir, allowDebug }: ServiceOptions): ServicePlan {
  const sc = (args: string[], ignoreError = false) => run("sc.exe", args, ignoreError);
  const plan = (...commands: ServiceCommand[]): ServicePlan => ({ manager: "sc", id: name, file: "", content: "", commands });
  switch (action) {
    case "uninstall":
      return plan(sc(["stop", name], true), sc(["delete", name]));
    case "stop":
      return plan(sc(["stop", name]));
    case "status":
      return plan(sc(["query", name]));
    default:
      throw new Error(movingSteps({ name, configDir, allowDebug }).trimEnd());
  }
}

// What an operator does to have Task Scheduler run a kman that the Service Control Manager ran.
export function movingSteps({ name, configDir, allowDebug }: { name?: string; configDir: string; allowDebug: boolean }): string {
  const named = name === undefined || name === "kman" ? "" : ` --name ${name}`;
  return `this kman does not run as a Windows service. Task Scheduler runs it in the background instead, from when you log on. To move to it:

  1. In a terminal opened with "Run as administrator", remove the Windows service, if there is one:
       kman service uninstall --system${named}
  2. In your own terminal, install and start the task, with the same configuration:
       kman service install --config-dir "${configDir}"${named}${allowDebug ? " --allow-debug" : ""}
       kman service start${named}
`;
}

const serveCommand = (configDir: string, allowDebug: boolean) => `serve --config-dir "${configDir}"${allowDebug ? " --allow-debug" : ""}`;

const entities: Record<string, string> = { '"': "&#34;", "'": "&#39;", "&": "&amp;", "<": "&lt;", ">": "&gt;", "\t": "&#x9;", "\n": "&#xA;", "\r": "&#xD;" };

const xml = (text: string) => text.replace(/["'&<>\t\n\r]/g, (c) => entities[c]).replace(/[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "\ufffd");
