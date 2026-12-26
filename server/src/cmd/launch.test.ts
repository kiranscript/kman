// Plain kman, the built executable. No test can reach a browser: PATH holds at most a stand-in for the program that opens
// one, and --no-open or the lack of a terminal keeps kman from asking for it anywhere else.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { selfSigned } from "../../testing/cert.ts";
import { Browser, password } from "../../testing/dashboard.ts";
import { tempDir } from "../../testing/files.ts";
import { install, serve, type Install } from "../../testing/install.ts";
import { cleanEnv, exe, run, Serving } from "../../testing/kman.ts";
import { noTerminals, onTerminal } from "../../testing/terminal.ts";

const windows = process.platform === "win32";
const go = process.env["KMAN_GO_BIN"];

// The environment of a user with no kman yet, whose programs are only those in bin.
function newUser(t: TestContext, bin?: string): { dir: string; config: string; data: string; env: Record<string, string> } {
  const dir = tempDir(t);
  const [config, data] = [path.join(dir, "config"), path.join(dir, "data")];
  const own: Record<string, string> = windows ? { APPDATA: config, LOCALAPPDATA: data } : { XDG_CONFIG_HOME: config, XDG_DATA_HOME: data };
  const env = cleanEnv({ HOME: dir, ...own, PATH: bin ?? path.join(dir, "nothing"), KMAN_PROXY_LISTEN: "127.0.0.1:0", KMAN_ADMIN_LISTEN: "127.0.0.1:0" });
  return { dir, config: path.join(config, "kman"), data: path.join(data, "kman"), env };
}

const setupLink = /^http:\/\/kman\.localhost:(\d+)\/ui\/setup\/(\S+)\r?\n/m;

test("plain kman sets itself up with a key of its own, serves, and prints the link that sets the password", async (t) => {
  const { config, data, env } = newUser(t);
  const kman = new Serving(t, ["--no-open"], env);
  const [, port, token] = await kman.printed(setupLink);
  assert.match(kman.log, /msg="auto-initialized kman install" .* key_source=file\n/);
  for (const [file, mode] of [[config, 0o700], [data, 0o700], [path.join(config, "kman.yaml"), 0o600], [path.join(config, "master.key"), 0o600], [path.join(data, "kman.db"), 0o600]] as const) {
    if (!windows) assert.equal(fs.statSync(file).mode & 0o777, mode, file);
    else assert.ok(fs.existsSync(file), file);
  }
  const browser = new Browser(`127.0.0.1:${port}`, `http://kman.localhost:${port}`);
  assert.equal((await browser.ask("POST", `/ui/api/auth/setup/${token}`, { password })).status, 200);

  // A second one opens the first's dashboard, and leaves it running.
  const second = await run(exe, ["--no-open"], { env });
  assert.deepEqual([second.code, second.stdout], [0, `http://kman.localhost:${port}/ui/\n`], second.stderr);
  assert.equal((await browser.ask("GET", "/ui/api/v1/keys")).status, 200);
  assert.equal(await kman.stop(), 0);
  if (windows) return; // it was killed, so its address is still there
  assert.match(kman.log, /msg="shutting down"\n.*msg=stopped\n$/);

  // With a password, the next one has no such link.
  const next = new Serving(t, ["--no-open"], env);
  assert.match((await next.printed(/.*\n/))[0], /^http:\/\/kman\.localhost:\d+\/ui\/\n$/);
});

