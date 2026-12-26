import { describeFlags, parseFlags } from "./flags.ts";
import type { Sys } from "./sys.ts";

const flags = [
  { name: "config-dir", takes: "string", usage: "refused: the demo makes an install of its own" },
  { name: "no-open", usage: "print the dashboard URL instead of opening a browser" },
  { name: "print-link", usage: "print the dashboard link and SSH tunnel commands instead of opening a browser" },
] as const;

// Only its help and its flags are here yet. The demo comes with #319.
export function demo(args: string[], { stderr }: Pick<Sys, "stderr">): number {
  const parsed = parseFlags(flags, args);
  if (!parsed.ok) stderr.write(`${parsed.message}Usage of demo:\n${describeFlags(flags)}`);
  else if (parsed.rest.length > 0) stderr.write("usage: kman demo [--no-open] [--print-link]\n");
  else stderr.write("kman demo: not in the Node build yet\n");
  return 1;
}
