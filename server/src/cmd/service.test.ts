// kman service, the built executable, with stand-ins for the programs that manage services.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { tempDir, write } from "../../testing/files.ts";
import { cleanEnv, exe, run } from "../../testing/kman.ts";
import { Managers } from "../../testing/managers.ts";
import { executable } from "./service.ts";

const windows = process.platform === "win32";
const manager = { linux: "systemctl", darwin: "launchctl", win32: "schtasks" }[process.platform as "linux"];

// A user with no kman yet, and one kman that they run.
class User {
  readonly root: string;
  readonly managers: Managers;
  readonly file: string;
  #env: Record<string, string>;

  constructor(t: TestContext, file: string) {
    this.root = fs.realpathSync(tempDir(t));
    this.managers = new Managers(t);
    this.file = path.resolve(file); // as kman names itself
    const dirs = ["HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"];
    for (const name of dirs) fs.mkdirSync(path.join(this.root, name));
    this.#env = cleanEnv({ ...Object.fromEntries(dirs.map((name) => [name, path.join(this.root, name)])), ...this.managers.env });
  }

  // Everything that an action does: what kman says, what it asks the manager, and the files there are after it.
  async service(...args: string[]): Promise<Record<string, unknown>> {
    const { code, stdout, stderr } = await run(this.file, ["service", ...args], { env: this.#env, cwd: this.root });
    const files = fs.readdirSync(this.root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const text = /\.(service|plist|yaml)$/.test(file) ? fs.readFileSync(file, "utf8") : "";
      return [path.relative(this.root, file), windows ? 0 : fs.statSync(file).mode & 0o777, text];
    });
    const all = { code, stdout, stderr, calls: this.managers.calls(), files: files.sort(([a], [b]) => (a < b ? -1 : 1)) };
    // Two users differ in their folders and in their kman, and a task's file has a name of its own each time.
    const plain = (text: string) => [this.root, this.file].reduce((s, own, i) => s.replaceAll(own, i === 0 ? "~" : "KMAN").replaceAll(JSON.stringify(own).slice(1, -1), i === 0 ? "~" : "KMAN"), text).replace(/~\\(TEMP|TMP)\\kman-task-\w+\.xml/g, "TASK");
    return JSON.parse(JSON.stringify(all), (_, value: unknown) => (typeof value === "string" ? plain(value) : value)) as Record<string, unknown>;
  }
}

test("kman service installs, starts, reports on, stops and removes a service", async (t) => {
  const user = new User(t, exe);
  user.managers.answers(manager, { linux: "status", darwin: "print", win32: "Query" }[process.platform as "linux"], "all is well\n");
  const installed = await user.service("install");
  assert.deepEqual([installed["code"], installed["stderr"]], [0, ""], JSON.stringify(installed));
  const file = { linux: "HOME/.config/systemd/user/kman.service", darwin: "HOME/Library/LaunchAgents/dev.kman.kman.plist", win32: "" }[process.platform as "linux"];
  if (file) assert.ok(fs.existsSync(path.join(user.root, file)));
  for (const action of ["start", "status", "stop", "uninstall"]) {
    const done = await user.service(action);
    assert.equal(done["code"], 0, JSON.stringify(done));
    assert.notEqual(done["calls"], "");
    if (action === "status") assert.equal(done["stdout"], "all is well\n");
  }
  if (file) assert.equal(fs.existsSync(path.join(user.root, file)), false);
});

const go = process.env["KMAN_GO_BIN"];
test("kman service says, asks and writes what the Go build does", { skip: !go && "set KMAN_GO_BIN to a kman built with go build" }, async (t) => {
  const [action, installing] = { linux: ["status", "enable"], darwin: ["print", "bootstrap"], win32: ["Query", "Create"] }[process.platform as "linux"];
  const users = [exe, go!].map((file) => new User(t, file));
  const both = async (...args: string[]) => {
    const [ours, theirs] = await Promise.all(users.map((user) => user.service(...args)));
    ours["calls"] = String(ours["calls"]).replace(/^sc qc .*\n/m, ""); // it looks for a Windows service, which the Go build has no need to
    assert.deepEqual(ours, theirs, `kman service ${args.join(" ")}`);
    return ours;
  };
  await both("status");
  const there = ["--config-dir", "a b & c"];
  await both("install", "--name", "other", "--allow-debug", ...there);
  await both("install", ...there);
  await both("install", ...there); // again, over the first
  await both("install"); // of a second install in the first one's data directory
  for (const args of [["start"], ["status"], ["stop"], ["stop", "--name", "other"]]) await both(...args);
  for (const user of users) for (const what of [action, installing, "start", "Run", "kickstart"]) user.managers.answers(manager, what, "it is\n\nbroken \n\n", true);
  for (const args of [["status"], ["status", "--name", "third"], ["start"], ["install", ...there], ["uninstall"], ["uninstall"]]) await both(...args);
  // Without a stand-in, kman finds no program at all: this is why no test can reach the real one.
  for (const { managers } of users) for (const name of ["systemctl", "launchctl", "schtasks.exe"]) fs.rmSync(path.join(managers.dir, name), { force: true });
  for (const action of ["install", "start", "uninstall"]) {
    const said = JSON.stringify(await both(action, ...there));
    const passedOver = process.platform === "darwin" && action === "uninstall"; // launchctl may fail there, as with a service that is not loaded
    if (!passedOver) assert.match(said, /executable file not found in (\$PATH|%PATH%)/);
  }
});

test("in a container, kman service installs nothing for a kman that has no key", { skip: windows && "Windows runs kman in no container" }, async (t) => {
  const user = new User(t, exe);
  const env = cleanEnv({ HOME: path.join(user.root, "HOME"), container: "podman", ...user.managers.env });
  const { code, stderr } = await run(exe, ["service", "install"], { env });
  assert.equal(code, 1);
  assert.match(stderr, /^kman: this looks like a container, and no master key was given \(key source file\)\.\n\nIn a container [\s\S]+\nkman service install: this looks like a container, and no external master key was given\n$/);
  assert.equal(user.managers.calls(), "");
});

test("a Windows service of a Go build is found, and its operator told how to move", { skip: !windows && "Windows only" }, async (t) => {
  const user = new User(t, exe);
  const moving = /this kman does not run as a Windows service\.[\s\S]+kman service uninstall --system\n[\s\S]+kman service install --config-dir "D:\\k man" --allow-debug\n\s+kman service start\n$/;
  const none = await user.service("status");
  assert.equal(none["stderr"], "");
  user.managers.answers("sc", "qc", `[SC] QueryServiceConfig SUCCESS\r\n\r\nSERVICE_NAME: kman\r\n        BINARY_PATH_NAME   : "C:\\kman.exe" serve --config-dir "D:\\k man" --allow-debug\r\n`);
  for (const args of [["status"], ["start"], ["install"], ["status", "--system"], ["install", "--system"], ["start", "--system"]]) {
    user.managers.answers("sc", "query", "STATE : 1 STOPPED\n");
    const said = await user.service(...args);
    assert.match(String(said["stderr"]), moving, args.join(" "));
    assert.equal(said["code"], args.length === 2 && args[0] !== "status" ? 1 : 0, args.join(" "));
    assert.doesNotMatch(String(said["calls"]), /^sc (create|start)/m);
  }
  user.managers.calls();
  user.managers.answers("sc", "delete", "");
  const removed = await user.service("uninstall", "--system");
  assert.deepEqual([removed["code"], removed["calls"]], [0, "sc qc kman 8192\nsc stop kman\nsc delete kman\n"], JSON.stringify(removed));
});

test("on macOS a service names the link that kman was started by, which an upgrade keeps", { skip: windows && "Windows has no such links" }, (t) => {
  const dir = fs.realpathSync(tempDir(t));
  for (const name of ["cellar", "bin", "other"]) fs.mkdirSync(path.join(dir, name));
  const execPath = write(path.join(dir, "cellar"), "kman", "");
  write(path.join(dir, "other"), "kman", "another program");
  const link = path.join(dir, "bin", "kman");
  fs.symlinkSync(execPath, link);
  const env = { PATH: `${dir}/none:${dir}/other:${dir}/bin` };
  const started = (argv0: string, platform: NodeJS.Platform = "darwin") => executable(env, { execPath, argv0, platform });
  assert.deepEqual([started("kman"), started(link), started(path.relative(process.cwd(), link))], [link, link, link]);
  assert.deepEqual([started("-kman"), started("/no/such"), started("kman", "linux")], [execPath, execPath, execPath]);
});

test("a service of the packaged kman names its launcher, which the Go package has too", () => {
  const started = (execPath: string) => executable({}, { execPath, argv0: "kman", platform: "linux" });
  assert.deepEqual([started("/usr/lib/kman/kman"), started("/opt/kman")], ["/usr/bin/kman", "/opt/kman"]);
});
