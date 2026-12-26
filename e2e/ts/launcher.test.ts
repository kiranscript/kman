// Plain kman, as an operator starts it, and the commands around it.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Schemas } from "./lib/admin.ts";
import { DashboardSession } from "./lib/dashboard.ts";
import { wantMode } from "./lib/files.ts";
import { Home, installed, notInContainer, type Server } from "./lib/kman.ts";
import { repo } from "./lib/repo.ts";
import { freePort } from "./lib/servers.ts";
import { group, windows } from "./lib/suite.ts";

/** Makes kman listen on free ports that stay the same from one run to the next. */
async function fixedPorts(home: Home): Promise<{ home: Home; admin: number }> {
  const [proxy, admin] = [await freePort(), await freePort()];
  return { home: home.with({ KMAN_PROXY_LISTEN: `127.0.0.1:${proxy}`, KMAN_ADMIN_LISTEN: `127.0.0.1:${admin}` }), admin };
}

/** The setup link in what kman printed. */
function setupLink(output: string, port: number | string = "\\d+"): string {
  const link = output.match(new RegExp(`http://kman\\.localhost:${port}/ui/setup/\\S+`))?.[0];
  assert.ok(link, `there is no setup link in:\n${output}`);
  return link;
}

/** The names of the keys, as a session that is signed in may list them. */
async function keyNames(session: DashboardSession): Promise<(string | undefined)[]> {
  const answer = await session.get("/ui/api/v1/keys");
  assert.equal(answer.status, 200, `GET /ui/api/v1/keys: ${answer.body}`);
  return (JSON.parse(answer.body) as Schemas["KeyList"]).keys.map((key) => key.name);
}

async function stopCleanly(server: Server): Promise<void> {
  await server.stop();
  if (!windows) assert.equal(await server.wait(), 0, `the exit code:\n${server.logs}`);
}

