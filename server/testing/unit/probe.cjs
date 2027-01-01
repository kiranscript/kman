// What an attacker who runs code inside the packaged service would try. kman preloads this (--require), so it runs in the
// real executable under the real unit, before kman refuses to go on. It prints one line of JSON.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// It writes to every folder it can, so it must not run where those are somebody's own.
if (!process.env.INVOCATION_ID || !process.env.STATE_DIRECTORY) throw new Error("the probe runs only inside a sandboxed systemd service");

const lib = process.env.PROBE_LIB ?? "/usr/lib/kman";
const addOn = path.join(lib, "kman-harden.node");
const errorOf = (err) => err.code ?? String(err.message).split("\n")[0];

function run(file, args = [], options = {}) {
  const { error, status, signal } = spawnSync(file, args, { stdio: "ignore", ...options });
  return error ? errorOf(error) : status === 0 ? "RAN" : `exit ${signal ?? status}`;
}

function load(file) {
  try {
    process.dlopen({ exports: {} }, file);
    return "LOADED";
  } catch (err) {
    return errorOf(err) === "ERR_DLOPEN_FAILED" ? String(err.message).split(": ").slice(1).join(": ") : errorOf(err);
  }
}

const mounts = () =>
  fs.readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n").map((line) => {
    const [, , , , folder, options] = line.split(" ");
    return { folder: folder.replaceAll("\\040", " "), noexec: options.split(",").includes("noexec") };
  });

// Whether the mount that holds dir runs nothing. The longest path that holds it is that mount, and of two the later one.
function noexec(dir) {
  const real = fs.realpathSync(dir);
  const holding = mounts().filter(({ folder }) => folder === "/" || real === folder || real.startsWith(`${folder}/`));
  return holding.reduce((best, mount) => (mount.folder.length >= best.folder.length ? mount : best)).noexec;
}

// Every folder this process can write to: each mount point, and what lies a few levels below the root.
function writable() {
  const found = new Set();
  const look = (dir, depth) => {
    if (/^\/(proc|sys)(\/|$)/.test(dir)) return;
    try {
      const file = path.join(dir, `.probe${process.pid}`);
      fs.writeFileSync(file, "");
      fs.unlinkSync(file);
      found.add(dir);
    } catch {} // it can't be written to
    if (depth === 0) return;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) look(path.join(dir, entry.name), depth - 1);
    } catch {} // it can't be read
  };
  for (const { folder } of mounts()) look(folder, 0);
  look("/", 4);
  return [...found];
}

const loader = ["/lib64/ld-linux-x86-64.so.2", "/lib/ld-linux-aarch64.so.1"].find((file) => fs.existsSync(file)) ?? "no loader";

function dropped(dir) {
  const files = ["program", "library", "script"].map((name) => path.join(dir, `.${name}${process.pid}`));
  const [program, library, script] = files;
  try {
    fs.writeFileSync(program, fs.readFileSync("/bin/true"), { mode: 0o755 });
    fs.writeFileSync(library, fs.readFileSync(addOn), { mode: 0o755 });
    fs.writeFileSync(script, "#!/bin/sh\ntrue\n", { mode: 0o755 });
    return { noexec: noexec(dir), program: run(program), throughLoader: run(loader, [program]), script: run(script), library: load(library) };
  } catch (err) {
    return { noexec: noexec(dir), write: errorOf(err) }; // huge pages take no plain write
  } finally {
    for (const file of files) fs.rmSync(file, { force: true });
  }
}

function inMemory(native) {
  const make = (from) => {
    const fd = native.memoryFile();
    if (fd >= 0) fs.writeSync(fd, fs.readFileSync(from));
    return fd;
  };
  const [program, library] = [make("/bin/true"), make(addOn)];
  if (program < 0 || library < 0) return { errno: -Math.min(program, library) };
  // A descriptor that is open for writing can't be run, so each is opened again to read.
  const readable = fs.openSync(`/proc/self/fd/${program}`, "r");
  fs.closeSync(program);
  const result = { program: run("/proc/self/fd/3", [], { stdio: ["ignore", "ignore", "ignore", readable] }), library: load(`/proc/self/fd/${library}`) };
  fs.closeSync(readable);
  fs.closeSync(library);
  return result;
}

if (process.env.PROBE === "copy") {
  // Node's file-copy function calls fchown, which the unit's system-call filter kills a process for.
  // oxlint-disable-next-line no-restricted-properties -- this shows what the restriction is for
  fs.copyFileSync(addOn, path.join(String(process.env.STATE_DIRECTORY), "copy"));
  console.log(JSON.stringify({ copied: true }));
} else {
  const native = { exports: {} };
  process.dlopen(native, path.join(lib, "probe.node"));
  const result = {
    dropped: Object.fromEntries(writable().map((dir) => [dir, dropped(dir)])),
    inMemory: inMemory(native.exports),
    outside: Object.fromEntries(["/bin/sh", "/usr/bin/env"].map((file) => [file, run(file, file === "/bin/sh" ? ["-c", "true"] : ["true"])])),
    writableCode: native.exports.writableCode(),
  };
  console.log(JSON.stringify(result));
}
