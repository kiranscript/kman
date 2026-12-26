import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tempDir } from "../../testing/files.ts";
import { defaultDirs, isInside, resolveConfigDir } from "./paths.ts";

test("each system has its own default directories", () => {
  const ana = { HOME: "/home/ana" };
  const usual = { config: "/home/ana/.config/kman", data: "/home/ana/.local/share/kman" };
  assert.deepEqual(defaultDirs(ana, "linux"), usual);
  assert.deepEqual(defaultDirs(ana, "darwin"), usual);
  assert.deepEqual(defaultDirs({ ...ana, XDG_CONFIG_HOME: "/cfg", XDG_DATA_HOME: "/data" }, "linux"), { config: "/cfg/kman", data: "/data/kman" });
  assert.deepEqual(defaultDirs({ ...ana, XDG_CONFIG_HOME: "cfg" }, "linux"), usual);
  assert.deepEqual(defaultDirs({ APPDATA: "C:\\R", LOCALAPPDATA: "C:\\L" }, "win32"), { config: "C:\\R\\kman", data: "C:\\L\\kman" });
  assert.throws(() => defaultDirs({}, "linux"), { message: "$HOME is not set: pass --config-dir and --data-dir" });
  assert.throws(() => defaultDirs({}, "win32"), /--config-dir/);
});

test("the config directory is the one asked for, the system's, or systemd's", () => {
  assert.equal(resolveConfigDir("here", { HOME: "/home/ana" }), "here");
  assert.equal(resolveConfigDir("", { CONFIGURATION_DIRECTORY: "/etc/kman" }), "/etc/kman");
  assert.throws(() => resolveConfigDir("", {}), /is not set/);
});

test("a file is inside a directory wherever its path or its links lead", (t) => {
  const root = tempDir(t);
  const data = path.join(root, "data");
  fs.mkdirSync(data);
  const cases: [string, boolean][] = [
    [data, true],
    [path.join(data, "master.key"), true],
    [path.join(data, "..name"), true],
    [path.join(data, "sub", "not-yet", "master.key"), true],
    [path.join(data, "..", "data", "master.key"), true],
    [path.join(root, "data2", "master.key"), false],
    [path.join(root, "master.key"), false],
    [root, false],
  ];
  if (process.platform !== "win32") {
    fs.writeFileSync(path.join(data, "real.key"), "");
    fs.symlinkSync(path.join(data, "real.key"), path.join(root, "link.key"));
    fs.symlinkSync(data, path.join(root, "link"));
    fs.symlinkSync(path.join(root, "outside.key"), path.join(data, "outward.key"));
    fs.writeFileSync(path.join(root, "outside.key"), "");
    cases.push([path.join(root, "link.key"), true], [path.join(root, "link", "new", "key"), true], [path.join(data, "outward.key"), false]);
  }
  for (const [file, want] of cases) assert.equal(isInside(data, file), want, file);
});
