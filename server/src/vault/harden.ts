// Turns off core dumps, and on Linux also ptrace and reads of /proc/<pid>/mem by the same user, for the whole process.
// It must run before any secret is read.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

type FFI = {
  dlopen(library: string, signatures: Record<string, { arguments: string[]; return: string }>): {
    functions: { setrlimit(resource: number, limit: Uint8Array): number; prctl(option: number, ...args: bigint[]): number };
  };
};

const PR_SET_DUMPABLE = 4;
const RLIMIT_CORE = 4; // on Linux and macOS

// The package keeps the add-on here, where the service can't write.
const packaged = "/usr/lib/kman/kman-harden.node";

// Throws when any of it fails: kman must not go on to read a secret then.
export function harden(): void {
  if (process.platform === "win32") return; // Windows has neither, and Node writes no crash dump there
  const failed = process.execArgv.includes("--jitless") ? byAddOn() : byFFI();
  if (failed !== "") throw new Error(`${failed} failed`);
}

function byFFI(): string {
  const linux = process.platform === "linux";
  // A bundle finds this module only by asking at run time.
  const ffi = createRequire(process.execPath)("node:ffi") as FFI;
  const { functions } = ffi.dlopen(linux ? "libc.so.6" : "/usr/lib/libSystem.B.dylib", {
    setrlimit: { arguments: ["i32", "buffer"], return: "i32" },
    ...(linux && { prctl: { arguments: ["i32", "u64", "u64", "u64", "u64"], return: "i32" } }),
  });
  if (linux && functions.prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0) return "prctl";
  return functions.setrlimit(RLIMIT_CORE, new Uint8Array(16)) === 0 ? "" : "setrlimit"; // a soft and a hard limit of 0
}

// FFI needs memory it can both write and run, which safe mode is there to do without.
function byAddOn(): string {
  const beside = path.join(path.dirname(process.execPath), "kman-harden.node");
  const file = [beside, packaged].find((f) => fs.existsSync(f));
  if (!file) throw new Error(`safe mode needs kman-harden.node, beside kman or at ${packaged}`);
  const addOn = { exports: {} as { harden(): string } };
  process.dlopen(addOn, file);
  return addOn.exports.harden();
}