group("launcher", (test) => {
  test("plain kman sets itself up, and a second one opens the first's dashboard", async (t) => {
    notInContainer(t);
    const { home, admin } = await fixedPorts(await Home.create(t));
    const first = await home.start(["--no-open"], { ready: ({ output }) => /\/ui\/setup\/\S+\r?\n/.test(output) });
    assert.ok(existsSync(home.configFile), "it made no kman.yaml");
    await wantMode(join(home.configDir, "master.key"), 0o600);
    assert.ok(existsSync(join(home.dataDir, "kman.db")), "it made no database");

    const second = await home.mustRun();
    assert.ok(second.stdout.includes(`http://kman.localhost:${admin}/ui/`), second.stdout);
    assert.ok(!second.stdout.includes("/ui/setup/"), `it printed the setup link again:\n${second.stdout}`);

    assert.deepEqual(await keyNames(await DashboardSession.follow(`127.0.0.1:${admin}`, setupLink(first.output, admin))), []);
    await stopCleanly(first);
  });

  test("kman serve sets itself up with KMAN_MASTER_KEY, and asks for the dashboard's setup", async (t) => {
    const empty = await Home.create(t);
    const { home, admin } = await fixedPorts(empty.with({ KMAN_MASTER_KEY: (await empty.mustRun("keygen")).stdout.trim() }));
    const server = await home.serve();
    assert.ok(server.logs.includes(`msg="auto-initialized kman install"`), server.logs);
    assert.match(server.logs, /msg="dashboard setup required" .*\/ui\/setup\//);
    assert.match(await readFile(home.configFile, "utf8"), /key_source: env/);
    const status = await new DashboardSession(server.admin, `http://kman.localhost:${admin}`).get("/ui/api/auth/status");
    assert.equal((JSON.parse(status.body) as { needs_setup: boolean }).needs_setup, true, status.body);
    await stopCleanly(server);
  });

  test("an install from v0.3.1 gets a setup link and keeps its keys", async (t) => {
    const home = await Home.create(t);
    for (const dir of [home.configDir, home.dataDir]) await mkdir(dir, { recursive: true, mode: 0o700 });
    const store = join(repo, "internal", "store");
    const key = join(home.configDir, "master.key");
    await writeFile(join(home.dataDir, "kman.db"), await readFile(join(store, "fixtures", "v0.3.1.db")), { mode: 0o600 });
    await writeFile(key, await readFile(join(store, "fixturegen", "test-master.key")), { mode: 0o600 });
    const lines = [`data_dir: ${home.dataDir}`, "key_source: file", `master_key_file: ${key}`, "proxy_listen: 127.0.0.1:0", "admin_listen: 127.0.0.1:0"];
    await writeFile(home.configFile, `${lines.join("\n")}\n`, { mode: 0o600 });
    const server = await home.serve();
    const names = await keyNames(await DashboardSession.setUp(server));
    for (const name of ["billing", "ci-bot"]) assert.ok(names.includes(name), `${name} is not among the keys ${JSON.stringify(names)}`);
    await stopCleanly(server);
  });

  test("reset-password works while kman runs, ending old sessions, and while it is stopped", async (t) => {
    notInContainer(t);
    const empty = await Home.create(t);
    await mkdir(empty.configDir, { recursive: true, mode: 0o700 });
    const key = join(empty.configDir, "master.key");
    await writeFile(key, (await empty.mustRun("keygen")).stdout, { mode: 0o600 });
    // Its own environment, so that reset-password has only the config directory to go by.
    const server = await (await fixedPorts(empty.with({ KMAN_MASTER_KEY_FILE: key, KMAN_DATA_DIR: empty.dataDir }))).home.serve();
    const before = await DashboardSession.setUp(server, "initial-operator-pass-1");
    await keyNames(before);

    const reset = () => empty.mustRun("reset-password", "--config-dir", empty.configDir);
    const after = await DashboardSession.follow(server.admin, setupLink((await reset()).stdout), "rotated-operator-pass-2");
    await keyNames(after);
    assert.equal((await before.get("/ui/api/v1/keys")).status, 401, "the session from before the reset");

    await stopCleanly(server);
    setupLink((await reset()).stdout);
  });

  // systemctl and launchctl are a script that only records what it is asked, and there is nothing else in PATH, so no
  // service is installed.
  test("kman service installs, runs and removes a user service", async (t) => {
    if (windows) t.skip("Windows runs no script in schtasks.exe's place; server/src/cmd/service.test.ts has a stand-in");
    const installedHome = await installed(t);
    const [bin, log] = [join(installedHome.root, "mockbin"), join(installedHome.root, "calls.log")];
    await mkdir(bin, { mode: 0o700 });
    for (const name of ["systemctl", "launchctl"]) await writeFile(join(bin, name), `#!/bin/sh\necho "$*" >> '${log}'\n`, { mode: 0o755 });
    const home = installedHome.with({ PATH: bin });
    const label = `gui/${process.getuid!()}/dev.kman.kman`;
    const { file, calls } =
      process.platform === "darwin"
        ? {
            file: join(home.root, "HOME", "Library", "LaunchAgents", "dev.kman.kman.plist"),
            calls: [`bootstrap gui/${process.getuid!()} `, `print ${label}`, `bootout ${label}`, `kickstart -k ${label}`],
          }
        : {
            file: join(home.root, "HOME", ".config", "systemd", "user", "kman.service"),
            calls: [
              "--user daemon-reload",
              "--user enable kman.service",
              "--user status --no-pager kman.service",
              "--user stop kman.service",
              "--user start kman.service",
              "--user disable --now kman.service",
            ],
          };

    await home.mustRun("service", "install", "--config-dir", home.configDir);
    assert.ok(existsSync(file), `there is no ${file}`);
    for (const action of ["status", "stop", "start", "uninstall"]) await home.mustRun("service", action, "--config-dir", home.configDir);
    assert.ok(!existsSync(file), `uninstall left ${file}`);

    const asked = await readFile(log, "utf8");
    for (const call of calls) assert.ok(asked.includes(call), `the service manager was not asked ${JSON.stringify(call)}:\n${asked}`);
  });
});
