import type { Env } from "./sys.ts";

// Starts kman again, in the same process, without the variables that Node itself obeys: they would log the headers of
// requests, turn off the check of certificates or write files. What could load code through one is off in build.mjs,
// because this comes too late for it. Returns when there is none.
export function ignoreRuntimeOptions(env: Env): void {
  const kept = Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith("NODE_"));
  if (kept.length === Object.keys(env).length) return;
  if (process.platform === "win32") {
    // Windows can't replace a process. This one is read later, and the rest have had their effect.
    delete process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
    return;
  }
  const safeMode = process.execArgv.includes("--jitless") ? ["--node-options=--jitless"] : [];
  process.execve!(process.execPath, [process.argv0, ...safeMode, ...process.argv.slice(2)], Object.fromEntries(kept) as Record<string, string>);
}
