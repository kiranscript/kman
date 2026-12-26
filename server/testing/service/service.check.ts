// kman service with the system's real service manager: a service that the Go build installed goes on with this build's
// executable in the place of Go's. It installs services, so it runs only on a machine made for it, as CI's
// service-managers job runs it: KMAN_THROWAWAY_MACHINE=yes node --test testing/service/service.check.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { exe } from "../kman.ts";

const windows = process.platform === "win32";
const go = process.env["KMAN_GO_BIN"]!;
const name = "kman-check"; // not the name a real one has

before(() => {
  assert.ok(process.env["KMAN_THROWAWAY_MACHINE"] === "yes" && process.env["CI"], "this installs services: run it on a throwaway machine, with KMAN_THROWAWAY_MACHINE=yes");
  assert.ok(go, "set KMAN_GO_BIN to a kman built with go build");
});

type Ended = { code: number | null; said: string };

function run(file: string, ...args: string[]): Ended {
  const { status, stdout, stderr, error } = spawnSync(file, args, { encoding: "utf8", timeout: 90_000 });
  if (error) throw error;
  return { code: status, said: stdout + stderr };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// An install whose service runs the executable at one path, whichever build is there.
class Installed {
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), "kman-service-"));
  readonly config = path.join(this.dir, "config & more");
  readonly file = path.join(this.dir, windows ? "kman.exe" : "kman");
  readonly #scope: "user" | "system";
  readonly #port: number;

  constructor(scope: "user" | "system", port: number) {
    this.#scope = scope;
    this.#port = port;
  }

  // Puts a build in the executable's place, as an upgrade does.
  async put(build: string): Promise<void> {
    const next = `${this.file}.next`;
    fs.writeFileSync(next, fs.readFileSync(build), { mode: 0o755 });
    for (let i = 0; ; i++) {
      try {
        return fs.renameSync(next, this.file);
      } catch (err) {
        if (!windows || i === 50) throw err; // Windows holds on to an executable until its process is quite gone
        await sleep(200);
      }
    }
  }

  service(action: string): Ended {
    const system = this.#scope === "system";
    const settings = { KMAN_DATA_DIR: path.join(this.dir, "data"), KMAN_PROXY_LISTEN: `127.0.0.1:${this.#port}`, KMAN_ADMIN_LISTEN: "127.0.0.1:0" };
    const command = [this.file, "service", action, "--config-dir", this.config, "--name", name, ...(system ? ["--system"] : [])];
    if (system && !windows) return run("sudo", "env", ...Object.entries(settings).map(([key, value]) => `${key}=${value}`), ...command);
    Object.assign(process.env, settings);
    return run(command[0], ...command.slice(1));
  }

  does(action: string): string {
    const { code, said } = this.service(action);
    assert.equal(code, 0, `kman service ${action}: ${said}`);
    return said;
  }

  // Waits until kman serves, or until nothing does.
  async serves(wanted: boolean): Promise<void> {
    for (let i = 0; i < 150; i++) {
      const answer = await fetch(`http://127.0.0.1:${this.#port}/kman/readyz`, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
      if (wanted ? answer?.status === 200 : answer === undefined) return;
      await sleep(200);
    }
    assert.fail(`kman ${wanted ? "does not serve" : "still serves"}:\n${this.service("status").said}`);
  }
}

for (const scope of windows ? (["user"] as const) : (["user", "system"] as const)) {
  test(`a ${scope} service of the Go build runs this build once it has taken the executable's place`, async () => {
    const there = new Installed(scope, await freePort());
    await there.put(go);
    there.does("install");
    there.does("start");
    await there.serves(true);
    there.does("stop");
    await there.serves(false);

    await there.put(exe);
    there.does("start");
    await there.serves(true);
    assert.ok(there.does("status").includes(name));
    there.does("stop");
    await there.serves(false);
    there.does("uninstall");
    assert.equal(there.service("status").code, 1, "it is still installed");

    // One of this build's own, removed while it runs.
    there.does("install");
    there.does("start");
    await there.serves(true);
    there.does("uninstall");
    await there.serves(false);
    assert.equal(there.service("status").code, 1, "it is still installed");
  });
}

test("a Windows service of the Go build can't start this build, and says how to move to Task Scheduler", { skip: !windows && "Windows only" }, async () => {
  const there = new Installed("system", await freePort());
  await there.put(go);
  there.does("install");
  await there.put(exe);
  assert.notEqual(run("sc.exe", "start", name).code, 0);

  const steps = ["Task Scheduler runs it in the background instead", `kman service uninstall --system`, `kman service install --config-dir`];
  const includes = (said: string, what: string) => {
    for (const step of steps) assert.ok(said.includes(step), `${what} lacks ${step}:\n${said}`);
  };
  includes(run("wevtutil.exe", "qe", "Application", "/q:*[System[Provider[@Name='kman']]]", "/f:xml").said, "the event log");
  const start = there.service("start");
  assert.equal(start.code, 1);
  includes(start.said, "kman service start --system");
  includes(there.does("status"), "kman service status --system");
  there.does("uninstall");
  assert.notEqual(run("sc.exe", "query", name).code, 0, "it is still installed");
});
