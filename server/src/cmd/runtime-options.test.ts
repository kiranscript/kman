// The options of the Node inside kman, given to the built executable from outside.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fixture, fixtureKey, tempDir, write } from "../../testing/files.ts";
import { cleanEnv, exe, run, Serving } from "../../testing/kman.ts";

const refusal = (option: string) => `kman: refusing to run with the Node option ${option}: the only one it takes is --node-options=--jitless, for safe mode\n`;

// An install whose master key is the given file.
function install(t: TestContext, key: string): { dir: string; config: string; data: string } {
  const dir = tempDir(t);
  const [config, data] = [path.join(dir, "config"), path.join(dir, "data")];
  fs.mkdirSync(config, { mode: 0o700 });
  fs.mkdirSync(data, { mode: 0o700 });
  write(data, "kman.db", fixture("v0.4.0.db"));
  write(config, "kman.yaml", `data_dir: ${data}\nkey_source: file\nmaster_key_file: ${key}\nproxy_listen: 127.0.0.1:0\nadmin_listen: 127.0.0.1:0\n`);
  return { dir, config, data };
}

// The key is not there, so a kman that goes on to read it says so.
test("kman refuses any runtime option but safe mode's before it reads a key", { concurrency: true }, async (t) => {
  const { dir, config, data } = install(t, "/no/such/key");
  const start = (...options: string[]) => run(exe, [...options, "serve", "--config-dir", config], { env: cleanEnv({ HOME: dir }) });
  const refused: [string[], string][] = [
    [["--node-options=--inspect=127.0.0.1:0"], "--inspect=127.0.0.1:0"],
    [["--node-options=--allow-natives-syntax"], "--allow-natives-syntax"],
    [["--node-options=--no-jitless"], "--no-jitless"],
    [["--node-options=--tls-min-v1.0"], "--tls-min-v1.0"],
    [["--node-options=--jitless --max-old-space-size=100"], "--max-old-space-size=100"],
    [["--node-options=--jitless --openssl-config=other.cnf"], "--openssl-config=other.cnf"],
    // One of kman's own, given again, is refused too: what comes later in the list came from outside.
    [["--node-options=--disable-sigusr1"], "--disable-sigusr1"],
    // Node takes the last of these and drops the first.
    [["--node-options=--jitless", "--node-options=--enable-source-maps"], "--enable-source-maps"],
  ];
  await Promise.all(
    refused.map(async ([options, named]) => {
      const { code, stderr } = await start(...options);
      assert.equal(code, 1, stderr);
      assert.ok(stderr.endsWith(refusal(named)), stderr);
      assert.doesNotMatch(stderr, /master key/);
    }),
  );
  assert.deepEqual(fs.readdirSync(data), ["kman.db"]);
  for (const allowed of [[], ["--node-options=--jitless"], ["--node-options="]]) assert.match((await start(...allowed)).stderr, /read the master key from key file/);
});

// Node runs a preload before kman's first line, so kman can't stop it. It can only refuse to go on: this says which part
// holds. Whoever chooses kman's command line can run code as kman anyway.
test("a preloaded script has run by the time kman refuses it, and gets no key from kman", async (t) => {
  const { dir, config } = install(t, fixtureKey);
  const [script, ran] = [write(dir, "preload.cjs", 'require("node:fs").writeFileSync(process.env.RAN, "")'), path.join(dir, "ran")];
  const { code, stderr } = await run(exe, [`--node-options=--require=${script}`, "serve", "--config-dir", config], { env: cleanEnv({ HOME: dir, RAN: ran }) });
  assert.deepEqual([code, stderr, fs.existsSync(ran)], [1, refusal(`--require=${script}`), true]);
});

// Machine code that V8 made is in executable memory that no file backs. The kernel's own has a name in brackets.
test("kman compiles while it runs, unless it is asked for safe mode", { skip: process.platform !== "linux" && "Linux only" }, async (t) => {
  const made = async (options: string[]) => {
    const { dir, config } = install(t, fixtureKey);
    const kman = new Serving(t, [...options, "serve", "--config-dir", config, "--allow-debug"], { HOME: dir });
    await kman.address("proxy");
    const maps = fs.readFileSync(`/proc/${kman.child.pid}/maps`, "utf8").split("\n");
    assert.equal(await kman.stop(), 0);
    return maps.some((line) => /^\S+ ..x. \S+ \S+ 0\s*(\[anon.*)?$/.test(line));
  };
  assert.deepEqual(await Promise.all([made([]), made(["--node-options=--jitless"])]), [true, false]);
});

// The packaged unit kills a kman that makes one of these system calls. The lint sees kman's own source; this sees the
// packages in it too.
test("kman is built without the file functions that the packaged unit kills it for", () => {
  const build = path.dirname(exe);
  const bundles = fs.readdirSync(build).filter((name) => name.endsWith(".cjs"));
  assert.ok(bundles.includes("main.cjs") && bundles.includes("control-thread.cjs"), String(bundles));
  for (const name of bundles) assert.doesNotMatch(fs.readFileSync(path.join(build, name), "utf8"), /\b(copyFile|cp|[lf]?chown)(Sync)?\(/, name);
});
