// The packaged systemd unit of the Node build, installed as the packages will install it and set up as the operator guide
// says, in safe mode and in fast mode. It installs a system service, so it runs only as root on a machine made for it, as
// CI's systemd-unit job runs it: KMAN_THROWAWAY_MACHINE=yes node --test testing/unit/unit.check.ts
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const repo = path.join(import.meta.dirname, "..", "..", "..");
const lib = "/usr/lib/kman";
const results = "/run/kman-check";
const dropIn = "fast-mode.conf";

const sh = (file: string, ...args: string[]) => execFileSync(file, args, { encoding: "utf8", cwd: repo });
const show = (unit: string, property: string) => sh("systemctl", "show", "--property", property, "--value", unit).trim();
// Runs the commands the operator guide gives in a block.
const documented = (block: string) => sh("sh", "-euc", sh("sh", "scripts/doc-steps.sh", "docs/operator-guide/systemd.md", block));

function log(unit: string): string {
  sh("journalctl", "--sync");
  return sh("journalctl", "--unit", unit, "--output", "cat", "--no-pager");
}

function install(from: string, to: string, mode: number): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, fs.readFileSync(from));
  fs.chmodSync(to, mode);
}

before(() => {
  assert.ok(process.env["KMAN_THROWAWAY_MACHINE"] === "yes" && process.getuid!() === 0, "this installs a system service: run it as root on a throwaway machine, with KMAN_THROWAWAY_MACHINE=yes");
  for (const there of ["/usr/bin/kman", "/etc/kman", "/var/lib/kman", "/var/lib/private/kman"]) assert.ok(!fs.existsSync(there), `${there} is there already: this machine has a kman`);
  install(path.join(repo, "server/build/kman-launcher"), "/usr/bin/kman", 0o755);
  install(path.join(repo, "server/build/kman"), `${lib}/kman`, 0o755);
  install(path.join(repo, "server/build/kman-harden.node"), `${lib}/kman-harden.node`, 0o644);
  install(path.join(repo, "packaging/node/kman.service"), "/usr/lib/systemd/system/kman.service", 0o644);
  install(path.join(repo, "packaging/node", dropIn), path.join(lib, dropIn), 0o644);
  install(path.join(import.meta.dirname, "probe.cjs"), `${lib}/probe.cjs`, 0o644);
  const include = path.join(path.dirname(process.execPath), "..", "include", "node");
  sh("cc", "-shared", "-fPIC", "-O2", "-Wall", "-Wextra", "-Werror", "-I", include, "-o", `${lib}/probe.node`, path.join(import.meta.dirname, "probe.c"));
  fs.mkdirSync(results, { recursive: true });
  sh("systemctl", "daemon-reload");
});
after(() => {
  if (process.env["KMAN_THROWAWAY_MACHINE"] === "yes") spawnSync("systemctl", ["stop", "kman"]);
});

test("fast mode changes the command and the memory restriction, and nothing else", () => {
  // systemd prints a list in any order, a new one each time.
  const inOrder = (value: string) => value.split(" ").sort().join(" ");
  const properties = () => new Map(sh("systemctl", "show", "--all", "kman").trimEnd().split("\n").map((line) => [line.slice(0, line.indexOf("=")), inOrder(line.slice(line.indexOf("=") + 1))]));
  const safe = properties();
  const folder = "/run/systemd/system/kman.service.d";
  fs.mkdirSync(folder, { recursive: true });
  fs.symlinkSync(path.join(lib, dropIn), path.join(folder, dropIn));
  sh("systemctl", "daemon-reload");
  const fast = properties();
  fs.rmSync(folder, { recursive: true });
  sh("systemctl", "daemon-reload");
  // MemoryAvailable is what the machine has free at that moment.
  const changed = [...new Set([...safe.keys(), ...fast.keys()])].filter((key) => key !== "MemoryAvailable" && safe.get(key) !== fast.get(key)).sort();
  assert.deepEqual(changed, ["DropInPaths", "ExecStart", "ExecStartEx", "MemoryDenyWriteExecute"]);
  assert.deepEqual([safe.get("MemoryDenyWriteExecute"), fast.get("MemoryDenyWriteExecute")], ["yes", "no"]);
});

// What a process of the service's own user can see of it.
function peek(pid: string): boolean {
  const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
  const [user, group] = [/^Uid:\s+(\d+)/m, /^Gid:\s+(\d+)/m].map((line) => line.exec(status)![1]);
  return spawnSync("setpriv", ["--reuid", user, "--regid", group, "--clear-groups", "cat", `/proc/${pid}/maps`], { stdio: "ignore" }).status === 0;
}

