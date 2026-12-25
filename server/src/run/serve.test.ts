// kman serve, the built executable, from outside: what it does with a released install, and what it is while it runs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "node:util";
import { fixture, fixtureKey, fixtures, tempDir, write } from "../../testing/files.ts";
import { cleanEnv, exe, run, Serving } from "../../testing/kman.ts";
import { errorCode } from "../token/text.ts";

const linux = { skip: process.platform !== "linux" && "Linux only" };
const modes = [
  ["the usual mode", []],
  ["safe mode", ["--node-options=--jitless"]],
] as const;

type Install = { dir: string; data: string; config: string; env: Record<string, string> };

// An install a release left behind, with its database, or a new one without.
function install(t: TestContext, database?: string, settings = `key_source: file\nmaster_key_file: ${fixtureKey}\n`): Install {
  const dir = tempDir(t);
  const [config, data] = [path.join(dir, "config"), path.join(dir, "data")];
  fs.mkdirSync(config, { mode: 0o700 });
  fs.mkdirSync(data, { mode: 0o700 });
  if (database) write(data, "kman.db", fixture(database));
  write(config, "kman.yaml", `data_dir: ${data}\n${settings}proxy_listen: 127.0.0.1:0\nadmin_listen: 127.0.0.1:0\n`);
  return { dir, data, config, env: { HOME: dir } };
}

const serve = (t: TestContext, { config, env }: Install, mode: readonly string[] = [], file = exe) => new Serving(t, [...mode, "serve", "--config-dir", config], env, file);

// All that is in an install's database, apart from what differs from one run to the next.
function dump(data: string): unknown {
  const db = new DatabaseSync(path.join(data, "kman.db"), { readOnly: true });
  const all = (sql: string) => db.prepare(sql).all().map((row) => ({ ...row }));
  try {
    const schema = all("SELECT type, name, sql FROM sqlite_master ORDER BY type, name");
    const tables = schema.filter(({ type, name }) => type === "table" && !String(name).startsWith("sqlite_"));
    return [all("PRAGMA user_version"), schema, tables.map(({ name }) => [name, all(`SELECT * FROM "${String(name)}"`).sort((a, b) => (inspect(a) < inspect(b) ? -1 : 1))])];
  } finally {
    db.close();
  }
}

for (const name of fixtures) {
  test(`kman serve opens the install that ${name.replace(/\.db$/, "")} left`, async (t) => {
    const home = install(t, name);
    const kman = serve(t, home);
    const ready = await fetch(`http://${await kman.address("proxy")}/kman/readyz`);
    assert.deepEqual([ready.status, await ready.json()], [200, { status: "ready", checks: { master_key: "ok", store: "ok", spend_flush: "ok" } }]);
    assert.equal(await kman.stop(), 0);
    if (process.platform !== "win32") assert.match(kman.log, /msg="shutting down"\n.*msg=stopped\n$/);
    assert.equal(fs.existsSync(path.join(home.data, "kman.db.pre-0004")), !name.startsWith("v0.4.0"));
  });
}

// An operator can go back: what this build upgraded, the last release still opens.
const lastRelease = process.env["KMAN_LAST_RELEASE_BIN"];
test("the last Go release opens an install that this build has upgraded", { skip: !lastRelease && "set KMAN_LAST_RELEASE_BIN to kman of the last release" }, async (t) => {
  for (const name of fixtures) {
    const home = install(t, name);
    const upgraded = serve(t, home);
    await upgraded.address("proxy");
    assert.equal(await upgraded.stop(), 0);
    const before = dump(home.data);
    const old = serve(t, home, [], lastRelease);
    const live = await fetch(`http://${await old.address("proxy")}/kman/healthz`);
    assert.ok(live.status > 0);
    assert.doesNotMatch(old.log, /migrating/, name);
    assert.equal(await old.stop(), 0, old.log);
    // And back again.
    const again = serve(t, home);
    await again.address("proxy");
    assert.equal(await again.stop(), 0, again.log);
    const [version, schema] = dump(home.data) as unknown[];
    assert.deepEqual([version, schema], (before as unknown[]).slice(0, 2));
  }
});

