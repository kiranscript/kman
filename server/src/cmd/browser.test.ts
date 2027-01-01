import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir, write } from "../../testing/files.ts";
import { desktop, forwardingPage, showDashboard, type Desktop } from "./browser.ts";

const url = "http://kman.localhost:8081/ui/setup/a-b_c";
const now = Date.UTC(2026, 11, 26, 12);

// A person at a Linux desktop, whose browser only notes what it is to open.
async function shown(configDir: string, changes: Partial<Desktop> = {}, { noOpen = false, to = url, port = "8081" } = {}) {
  const [opened, said]: [string[], { out: string; err: string }] = [[], { out: "", err: "" }];
  const desktop: Desktop = {
    platform: "linux",
    env: { DISPLAY: ":0" },
    interactive: true,
    wsl: false,
    open: async (file) => void opened.push(file),
    oldMacOS: () => false,
    ...changes,
  };
  const sys = { stdout: { write: (s: string | Uint8Array) => void (said.out += String(s)) }, stderr: { write: (s: string | Uint8Array) => void (said.err += String(s)) }, now: () => now, desktop };
  await showDashboard({ url: to, port, configDir }, noOpen, sys);
  return { opened, ...said };
}

test("the browser is opened on a page that leads to the dashboard and that only this user can read", async (t) => {
  const dir = tempDir(t);
  const { opened, out, err } = await shown(dir);
  assert.deepEqual([out, err, opened.length], [`Opened dashboard: ${url}\n`, "", 1]);
  assert.equal(path.dirname(opened[0]), path.join(dir, "dashboard-login"));
  const page = fs.readFileSync(opened[0], "utf8");
  assert.ok(page.includes(`content="0; url=${url}"`) && page.includes(`<a href="${url}">`), page);
  if (process.platform !== "win32") assert.deepEqual([opened[0], path.dirname(opened[0])].map((file) => fs.statSync(file).mode & 0o777), [0o600, 0o700]);
});

test("nobody's browser is opened where there is none to see, and the address is printed", async (t) => {
  const dir = tempDir(t);
  const cases: [Partial<Desktop>, boolean][] = [
    [{}, true],
    [{ interactive: false }, false],
    [{ env: {} }, false],
    [{ wsl: true }, false],
    [{ env: { DISPLAY: ":0", SSH_TTY: "/dev/pts/0" } }, false],
    [{ platform: "darwin", env: { SSH_CONNECTION: "a b" } }, false],
  ];
  for (const [changes, noOpen] of cases) {
    const { opened, out, err } = await shown(dir, changes, { noOpen });
    assert.deepEqual(opened, []);
    assert.ok(out.startsWith(`${url}\n`), out);
    assert.equal(out.includes("ssh -o ExitOnForwardFailure=yes"), Boolean(changes.env?.["SSH_TTY"] || changes.env?.["SSH_CONNECTION"]));
    assert.equal(err.startsWith("Under WSL, "), changes.wsl === true);
  }
  assert.ok(!fs.existsSync(path.join(dir, "dashboard-login")), "it made a page nobody opened");
});

test("a browser that does not open leaves no page behind, and the address is printed", async (t) => {
  const dir = tempDir(t);
  const { out } = await shown(dir, { open: () => Promise.reject(new Error("no")) });
  assert.equal(out, `${url}\n`);
  assert.deepEqual(fs.readdirSync(path.join(dir, "dashboard-login")), []);
});

test("an old macOS is told that its Safari can't open the address", async (t) => {
  const { opened, err } = await shown(tempDir(t), { platform: "darwin", env: {}, oldMacOS: () => true });
  assert.equal(opened.length, 1);
  assert.equal(err, "Safari before macOS 26 cannot open kman.localhost. Use another browser or set dashboard.url to a localhost origin, such as http://localhost:8081.\n");
});

test("a tunnel leads from the port in the address to the listener's", async (t) => {
  const { out } = await shown(tempDir(t), { env: { SSH_TTY: "x" } }, { to: "https://kman.example/ui/", port: "8443" });
  assert.match(out, / -L 127\.0\.0\.1:443:127\.0\.0\.1:8443 -L "\[::1\]:443:127\.0\.0\.1:8443" user@host\n/);
});

test("pages a minute old are removed, and nothing else is", (t) => {
  const dir = tempDir(t);
  const kept = write(dir, "kman.yaml", "keep");
  const old = forwardingPage(dir, url, now, process.platform);
  const other = write(path.dirname(old), "notes.html", "keep");
  const young = forwardingPage(dir, url, now, process.platform);
  for (const [file, age] of [[old, 60], [other, 600], [young, 59]] as const) fs.utimesSync(file, now / 1000 - age, now / 1000 - age);
  const page = forwardingPage(dir, "http://x/?a=1&b=\"<'+>", now, process.platform);
  assert.deepEqual([kept, old, other, young, page].map((file) => fs.existsSync(file)), [true, false, true, true, true]);
  assert.ok(fs.readFileSync(page, "utf8").includes(`url=http://x/?a=1&#38;b=&#34;&#60;&#39;&#43;&#62;"`));
});

test("a page is not written through a link in place of its folder", { skip: process.platform === "win32" && "Windows lets few users make a link" }, (t) => {
  const [dir, elsewhere] = [tempDir(t), tempDir(t)];
  fs.symlinkSync(elsewhere, path.join(dir, "dashboard-login"));
  assert.throws(() => forwardingPage(dir, url, now, process.platform), /dashboard-login is not a directory$/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test("desktop detects WSL without reading /proc/sys/kernel/osrelease", () => {
  assert.equal(desktop({ WSL_DISTRO_NAME: "Ubuntu" }, false).wsl, true);
  assert.equal(desktop({}, false).platform, process.platform);
});