async function ready(): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const answer = await fetch("http://127.0.0.1:8080/kman/readyz", { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    if (answer?.status === 200) return show("kman", "MainPID");
    await sleep(100);
  }
  throw new Error(`the service is not ready:\n${log("kman")}`);
}

const safeCommand = "/usr/bin/kman --node-options=--jitless serve --config-dir /var/lib/kman";
for (const [mode, steps, command] of [
  ["safe", "systemd", safeCommand],
  ["fast", "fast-mode", "/usr/bin/kman serve --config-dir /var/lib/kman"],
] as const) {
  test(`the service set up as documented serves in ${mode} mode, confined and hardened`, async () => {
    documented(steps);
    const pid = await ready();
    assert.equal(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim(), command);
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const user = Number(/^Uid:\s+(\d+)/m.exec(status)![1]);
    assert.ok(user >= 61184 && user <= 65519, `user ${user} is not a dynamic one`);
    for (const line of [/^CapEff:\s+0+$/m, /^NoNewPrivs:\s+1$/m, /^Seccomp:\s+2$/m]) assert.match(status, line);
    assert.match(fs.readFileSync(`/proc/${pid}/limits`, "utf8"), /^Max core file size +0 +0 /m);
    assert.equal(peek(pid), false, "a process of the same user can look into it");
    assert.equal(sh("/usr/bin/kman", "healthcheck", "--url", "http://127.0.0.1:8080/kman/readyz"), "ready\n");
    // A system call the filter refuses would have killed it, and systemd would have started it again.
    sh("systemctl", "stop", "kman");
    assert.deepEqual([show("kman", "Result"), show("kman", "NRestarts")], ["success", "0"], log("kman"));
  });
}

type Dropped = { noexec: boolean; write?: string; program?: string; throughLoader?: string; script?: string; library?: string };
type Found = { dropped: Record<string, Dropped>; inMemory: { errno?: number; program?: string; library?: string }; outside: Record<string, string>; writableCode: number };

// Runs the probe in the packaged unit, with the fast-mode drop-in or with lines taken out.
function probe(name: string, { fast = false, without = /^$/, copy = false } = {}): { found?: Found; result: string; log: string } {
  const unit = `kman-probe-${name}`;
  const file = `/run/systemd/system/${unit}.service`;
  const lines = fs.readFileSync("/usr/lib/systemd/system/kman.service", "utf8").split("\n");
  fs.writeFileSync(file, lines.filter((line) => line === "" || !without.test(line)).join("\n"));
  fs.mkdirSync(`${file}.d`);
  if (fast) fs.symlinkSync(path.join(lib, dropIn), path.join(`${file}.d`, dropIn));
  const options = `${fast ? "" : "--jitless "}--require=${lib}/probe.cjs`;
  const output = path.join(results, `${name}.json`);
  const settings = ["Type=oneshot", "Restart=no", `Environment=PROBE=${copy ? "copy" : ""}`, "ExecStart=", `ExecStart=/usr/bin/kman "--node-options=${options}" serve --config-dir %S/kman`, `StandardOutput=truncate:${output}`, "StandardError=journal"];
  fs.writeFileSync(`${file}.d/zz-probe.conf`, `[Service]\n${settings.join("\n")}\n`);
  sh("systemctl", "daemon-reload");
  spawnSync("systemctl", ["start", unit]); // kman refuses to go on with --require, so this always fails
  const printed = fs.readFileSync(output, "utf8");
  return { found: printed === "" ? undefined : (JSON.parse(printed) as Found), result: `${show(unit, "Result")} ${show(unit, "ExecMainStatus")}`, log: log(unit) };
}

const state = "/var/lib/private/kman";
const ran = ({ program, throughLoader, script, library }: Dropped) => [program, throughLoader, script, library];

for (const fast of [false, true]) {
  const mode = fast ? "fast" : "safe";
  test(`in ${mode} mode, nothing written by the service can be run or loaded`, () => {
    const { found, result, log: said } = probe(mode, { fast });
    assert.ok(found, said);
    console.log(JSON.stringify(found, null, 1));
    // The probe looks for the folders itself. These it must have found.
    for (const folder of [state, "/tmp", "/var/tmp", "/dev/shm"]) assert.ok(found.dropped[folder]?.program, `${folder} was not tried`);
    for (const [folder, tried] of Object.entries(found.dropped)) {
      assert.ok(tried.noexec && !ran(tried).some((what) => what === "RAN" || what === "LOADED"), `${folder}: ${JSON.stringify(tried)}`);
      assert.ok(!folder.startsWith("/usr") && !folder.startsWith("/etc"), `the service can write to ${folder}`);
    }
    assert.deepEqual(found.inMemory, { errno: 1 }, "a file that is only in memory could be made");
    assert.deepEqual(found.outside, { "/bin/sh": "EACCES", "/usr/bin/env": "EACCES" });
    assert.equal(found.writableCode === 0, fast, `memory to write and run: ${found.writableCode}`);
    // The script ran, and kman still went no further: it never got as far as its key.
    assert.equal(result, "exit-code 1");
    assert.match(said, /^kman: refusing to run with the Node option --require=/m);
    assert.doesNotMatch(said, /kman is running/);
  });
}

