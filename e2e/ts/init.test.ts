import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { filesUnder, wantMode } from "./lib/files.ts";
import { Home, installed, notInContainer } from "./lib/kman.ts";
import { group } from "./lib/suite.ts";

const removedCommands = [
  ...["init", "rekey", "restore", "geoip", "scan", "login", "logout", "dashboard", "upstream", "credential", "key", "canary", "exposure"],
  ...["events", "audit", "channel", "known-source", "incidents", "incident", "settings", "price", "admin-token", "backup", "prune", "tui"],
];

const anyPorts = { KMAN_PROXY_LISTEN: "127.0.0.1:0", KMAN_ADMIN_LISTEN: "127.0.0.1:0" };

async function keygen(home: Home): Promise<string> {
  return (await home.mustRun("keygen")).stdout;
}

/** Writes a fresh master key outside the home's kman directories, and returns its path. */
async function keyFile(home: Home, name: string): Promise<string> {
  const path = join(home.root, name);
  await writeFile(path, await keygen(home), { mode: 0o600 });
  return path;
}

group("init", (test) => {
  test("the commands that moved to the dashboard are refused as unknown", async (t) => {
    const home = await Home.create(t);
    for (const command of removedCommands) {
      const { stdout, stderr, code } = await home.run([command]);
      assert.equal(code, 1, `kman ${command} exited ${code}:\n${stdout}${stderr}`);
      assert.ok(stderr.includes(`unknown command "${command}"`), `kman ${command} said ${JSON.stringify(stderr)}`);
      assert.equal(stdout, "", `kman ${command} wrote to stdout`);
    }
  });

  test("plain kman sets up a fresh install, with no credentials file", async (t) => {
    notInContainer(t);
    const home = (await Home.create(t)).with(anyPorts);
    const kman = await home.start(["--no-open"], { ready: ({ output }) => /http:\/\/kman\.localhost:\d+\/ui\/setup\/\S+\r?\n/.test(output) });
    await kman.stop();
    await wantMode(home.configFile, 0o600);
    await wantMode(join(home.configDir, "master.key"), 0o600);
    await wantMode(home.dataDir, 0o700);
    assert.ok(existsSync(join(home.dataDir, "kman.db")), "it made no database");
    assert.ok(!existsSync(join(home.dataDir, "master.key")), "it put the master key in the data directory");
    assert.ok(!existsSync(join(home.configDir, "credentials.json")), "it wrote the obsolete credentials.json");
    assert.match(await readFile(home.configFile, "utf8"), /key_source: file/);
  });

  test("in a container with no key source, kman refuses, says the Docker steps and writes nothing", async (t) => {
    const home = (await Home.create(t)).with({ container: "docker" });
    const { stdout, stderr, code } = await home.run(["--no-open"]);
    assert.equal(code, 1, stdout + stderr);
    for (const step of ["keygen > master.key", "KMAN_MASTER_KEY_FILE", "docker compose up -d"]) {
      assert.ok(stderr.includes(step), `the refusal lacks the step ${JSON.stringify(step)}:\n${stderr}`);
    }
    assert.ok(!stderr.includes("docker compose run --rm kman init"), `the refusal names the removed kman init:\n${stderr}`);
    assert.deepEqual(await filesUnder(home.root), [], "kman wrote files");
  });

  const sources: { name: string; source: string; supply: (home: Home) => Promise<Record<string, string>> }[] = [
    { name: "a key file", source: "file", supply: async (home) => ({ KMAN_MASTER_KEY_FILE: await keyFile(home, "mounted.key") }) },
    { name: "a key in the environment", source: "env", supply: async (home) => ({ KMAN_MASTER_KEY: (await keygen(home)).trim() }) },
    {
      name: "a systemd credential",
      source: "systemd-creds",
      supply: async (home) => {
        await mkdir(join(home.root, "creds"), { mode: 0o700 });
        await keyFile(home, join("creds", "master.key"));
        return { CREDENTIALS_DIRECTORY: join(home.root, "creds") };
      },
    },
  ];
  for (const { name, source, supply } of sources) {
    test(`kman serve sets itself up with ${name}, and makes no key of its own`, async (t) => {
      notInContainer(t);
      const empty = await Home.create(t);
      const home = empty.with({ ...anyPorts, ...(await supply(empty)), KMAN_DATA_DIR: join(await t.tempDir(), "data") });
      await (await home.serve()).stop();
      const config = await readFile(home.configFile, "utf8");
      assert.ok(config.includes(`key_source: ${source}`), `kman.yaml lacks key_source: ${source}:\n${config}`);
      assert.ok(!existsSync(join(home.configDir, "master.key")), "it made a master key file although it was given a key");
      assert.ok(!existsSync(join(home.configDir, "credentials.json")), "it wrote the obsolete credentials.json");
    });
  }

  test("a data directory that holds the master key is refused at setup", async (t) => {
    notInContainer(t);
    const home = await Home.create(t);
    await mkdir(home.configDir, { recursive: true, mode: 0o700 });
    const key = join(home.configDir, "master.key");
    await writeFile(key, await keygen(home), { mode: 0o600 });
    await home.with({ KMAN_MASTER_KEY_FILE: key, KMAN_DATA_DIR: home.configDir }).refused("inside the data directory");
  });

  test("another master key than the install's is refused", async (t) => {
    const home = await installed(t);
    await home.with({ KMAN_MASTER_KEY_FILE: await keyFile(home, "other.key") }).refused("does not unwrap the data key");
  });
});