// Go's kman also makes a setup token, prunes and flushes when it serves, so only what the upgrade writes is compared.
const go = process.env["KMAN_GO_BIN"];
test("an upgrade writes what Go's kman writes", { skip: !go && "set KMAN_GO_BIN to a kman built with go build" }, async (t) => {
  const day = 24 * 60 * 60 * 1000;
  const start = Math.floor(Date.now() / day) * day - 3 * day;
  for (const name of fixtures.filter((f) => !f.startsWith("v0.4.0"))) {
    const homes = [install(t, name), install(t, name)];
    for (const { data } of homes) {
      const db = new DatabaseSync(path.join(data, "kman.db"));
      const client = db.prepare("SELECT count(*) AS n FROM pragma_table_info('events') WHERE name = 'client'").get()!["n"] === 1;
      const insert = db.prepare(`INSERT INTO events (ts, key_id, kind, client_ip, country, asn, status${client ? ", client" : ""}) VALUES (?, ?, ?, ?, ?, ?, ?${client ? ", ?" : ""})`);
      db.exec("BEGIN");
      for (let i = 0; i < 3000; i++) {
        const address = i % 7 === 0 ? `2001:db8:${i}::1` : `198.${18 + (i % 2)}.${i % 256}.${i % 5}`;
        const event = [start + i * 61_001, i % 11 === 0 ? null : `key${i % 3}`, ["request", "blocked", "session"][i % 3], address, i % 5 === 0 ? null : ["DE", "FR", "IN"][i % 3], i % 4 === 0 ? null : 64_500 + (i % 6), 200];
        insert.run(...event.map((v) => (typeof v === "number" ? BigInt(v) : v)), ...(client ? [i % 9 === 0 ? null : `curl/${i % 4}`] : []));
      }
      db.exec("COMMIT");
      db.close();
    }
    const [ours, theirs] = await Promise.all(
      homes.map(async (home, i) => {
        const kman = serve(t, home, [], i === 0 ? exe : go);
        await kman.address("proxy");
        assert.equal(await kman.stop(), 0);
        const [version, schema, tables] = dump(home.data) as [unknown, unknown, [string, unknown][]];
        const upgraded = ["events", "baseline_places", "key_learning", "caller_buckets", "upstreams", "credentials", "virtual_keys", "key_secrets", "data_keys"];
        return [version, schema, tables.filter(([table]) => upgraded.includes(table))];
      }),
    );
    assert.deepEqual(ours, theirs, name);
  }
});

for (const [mode, options] of modes) {
  // The key file is a pipe: kman waits in reading it until the test writes the key.
  for (const [when, database] of [["an install's", "v0.4.0.db"], ["a new install's", undefined]] as const) {
    test(`in ${mode}, core dumps and ptrace are off before ${when} master key is read`, linux, async (t) => {
      const home = install(t, database);
      const pipe = path.join(home.dir, "key.pipe");
      execFileSync("mkfifo", ["-m", "600", pipe]);
      if (!database) fs.rmSync(path.join(home.config, "kman.yaml"));
      home.env["KMAN_MASTER_KEY_FILE"] = pipe;
      Object.assign(home.env, { KMAN_DATA_DIR: home.data, KMAN_PROXY_LISTEN: "127.0.0.1:0", KMAN_ADMIN_LISTEN: "127.0.0.1:0" });
      const kman = serve(t, home, options);
      const writer = await reader(pipe);
      const proc = `/proc/${kman.child.pid}`;
      assert.match(fs.readFileSync(`${proc}/limits`, "utf8"), /^Max core file size +0 +0 /m);
      if (process.getuid!() !== 0) assert.equal(fs.statSync(`${proc}/mem`).uid, 0, "the same user can read its memory");
      assert.doesNotMatch(kman.log, /msg="kman is running"/);
      const key = fs.readFileSync(fixtureKey);
      fs.writeSync(writer, key);
      fs.closeSync(writer);
      // A first start reads the key again, to unlock what it made.
      if (!database) {
        while (!fs.existsSync(path.join(home.config, "kman.yaml"))) await sleep(5);
        const again = await reader(pipe);
        fs.writeSync(again, key);
        fs.closeSync(again);
      }
      await kman.address("proxy");
      assert.equal(await kman.stop(), 0);
    });
  }
}