test("without the rule, what the service writes does run, so the probe can fail", () => {
  const { found, log: said } = probe("none", { without: /^(NoExecPaths=|ExecPaths=|SystemCallFilter=~memfd_create)/ });
  assert.ok(found, said);
  for (const folder of [state, "/tmp", "/var/tmp", "/dev/shm"]) assert.deepEqual([folder, ...ran(found.dropped[folder])], [folder, "RAN", "RAN", "RAN", "LOADED"]);
  assert.deepEqual(found.inMemory, { program: "RAN", library: "LOADED" });
  assert.deepEqual(found.outside, { "/bin/sh": "RAN", "/usr/bin/env": "RAN" });
});

test("the system-call filter kills a kman that copies a file, so a kept service shows that none did", () => {
  const { found, result } = probe("copy", { copy: true });
  assert.deepEqual([found, result], [undefined, "core-dump 31"]);
});

test("a kman that is not hardened can be looked into, so the check can fail", async () => {
  const folder = "/run/systemd/system/kman.service.d";
  fs.mkdirSync(folder, { recursive: true });
  try {
    fs.writeFileSync(`${folder}/zz-debug.conf`, "[Service]\nExecStart=\nExecStart=/usr/bin/kman serve --config-dir %S/kman --allow-debug\n");
    sh("systemctl", "daemon-reload");
    sh("systemctl", "reset-failed", "kman");
    sh("systemctl", "start", "kman");
    assert.equal(peek(await ready()), true);
  } finally {
    spawnSync("systemctl", ["stop", "kman"]);
    fs.rmSync(folder, { recursive: true, force: true });
    sh("systemctl", "daemon-reload");
  }
});

// The unit of the Go packages has the memory restriction and does not ask for safe mode. An operator may have a copy of it
// in /etc, which wins over the package's, and systemd holds on to it after an upgrade until a daemon-reload.
const goUnit = fs.readFileSync(path.join(repo, "packaging/kman.service"), "utf8");
const inCharge = "/etc/systemd/system/kman.service";

test("an operator's copy of the Go kman's unit starts kman, in safe mode", async () => {
  assert.match(goUnit, /^MemoryDenyWriteExecute=yes$/m);
  assert.doesNotMatch(goUnit, /jitless/);
  fs.rmSync("/etc/systemd/system/kman.service.d", { recursive: true, force: true });
  fs.writeFileSync(inCharge, goUnit);
  sh("systemctl", "daemon-reload");
  sh("systemctl", "reset-failed", "kman");
  sh("systemctl", "start", "kman");
  assert.equal(show("kman", "FragmentPath"), inCharge);
  assert.equal(fs.readFileSync(`/proc/${await ready()}/cmdline`, "utf8").replaceAll("\0", " ").trim(), safeCommand);
  // The file is another one now, and systemd was not told.
  fs.writeFileSync(inCharge, goUnit.replace("[Service]", "[Service]\nEnvironment=NOT_READ_YET=1"));
  sh("systemctl", "restart", "kman");
  const pid = await ready();
  assert.equal(show("kman", "NeedDaemonReload"), "yes");
  assert.doesNotMatch(fs.readFileSync(`/proc/${pid}/environ`, "utf8"), /NOT_READ_YET/);
  sh("systemctl", "stop", "kman");
  assert.deepEqual([show("kman", "Result"), show("kman", "NRestarts")], ["success", "0"], log("kman"));
});

test("the same copy can't start Node without the launcher, so the check can fail", async () => {
  fs.writeFileSync(inCharge, goUnit.replace("ExecStart=/usr/bin/kman", `ExecStart=${lib}/kman`).replace(/^Restart=.*$/m, "Restart=no"));
  sh("systemctl", "daemon-reload");
  sh("systemctl", "reset-failed", "kman");
  spawnSync("systemctl", ["start", "kman"]);
  for (let i = 0; i < 100 && show("kman", "ActiveState") !== "failed"; i++) await sleep(100);
  const result = show("kman", "Result");
  fs.rmSync(inCharge);
  sh("systemctl", "daemon-reload");
  sh("systemctl", "reset-failed", "kman");
  assert.ok(["signal", "core-dump"].includes(result), result);
});
