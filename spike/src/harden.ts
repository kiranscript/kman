// Core dumps and ptrace, off before any secret is read. The built-in FFI needs executable
// memory, which safe mode does not have, so there a small native add-on makes the same calls.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

export const safeMode = process.execArgv.includes("--jitless");

export function harden(): string {
  if (process.platform === "win32") return "nothing to do on Windows";
  if (safeMode) {
    const beside = path.join(path.dirname(process.execPath), "kman-harden.node");
    const file = [beside, "/usr/lib/kman/kman-harden.node"].find((f) => fs.existsSync(f));
    if (!file) throw new Error("safe mode needs kman-harden.node, installed beside kman or in /usr/lib/kman");
    const m = { exports: {} as { harden(): number } };
    process.dlopen(m, file);
    const code = m.exports.harden();
    if (code !== 0) throw new Error("hardening failed: " + code);
    return "by the add-on";
  }
  const { dlopen } = createRequire(process.execPath)("node:ffi") as any;
  const linux = process.platform === "linux";
  const signatures: Record<string, unknown> = { setrlimit: { arguments: ["i32", "buffer"], return: "i32" } };
  if (linux) signatures.prctl = { arguments: ["i32", "u64", "u64", "u64", "u64"], return: "i32" };
  const { functions: f } = dlopen(linux ? "libc.so.6" : "/usr/lib/libSystem.B.dylib", signatures);
  if (linux && f.prctl(4, 0n, 0n, 0n, 0n) !== 0) throw new Error("PR_SET_DUMPABLE failed");
  if (f.setrlimit(4, Buffer.alloc(16)) !== 0) throw new Error("RLIMIT_CORE failed"); // RLIMIT_CORE is 4 on both
  return "by ffi";
}
