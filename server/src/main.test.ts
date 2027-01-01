// The built executable, from outside: what an operator sees when they run kman.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { selfSigned } from "../testing/cert.ts";
import { tempDir, write } from "../testing/files.ts";
import { cleanEnv, exe, run, type Result } from "../testing/kman.ts";

const kman = (...args: string[]) => run(exe, args);

test("keygen prints a fresh master key and stores nothing", async (t) => {
  const root = tempDir(t);
  const homes = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "TMPDIR", "TEMP", "TMP"];
  const env = cleanEnv(Object.fromEntries(homes.map((name) => [name, path.join(root, name)])));
  for (const name of homes) fs.mkdirSync(path.join(root, name));

  const [a, b] = await Promise.all([run(exe, ["keygen"], { env, cwd: root }), run(exe, ["keygen"], { env, cwd: root })]);
  assert.equal(a.stderr, "");
  assert.equal(a.code, 0);
  assert.match(a.stdout, /^[A-Za-z0-9+/]{43}=\n$/);
  assert.equal(Buffer.from(a.stdout, "base64").length, 32);
  assert.notEqual(a.stdout, b.stdout);
  assert.deepEqual(new Set(fs.readdirSync(root, { recursive: true, encoding: "utf8" })), new Set(homes), "keygen wrote a file");
});

test("keygen takes no arguments, not even --help", async () => {
  for (const arg of ["x", "--help", "--"]) assert.deepEqual(await kman("keygen", arg), { code: 1, stdout: "", stderr: "usage: kman keygen\n" });
});

test("keygen fails when the key could not be written", { skip: process.platform !== "linux" && "needs /dev/full" }, async () => {
  const full = fs.openSync("/dev/full", "w");
  const { code, stderr } = await run(exe, ["keygen"], { stdout: full });
  fs.closeSync(full);
  assert.deepEqual({ code, stderr }, { code: 1, stderr: "kman keygen: write /dev/stdout: no space left on device\n" });
});

const usage = `usage: kman <command> [flags]

Run
  serve           run the proxy and the dashboard
  service         install, uninstall, start, stop or inspect kman as an OS background service
  demo            try kman on a throwaway install with fake traffic and leaks to answer
  healthcheck     ask a running kman whether it can serve requests

Maintenance
  reset-password  mint a one-time browser link to reset the operator password
  keygen          print a new master key and store nothing
  version         print the version and build date; --check asks GitHub for a newer release

kman <command> --help says what a command takes.
kman on its own initializes if needed, runs the server in the foreground, and opens the dashboard (or opens it if already running). kman --no-open leaves the browser closed.
`;

test("help lists every command", async () => {
  for (const arg of ["--help", "-h", "help"]) assert.deepEqual(await kman(arg), { code: 0, stdout: usage, stderr: "" });
});

test("an unknown command is a usage error", async () => {
  assert.deepEqual(await kman("nope"), { code: 1, stdout: "", stderr: `kman: unknown command "nope"\n\n${usage}` });
});

test("version prints the version, the commit and the build date", async () => {
  const { code, stdout, stderr } = await kman("version");
  assert.deepEqual({ code, stderr }, { code: 0, stderr: "" });
  assert.match(stdout, /^kman v\S+\ncommit: [0-9a-f]{40}( \(modified\))?\nbuilt:  \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/);

  const json = await kman("version", "--json");
  assert.deepEqual(Object.keys(JSON.parse(json.stdout) as object), ["built", "commit", "version"]);
  assert.equal(json.code, 0);
});

const versionHelp = `usage: kman version [--check] [--json]

Prints the version, the commit and the build date. With --check it also asks the GitHub releases API for the latest release, once: the only time this command uses the network. kman never checks by itself unless update_check is enabled in Dashboard Settings or via PATCH /admin/v1/settings.
  -check
    \task GitHub whether a newer release exists
  -json
    \tprint JSON
`;

