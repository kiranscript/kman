// /usr/bin/kman of the Linux packages, built here to start the kman under test. server/testing/unit runs the real one
// under systemd.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const server = path.join(import.meta.dirname, "..");
const kman = path.join(server, "build", "kman");
const skip = process.platform !== "linux" && "the packages are for Linux";
let dir: string;
const file = (name: string) => path.join(dir, name);
const launch = (program: string, ...args: string[]) => spawnSync(program, args, { encoding: "utf8" });

before(() => {
  if (skip) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "launcher-"));
  const cc = (...args: string[]) => execFileSync("cc", ["-Wall", "-Wextra", "-Werror", ...args], { stdio: "inherit" });
  const launcher = (name: string, starts: string) => cc("-static", `-DKMAN="${starts}"`, "-o", file(name), path.join(server, "..", "packaging", "node", "launcher.c"));
  launcher("kman", kman);
  launcher("show", file("arguments"));
  launcher("lost", "/no/such/kman");
  cc("-o", file("mdwe"), path.join(server, "testing", "unit", "mdwe.c"));
  fs.writeFileSync(file("arguments"), `#!/bin/sh\nfor arg; do echo "$arg"; done\n`, { mode: 0o755 });
});
after(() => {
  if (dir) fs.rmSync(dir, { recursive: true });
});

test("kman starts where memory it wrote can't be run", { skip }, () => {
  assert.notEqual(launch(file("mdwe"), kman, "version").status, 0, "Node starts there by itself, so this shows nothing");
  const { stdout } = launch(kman, "version");
  assert.match(stdout, /^kman v/);
  for (const { status, stdout: printed } of [launch(file("mdwe"), file("kman"), "version"), launch(file("kman"), "version")]) assert.deepEqual([status, printed], [0, stdout]);
});

test("safe mode is asked for only there, and never twice", { skip }, () => {
  const shown = (program: string, ...args: string[]) => launch(program, ...args).stdout.trimEnd().split("\n");
  assert.deepEqual(shown(file("show"), "serve", "--config-dir", "a b"), ["serve", "--config-dir", "a b"]);
  assert.deepEqual(shown(file("mdwe"), file("show"), "serve", "--config-dir", "a b"), ["--node-options=--jitless", "serve", "--config-dir", "a b"]);
  assert.deepEqual(shown(file("mdwe"), file("show")), ["--node-options=--jitless"]);
  assert.deepEqual(shown(file("mdwe"), file("show"), "--node-options=--jitless", "serve"), ["--node-options=--jitless", "serve"]);
});

test("a missing kman is named", { skip }, () => {
  const { status, stderr } = launch(file("lost"), "version");
  assert.deepEqual([status, stderr], [1, "kman: start /no/such/kman: No such file or directory\n"]);
});
