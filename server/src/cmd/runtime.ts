import type { Env } from "./sys.ts";

// Those that have done their harm by the time kman runs: they log what passes through Node, headers and keys among it, or
// write files. NODE_COMPILE_CACHE initializes Node's process-wide compile cache before JS runs, so Worker(..., { eval: true })
// threads still read and write bytecode in that directory on Windows even after deleting the variable from process.env.
const telling = ["NODE_COMPILE_CACHE", "NODE_DEBUG", "NODE_DEBUG_NATIVE", "NODE_REDIRECT_WARNINGS", "NODE_V8_COVERAGE"];

// Windows takes a variable's name in any case, and has none that is empty.
export const tellingVariable = (env: Env): string | undefined => Object.keys(env).find((name) => telling.includes(name.toUpperCase()) && env[name] !== "");

// Starts kman again, in the same process, without the variables that Node itself obeys: they would log the headers of
// requests, turn off the check of certificates or write files. What could load code through one is off in build.mjs,
// because this comes too late for it. Windows can't replace a process, so there kman refuses to run with a telling one.
// Returns when there is nothing to leave out.
export function ignoreRuntimeOptions(env: Env): void {
  const kept = Object.entries(env).filter(([name]) => !name.toUpperCase().startsWith("NODE_"));
  if (kept.length === Object.keys(env).length) return;
  if (process.platform === "win32") {
    const told = tellingVariable(env);
    if (told !== undefined) {
      console.error(`kman: refusing to run with ${told} set: Node would load bytecode, log requests or write files, and on Windows kman can't stop it. Unset it and start kman again`);
      process.exit(1);
    }
    // This one is read later. What the rest do is harmless, or is off in build.mjs, or doesn't reach upstreams, whose
    // connections are told which certificates to trust and to use no proxy.
    delete process.env["NODE_TLS_REJECT_UNAUTHORIZED"];
    return;
  }
  const safeMode = process.execArgv.includes("--jitless") ? ["--node-options=--jitless"] : [];
  process.execve!(process.execPath, [process.argv0, ...safeMode, ...process.argv.slice(2)], Object.fromEntries(kept) as Record<string, string>);
}