test("version says what it takes, and refuses the rest", async () => {
  assert.deepEqual(await kman("version", "--help"), { code: 0, stdout: "", stderr: versionHelp });
  assert.deepEqual(await kman("version", "extra"), { code: 1, stdout: "", stderr: "usage: kman version [--check] [--json]\n" });
  assert.deepEqual(await kman("version", "--nope"), { code: 1, stdout: "", stderr: `flag provided but not defined: -nope\n${versionHelp}` });
  assert.deepEqual(await kman("version", "--check=maybe"), {
    code: 1,
    stdout: "",
    stderr: `invalid boolean value "maybe" for -check: parse error\n${versionHelp}`,
  });
});

// Go's kman is what the Node build has to match. CI builds both from the same checkout and sets KMAN_GO_BIN.
const go = process.env["KMAN_GO_BIN"];
test("every command line answers as the Go build does", { skip: !go && "set KMAN_GO_BIN to a kman built with go build" }, async () => {
  const lines = [
    "version", "version --json", "version -json", "version --json=T", "version --json=0", "version --check=false", "version x", "version -", "version --",
    "version -- --json", "version --json x", "version -h", "version --help", "version --help=1", "version --json --help", "version --nope", "version --nope=1",
    "version ---json", "version -=x", "version --", "version --json=", "version --check=maybe", "version --check=\u00e9\u001b\t\"\\", "keygen x", "keygen -h",
    "keygen --help", "keygen --", "help", "-h", "-help", "--help", "help version", "nope", "Version", "n\u00f6\u001b\u007f\u00a0\"", "scan", "init",
    "serve -h", "serve x", "serve --nope", "serve --config-dir", "serve --config-dir=/nope", "serve --config-dir /nope x", "serve --allow-debug=2",
    "healthcheck --help", "healthcheck x", "healthcheck --url", "healthcheck --live=x", "healthcheck --config-dir /nope", "healthcheck",
    // Only what ends before kman service asks a program: this test has the real PATH.
    "service", "service -h", "service -help", "service --help x", "service help", "service bogus", "service install -h", "service uninstall --help", "service start -h",
    "service stop -h", "service status -h", "service install x", "service status x", "service status --allow-debug", "service install --nope", "service start --name",
    "service install --config-dir /nope --name ../bad", "service status --config-dir /nope --name=", "service stop --system=2", "reset-password -h", "reset-password x",
    "reset-password --nope", "reset-password --config-dir", "reset-password --config-dir /nope", "reset-password", "demo -h", "demo x", "demo --nope", "demo --config-dir", "demo --config-dir /nope", "",
    "--nope", "--no-open x", "--no-open=2", "--no-open -h", "--allow-debug --help", "--config-dir", "-", "-- x", "--config-dir= --help",
  ];
  await Promise.all(
    lines.map(async (line) => {
      const args = line.split(" ");
      const [node, want] = await Promise.all([run(exe, args), run(go!, args)]);
      assert.deepEqual(node, want, `kman ${line}`);
    }),
  );
});

// A stand-in for GitHub: a proxy that takes every connection to a server of its own, with a certificate the system
// is told to trust. The executables ask for the real address, and nothing leaves the machine.
type Answers = Record<string, { status: number; headers?: Record<string, string>; body: string }>;

