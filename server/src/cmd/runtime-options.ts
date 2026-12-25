// The options build.mjs gives to the Node inside kman. Run from source, kman has none to compare with.
declare const KMAN_NODE_OPTIONS: string[];

// Ends kman when it was started with an option of Node's other than safe mode's: one could open a debugger, load code or
// weaken TLS. It must run before any secret is read. Node has acted on the option by then, so a script it preloads has run.
export function refuseRuntimeOptions(execArgv: string[]): void {
  if (typeof KMAN_NODE_OPTIONS === "undefined") return;
  // Node puts what came on the command line after kman's own.
  const given = execArgv.slice(KMAN_NODE_OPTIONS.length);
  const refused = KMAN_NODE_OPTIONS.every((option, i) => execArgv[i] === option) ? given.find((option) => option !== "--jitless") : execArgv.join(" ");
  if (refused === undefined) return;
  console.error(`kman: refusing to run with the Node option ${refused}: the only one it takes is --node-options=--jitless, for safe mode`);
  process.exit(1);
}