// Opens a pipe for writing once a process has it open for reading.
async function reader(pipe: string): Promise<number> {
  for (;;) {
    try {
      return fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    } catch (err) {
      if (errorCode(err) !== "ENXIO") throw err;
      await sleep(10);
    }
  }
}

const packaged = "/usr/lib/kman/kman-harden.node";
test("kman that can't harden itself reads no key and does not start", { skip: linux.skip || (fs.existsSync(packaged) && `${packaged} is there`) }, async (t) => {
  const alone = fs.mkdtempSync(path.join(path.dirname(exe), "alone-"));
  t.after(() => fs.rmSync(alone, { recursive: true, force: true }));
  const copy = path.join(alone, "kman");
  fs.linkSync(exe, copy);
  const home = install(t, "v0.4.0.db", `key_source: file\nmaster_key_file: /no/such/key\n`);
  const start = (...args: string[]) => run(copy, ["--node-options=--jitless", "serve", "--config-dir", home.config, ...args], { env: cleanEnv(home.env) });
  const refusal = "kman serve: harden the process before reading the master key (--allow-debug skips this): ";
  assert.deepEqual(await start(), { code: 1, stdout: "", stderr: `${refusal}safe mode needs kman-harden.node, beside kman or at ${packaged}\n` });
  write(alone, "kman-harden.node", "not a library");
  const broken = await start();
  assert.deepEqual([broken.code, broken.stderr.startsWith(refusal)], [1, true]);
  assert.match((await start("--allow-debug")).stderr, /read the master key from key file \/no\/such\/key: open \/no\/such\/key: no such file or directory\n$/);
});

test("no signal and no variable opens a debugger", linux, async (t) => {
  const home = install(t, "v0.4.0.db");
  const probe = net.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => probe.once("listening", resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  home.env["NODE_OPTIONS"] = `--inspect=127.0.0.1:${port}`;
  const kman = serve(t, home);
  await kman.address("proxy");
  await assert.rejects(connect(port), { code: "ECONNREFUSED" });
  kman.child.kill("SIGUSR1");
  await sleep(300); // Node takes a few milliseconds to open one and to say so
  assert.equal(await kman.stop(), 0);
  assert.doesNotMatch(kman.log, /[Dd]ebugger/);
});

function connect(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve();
    });
    socket.on("error", reject);
  });
}

const key = fs.readFileSync(fixtureKey, "utf8");

test("the environment and systemd can hold the master key", async (t) => {
  const byVariable = install(t, "v0.3.1.db", "key_source: env\n");
  byVariable.env["KMAN_MASTER_KEY"] = key;
  const bySystemd = install(t, "v0.3.1.db", "key_source: systemd-creds\n");
  bySystemd.env["CREDENTIALS_DIRECTORY"] = path.dirname(write(bySystemd.dir, "master.key", key));
  const [one, two] = [serve(t, byVariable), serve(t, bySystemd)];
  await Promise.all([one.address("proxy"), two.address("proxy")]);
  assert.match(one.log, /^kman: warning: the master key comes from \$KMAN_MASTER_KEY,/m);
  assert.deepEqual(await Promise.all([one.stop(), two.stop()]), [0, 0]);
});