test("in a container, plain kman makes no key and writes nothing", { skip: windows && "Windows runs kman in no container" }, async (t) => {
  const { dir, env } = newUser(t);
  const { code, stdout, stderr } = await run(exe, [], { env: { ...env, KUBERNETES_SERVICE_HOST: "10.0.0.1" } });
  assert.deepEqual([code, stdout], [1, ""]);
  assert.match(stderr, /keygen > master\.key\n[\s\S]+\nkman: this looks like a container, and no external master key was given\n$/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

const yaml = ({ config }: Install) => path.join(config, "kman.yaml");
const openers = { linux: "xdg-open", darwin: "open" }[process.platform as "linux"];
const wsl = process.platform === "linux" && /microsoft/i.test(fs.readFileSync("/proc/sys/kernel/osrelease", "utf8"));

test("plain kman opens the browser of whoever sits at the terminal", { skip: noTerminals || (wsl && "kman opens no browser under WSL") }, async (t) => {
  for (const file of [exe, ...(go ? [go] : [])]) {
    const [bin, { env, config }] = [tempDir(t), newUser(t)];
    const opened = path.join(bin, "opened");
    const opener = (code: number) => fs.writeFileSync(path.join(bin, openers), `#!/bin/sh\necho "$1" >> '${opened}'\nexit ${code}\n`, { mode: 0o755 });
    opener(0);
    Object.assign(env, { PATH: bin, DISPLAY: ":99" });
    const first = await onTerminal(file, [], env, "Opened dashboard: ");
    const [, link] = /^Opened dashboard: (http:\/\/kman\.localhost:\d+\/ui\/setup\/\S+)$/m.exec(first.seen) ?? [];
    assert.ok(link && first.code === 0, first.seen);
    const [page] = fs.readFileSync(opened, "utf8").trimEnd().split("\n");
    assert.equal(path.dirname(page), path.join(config, "dashboard-login"));
    assert.equal(
      fs.readFileSync(page, "utf8"),
      `<!doctype html>\n<meta charset="utf-8">\n<meta name="referrer" content="no-referrer">\n<meta http-equiv="refresh" content="0; url=${link}">\n<title>Open kman dashboard</title>\n<a href="${link}">Open kman dashboard</a>\n`,
    );
    assert.equal(fs.statSync(page).mode & 0o777, 0o600);
    // One that fails is no reason to stop: the address is printed.
    opener(3);
    const failed = await onTerminal(file, [], env, "\nhttp://"); // on a line of its own: the log has the address too, and sooner
    assert.match(failed.seen, /^http:\/\/kman\.localhost:\d+\/ui\/setup\/\S+$/m);
    assert.doesNotMatch(failed.seen, /Opened/);
    assert.equal(fs.readdirSync(path.join(config, "dashboard-login")).length, 1, "the page nobody saw is still there");
  }
});

test("a running kman is found wherever kman.yaml put its dashboard, as the Go build finds it", { skip: !go && "set KMAN_GO_BIN to a kman built with go build" }, async (t) => {
  const tls = selfSigned(tempDir(t));
  const settings: [name: string, lines: string, change?: [RegExp, string]][] = [
    ["a port the system chose", ""],
    ["an origin of its own", "dashboard:\n  url: http://localhost:9443\n"],
    ["TLS", `dashboard:\n  url: https://localhost:9443\ntls:\n  admin:\n    cert_file: ${tls.cert_file}\n    key_file: ${tls.key_file}\n`],
    ["beside a socket", "dashboard_listen: 127.0.0.1:0\n", [/^admin_listen: .*$/m, "admin_listen: unix:SOCKET"]],
  ];
  for (const [name, lines, change] of settings) {
    if (windows && change) continue;
    const home = install(t, "v0.4.0.db");
    const text = change ? fs.readFileSync(yaml(home), "utf8").replace(change[0], change[1].replace("SOCKET", path.join(home.dir, "s"))) : fs.readFileSync(yaml(home), "utf8");
    fs.writeFileSync(yaml(home), text + lines);
    const kman = serve(t, home);
    const scheme = name === "TLS" ? "https" : "http";
    const named = { KMAN_ADMIN_URL: `${scheme}://${await kman.address(change ? "dashboard" : "admin")}` };
    for (const more of [{}, { SSH_TTY: "/dev/pts/1" }, { WSL_DISTRO_NAME: "x" }, named] as Record<string, string>[]) {
      const env = cleanEnv({ ...home.env, ...more, PATH: "" });
      const [ours, theirs] = await Promise.all([exe, go!].map((file) => run(file, ["--config-dir", home.config], { env })));
      assert.equal(ours.code, 0, `${name}: ${ours.stderr}`);
      assert.deepEqual(ours, theirs, name);
      assert.match(ours.stdout, /^https?:\/\/\S+\/ui\/\n/);
    }
    await kman.stop();
  }
});

test("a kman that runs with no dashboard is not started a second time", async (t) => {
  const home = install(t, "v0.4.0.db");
  fs.appendFileSync(yaml(home), "dashboard: false\n");
  const kman = serve(t, home);
  const address = await kman.address("admin");
  fs.writeFileSync(yaml(home), fs.readFileSync(yaml(home), "utf8").replace(/^admin_listen: .*$/m, `admin_listen: ${address}`));
  for (const file of [exe, ...(go ? [go] : [])]) {
    assert.deepEqual(await run(file, ["--config-dir", home.config], { env: cleanEnv(home.env) }), { code: 1, stdout: "", stderr: "kman: server is already running with the dashboard disabled\n" });
  }
});

test("another server on the dashboard's port is not taken for kman", async (t) => {
  const answers = [
    [404, {}, "{}"],
    [200, {}, `{"needs_setup":true}`],
    [200, { "X-Frame-Options": "DENY" }, "<html>"],
    [200, { "X-Frame-Options": "DENY" }, `{"needs_setup":"yes"}`],
  ] as const;
  let asked = 0;
  const other = http.createServer((_, res) => {
    const [status, headers, body] = answers[asked++ >> 1];
    res.writeHead(status, headers).end(body);
  });
  t.after(() => other.close().closeAllConnections());
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  const { port } = other.address() as net.AddressInfo;
  const home = install(t, "v0.4.0.db");
  fs.writeFileSync(yaml(home), fs.readFileSync(yaml(home), "utf8").replace(/^admin_listen: .*$/m, `admin_listen: 127.0.0.1:${port}`));
  for (let i = 0; i < answers.length; i++) {
    for (const file of [exe, go ?? exe]) {
      const { code, stdout, stderr } = await run(file, ["--config-dir", home.config], { env: cleanEnv(home.env) });
      assert.deepEqual([code, stdout], [1, ""]);
      assert.match(stderr, /\nkman: admin listener on 127\.0\.0\.1:\d+: listen tcp 127\.0\.0\.1:\d+: bind: /, file);
    }
  }
  assert.equal(asked, 2 * answers.length);
});
