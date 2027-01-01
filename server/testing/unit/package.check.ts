// An upgrade from the .deb of the last Go release to the one of the Node build, with a real systemd. It installs a system
// service, so it runs only as root on a machine made for it, as the release's dry run does:
// KMAN_THROWAWAY_MACHINE=yes KMAN_OLD_DEB=<file> KMAN_DEB=<file> node --test testing/unit/package.check.ts
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const repo = path.join(import.meta.dirname, "..", "..", "..");
const packaged = "/usr/lib/systemd/system/kman.service";
const copied = "/etc/systemd/system/kman.service";
const safe = "/usr/bin/kman --node-options=--jitless serve --config-dir /var/lib/kman";

const sh = (file: string, ...args: string[]) => execFileSync(file, args, { encoding: "utf8", cwd: repo });
const install = (deb: string) => sh("apt-get", "install", "-y", "-q", "--allow-downgrades", path.resolve(process.env[deb]!));
const show = (property: string) => sh("systemctl", "show", "--property", property, "--value", "kman").trim();

function statusOf(options: http.RequestOptions): Promise<number | undefined> {
  return new Promise((resolve) => {
    const req = http.request({ ...options, agent: false, timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("timeout", () => {
      req.destroy();
      resolve(undefined);
    });
    req.on("error", () => resolve(undefined));
    req.end();
  });
}

// The command of the service, once it answers.
async function serving(readyz = true): Promise<string> {
  // v0.4.0 predates /kman/readyz; its admin listener serves /ui/api/auth/status without auth for the dashboard Host.
  const target: http.RequestOptions = readyz
    ? { host: "127.0.0.1", port: 8080, path: "/kman/readyz" }
    : { host: "127.0.0.1", port: 8081, path: "/ui/api/auth/status", headers: { Host: "kman.localhost:8081" } };
  for (let i = 0; i < 100; i++) {
    if ((await statusOf(target)) === 200) return fs.readFileSync(`/proc/${show("MainPID")}/cmdline`, "utf8").replaceAll("\0", " ").trim();
    await sleep(100);
  }
  throw new Error(`the service is not ready:\n${sh("journalctl", "--unit", "kman", "--no-pager", "-n", "50")}`);
}

let goUnit: string;
before(() => {
  assert.ok(process.env["KMAN_THROWAWAY_MACHINE"] === "yes" && process.getuid!() === 0, "this installs a system service: run it as root on a throwaway machine, with KMAN_THROWAWAY_MACHINE=yes");
  for (const there of ["/usr/bin/kman", "/etc/kman", "/var/lib/kman", "/var/lib/private/kman"]) assert.ok(!fs.existsSync(there), `${there} is there already: this machine has a kman`);
});
after(() => {
  if (process.env["KMAN_THROWAWAY_MACHINE"] === "yes") spawnSync("systemctl", ["stop", "kman"]);
});

test("the service of the Go package goes on in the Node build once it is upgraded and restarted", async () => {
  install("KMAN_OLD_DEB");
  goUnit = fs.readFileSync(packaged, "utf8");
  assert.doesNotMatch(goUnit, /jitless/);
  sh("sh", "-euc", sh("sh", "scripts/doc-steps.sh", "docs/operator-guide/systemd.md", "systemd"));
  assert.equal(await serving(false), "/usr/bin/kman serve --config-dir /var/lib/kman");
  install("KMAN_DEB");
  assert.match(fs.readFileSync(packaged, "utf8"), /--node-options=--jitless/);
  sh("systemd-analyze", "verify", packaged);
  sh("systemctl", "reset-failed", "kman");
  sh("systemctl", "restart", "kman");
  assert.equal(await serving(), safe);
  assert.equal(show("NRestarts"), "0");
});

test("it does so with a full copy of the Go package's unit in /etc too, and nobody edits a file", async () => {
  fs.writeFileSync(copied, goUnit);
  sh("systemctl", "daemon-reload");
  sh("systemctl", "reset-failed", "kman");
  sh("systemctl", "restart", "kman");
  assert.equal(await serving(), safe);
  assert.deepEqual([show("FragmentPath"), show("MemoryDenyWriteExecute"), show("NRestarts")], [copied, "yes", "0"]);
  fs.rmSync(copied);
});

test("the Go package goes back in the same way, after a daemon-reload", async () => {
  install("KMAN_OLD_DEB");
  sh("systemctl", "daemon-reload");
  // needrestart can restart kman during apt-get install, tripping systemd's start-limit burst counter.
  sh("systemctl", "reset-failed", "kman");
  sh("systemctl", "restart", "kman");
  assert.equal(await serving(false), "/usr/bin/kman serve --config-dir /var/lib/kman");
});