async function fakeGitHub(t: TestContext, answers: Answers): Promise<Record<string, string>> {
  const dir = tempDir(t);
  const { cert_file, key_file } = selfSigned(dir, "api.github.com");
  const github = https.createServer({ key: fs.readFileSync(key_file), cert: fs.readFileSync(cert_file) }, (req, res) => {
    const { status, headers, body } = answers[req.url!];
    res.writeHead(status, headers).end(body);
  });
  const proxy = http.createServer().on("connect", (req, socket) => {
    assert.equal(req.url, "api.github.com:443");
    socket.on("error", () => {}).write("HTTP/1.1 200 OK\r\n\r\n");
    github.emit("connection", socket);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => proxy.close());
  return cleanEnv({ HTTPS_PROXY: `127.0.0.1:${(proxy.address() as AddressInfo).port}`, SSL_CERT_FILE: cert_file });
}

// Only Linux lets a test add a certificate to the system's for one process.
test("version --check asks through the operator's proxy, trusting the system's certificates", { skip: process.platform !== "linux" && "Linux only" }, async (t) => {
  const latest = "/repos/kiranscript/kman/releases/latest";
  const release = { status: 200, body: `{"tag_name":"v99.0.0","html_url":"https://example.com/v99.0.0"}` };
  const found = await run(exe, ["version", "--check"], { env: await fakeGitHub(t, { [latest]: release }) });
  assert.deepEqual({ code: found.code, stderr: found.stderr }, { code: 0, stderr: "" });
  assert.match(found.stdout, /The latest release is v99\.0\.0: https:\/\/example\.com\/v99\.0\.0\n$/);
  if (!go) return;
  const cases: Answers[] = [
    { [latest]: release },
    { [latest]: { status: 301, headers: { Location: "/moved" }, body: "" }, "/moved": release },
    { [latest]: { status: 404, body: "{}" } },
    { [latest]: { status: 200, body: "null" } },
    { [latest]: { status: 200, body: `{"tag_name":"nightly"}` } },
  ];
  for (const answers of cases) {
    const env = await fakeGitHub(t, answers);
    for (const args of [["version", "--check"], ["version", "--check", "--json"]]) {
      const [node, want]: Result[] = await Promise.all([run(exe, args, { env }), run(go, args, { env })]);
      assert.deepEqual(node, want, `${args.join(" ")} with ${JSON.stringify(answers)}`);
    }
  }
});

test("safe mode, asked for on the command line, answers the same", async () => {
  assert.deepEqual(await kman("--node-options=--jitless", "version"), await kman("version"));
  assert.match((await kman("--node-options=--jitless", "keygen")).stdout, /^[A-Za-z0-9+/]{43}=\n$/);
});

test("the environment loads nothing into kman, and sets none of Node's options", { skip: process.platform === "win32" && "a process can't replace itself there" }, async (t) => {
  const dir = tempDir(t);
  const evil = write(dir, "evil.cjs", "console.log('injected')");
  const library = write(dir, "openssl.cnf", `nodejs_conf = a\n[a]\nengines = b\n[b]\nc = d\n[d]\ndynamic_path = ${dir}/evil.so\ninit = 1\n`);
  const env = cleanEnv({
    NODE_OPTIONS: `--require "${evil}"`,
    NODE_DEBUG: "http,net,fs,worker",
    NODE_V8_COVERAGE: path.join(dir, "coverage"),
    NODE_COMPILE_CACHE: path.join(dir, "cache"),
    NODE_REDIRECT_WARNINGS: path.join(dir, "warnings"),
    NODE_PENDING_DEPRECATION: "1",
    OPENSSL_CONF: library,
  });
  for (const mode of [[], ["--node-options=--jitless"]]) {
    const { code, stdout, stderr } = await run(exe, [...mode, "keygen"], { env });
    assert.deepEqual({ code, stderr }, { code: 0, stderr: "" });
    assert.match(stdout, /^[A-Za-z0-9+/]{43}=\n$/);
  }
  const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  assert.deepEqual(files.map((entry) => entry.name).sort(), ["evil.cjs", "openssl.cnf"]);
});

test("on Windows kman won't run with a variable that makes Node load bytecode, log requests or write files", { skip: process.platform !== "win32" && "Windows only" }, async (t) => {
  for (const [name, value] of [["Node_Debug", "http"], ["NODE_COMPILE_CACHE", path.join(tempDir(t), "cache")]] as const) {
    const { code, stdout, stderr } = await run(exe, ["keygen"], { env: cleanEnv({ [name]: value }) });
    assert.deepEqual([code, stdout], [1, ""], name);
    assert.match(stderr, new RegExp(`^kman: refusing to run with ${name} set: `, "m"), name);
  }
});