test("a passphrase is asked for on the terminal, and not shown", linux, async (t) => {
  const sealed = path.join(import.meta.dirname, "..", "vault", "testdata", "sealed.key");
  const home = install(t, "v0.4.0.db", `key_source: passphrase\nmaster_key_file: ${sealed}\n`);
  const blind = await run(exe, ["serve", "--config-dir", home.config], { env: cleanEnv(home.env) });
  assert.deepEqual([blind.code, blind.stderr.endsWith("the passphrase key source prompts on a terminal, and stdin is not one\n")], [1, true], blind.stderr);
  // Python has the pseudo-terminal that Node lacks. It types, corrects itself, and stops kman when it runs.
  const script = `
import os, pty, signal, sys, time
pid, fd = pty.fork()
if pid == 0: os.execv(sys.argv[1], sys.argv[1:])
seen, typed, stopped = b"", False, False
while True:
    try: got = os.read(fd, 4096)
    except OSError: break
    if not got: break
    seen += got
    if not typed and b"kman: passphrase for" in seen:
        typed = True
        os.write(fd, sys.stdin.buffer.read())
    if not stopped and b"kman is running" in seen:
        stopped = True
        os.kill(pid, signal.SIGTERM)
sys.stdout.buffer.write(seen)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]) & 255)
`;
  const type = (typed: string) => {
    try {
      return { code: 0, seen: execFileSync("python3", ["-c", script, exe, "serve", "--config-dir", home.config], { input: typed, env: cleanEnv(home.env), encoding: "utf8", timeout: 30_000 }) };
    } catch (err) {
      const { status, stdout } = err as { status: number; stdout: string };
      return { code: status, seen: stdout };
    }
  };
  const good = type("wrong\u0015pässword oné\u007fe\r");
  assert.equal(good.code, 0, good.seen);
  assert.ok(good.seen.startsWith(`kman: passphrase for ${sealed}: \r\n`), good.seen);
  assert.doesNotMatch(good.seen, /ssword/);
  const bad = type("password one\r");
  assert.deepEqual([bad.code, /the passphrase does not unseal the master key/.test(bad.seen)], [1, true], bad.seen);
  assert.deepEqual([type("\u0003").code, type("\u0004").code], [1, 1]);
});

test("a new install is made once, and not at all when it can't be", async (t) => {
  const dir = tempDir(t);
  const [config, data] = [path.join(dir, "etc", "kman"), path.join(dir, "var", "kman")];
  const env = { HOME: dir, KMAN_MASTER_KEY: key, KMAN_DATA_DIR: data, KMAN_PROXY_LISTEN: "127.0.0.1:0", KMAN_ADMIN_LISTEN: "127.0.0.1:0" };
  const start = (changes: Record<string, string>) => run(exe, ["serve", "--config-dir", config], { env: cleanEnv({ ...env, ...changes }) });
  const refusals: [Record<string, string>, RegExp][] = [
    [{ KMAN_MASTER_KEY: "" }, /kman\.yaml does not exist: run kman to initialize, or supply an external master key \(KMAN_MASTER_KEY, KMAN_MASTER_KEY_FILE, or CREDENTIALS_DIRECTORY\)\n$/],
    [{ KMAN_MASTER_KEY: "hunter2" }, /it does not hold a master key/],
    [{ KMAN_ADMIN_LISTEN: "0.0.0.0:0" }, /is not a loopback address, and plain HTTP there would send admin tokens in the clear/],
    [{ KMAN_ALLOW_PLAIN_HTTP: "maybe" }, /\$KMAN_ALLOW_PLAIN_HTTP="maybe" is not true or false/],
    [{ KMAN_MASTER_KEY_FILE: path.join(data, "master.key") }, /the master key file is inside the data directory/],
  ];
  for (const [changes, says] of refusals) {
    const { code, stderr } = await start(changes);
    assert.equal(code, 1);
    assert.match(stderr, says);
    assert.deepEqual(fs.readdirSync(dir), [], "it left something behind");
  }
  const kman = new Serving(t, ["serve", "--config-dir", config], env);
  await kman.address("proxy");
  assert.ok(kman.log.includes(`msg="auto-initialized kman install" config_dir=${config} data_dir=${data} key_source=env\n`), kman.log);
  assert.equal(await kman.stop(), 0);
  if (process.platform !== "win32") {
    for (const [file, mode] of [[config, 0o700], [data, 0o700], [path.join(config, "kman.yaml"), 0o600], [path.join(data, "kman.db"), 0o600]] as const) assert.equal(fs.statSync(file).mode & 0o777, mode, file);
  }
  fs.rmSync(path.join(config, "kman.yaml"));
  assert.match((await start({})).stderr, /already holds a kman database: init never overwrites one\n$/);
});

test("the dashboard, the admin side and the metrics are each where kman.yaml puts them", linux, async (t) => {
  const home = install(t, "v0.4.0.db");
  const socket = path.join(home.dir, "a.sock");
  const file = path.join(home.config, "kman.yaml");
  fs.writeFileSync(file, `${fs.readFileSync(file, "utf8").replace(/^admin_listen: .*$/m, `admin_listen: unix:${socket}`)}dashboard_listen: 127.0.0.1:0\nmetrics_listen: 0.0.0.0:0\n`);
  const kman = serve(t, home);
  assert.equal(await kman.address("admin"), `unix:${socket}`);
  assert.equal(fs.statSync(socket).mode & 0o777, 0o600);
  for (const name of ["dashboard", "metrics"]) assert.equal((await fetch(`http://${(await kman.address(name)).replace("0.0.0.0", "127.0.0.1").replace("[::]", "127.0.0.1")}/`)).status, 404);
  assert.match(kman.log, /level=WARN msg="metrics_listen is not a loopback address, and it serves metrics with no authentication" addr=0\.0\.0\.0:0/);
  assert.equal(await kman.stop(), 0);
  assert.equal(fs.existsSync(socket), false);
});

test("a dashboard kman can't place is left out with a warning, and the rest serves", async (t) => {
  const home = install(t, "v0.4.0.db");
  fs.appendFileSync(path.join(home.config, "kman.yaml"), "dashboard:\n  url: http://kman.example.com\n");
  const kman = serve(t, home);
  await kman.address("admin");
  assert.match(kman.log, /level=WARN msg="dashboard disabled" reason="dashboard\.url requires HTTPS off loopback"/);
});

test("healthcheck asks the kman that kman.yaml names", async (t) => {
  const home = install(t, "v0.4.0.db");
  const check = (...args: string[]) => run(exe, ["healthcheck", "--config-dir", home.config, ...args], { env: cleanEnv({ ...home.env, HTTP_PROXY: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "1" }) });
  const kman = serve(t, home);
  const [, port] = (await kman.address("proxy")).split(":");
  const file = path.join(home.config, "kman.yaml");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^proxy_listen: .*$/m, `proxy_listen: 0.0.0.0:${port}`));
  assert.deepEqual(await check(), { code: 0, stdout: "ready\n", stderr: "" });
  assert.deepEqual(await check("--live"), { code: 0, stdout: "ok\n", stderr: "" });
  const url = `http://127.0.0.1:${port}/nope`;
  assert.deepEqual(await check("--url", url), { code: 1, stdout: "", stderr: `kman healthcheck: ${url}: 404 Not Found {"error":{"code":"not_found","message":"the proxy listener serves nothing here yet"}}\n` });
  await kman.stop();
  const gone = await check();
  assert.deepEqual([gone.code, gone.stderr], [1, `kman healthcheck: Get "http://127.0.0.1:${port}/kman/readyz": dial tcp 127.0.0.1:${port}: connect: connection refused\n`]);
});

test("a second signal ends kman at once", linux, async (t) => {
  const kman = serve(t, install(t, "v0.4.0.db"));
  const [host, port] = (await kman.address("proxy")).split(":");
  // A request that has not ended keeps the first signal's shutdown waiting.
  const socket = net.connect(Number(port), host);
  t.after(() => socket.destroy());
  socket.on("error", () => {}).write("GET / HTTP/1.1\r\nHost: x\r\n");
  await sleep(100);
  kman.child.kill("SIGTERM");
  await kman.logged(/shutting down/);
  kman.child.kill("SIGINT");
  assert.equal(await kman.exited, "SIGINT");
});
