// A command's flags, read the way Go's flag package reads them, so that every command line keeps its meaning, its
// messages and its exit code: -name and --name are the same, a switch takes a value only after "=", and the first
// argument that is not a flag ends them.
import { quote } from "../token/text.ts";
import type { Output } from "./sys.ts";

// A switch, unless it takes text. Its value is empty, or otherwise, until it is given.
export type Flag = { name: string; usage: string; takes?: "string"; otherwise?: string };

type Values<Flags extends readonly Flag[]> = { [F in Flags[number] as F["name"]]: F extends { takes: "string" } ? string : boolean };

export type Parsed<Flags extends readonly Flag[]> =
  | { ok: true; flags: Values<Flags>; rest: string[] }
  // message is what to print before the usage. A request for help has none, and is not an error.
  | { ok: false; code: 0 | 1; message: string };

const truths = new Map([
  ...["1", "t", "T", "true", "TRUE", "True"].map((s) => [s, true] as const),
  ...["0", "f", "F", "false", "FALSE", "False"].map((s) => [s, false] as const),
]);

export function parseFlags<const Flags extends readonly Flag[]>(known: Flags, args: string[]): Parsed<Flags> {
  const flags: Record<string, string | boolean> = Object.fromEntries(known.map((f) => [f.name, f.takes ? (f.otherwise ?? "") : false]));
  const bad = (message: string) => ({ ok: false, code: 1, message: `${message}\n` }) as const;
  let i = 0;
  for (; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-") || arg === "-") break;
    if (arg === "--") {
      i++;
      break;
    }
    const body = arg.slice(arg.startsWith("--") ? 2 : 1);
    if (body.startsWith("-") || body.startsWith("=")) return bad(`bad flag syntax: ${arg}`);
    const eq = body.indexOf("=");
    const name = eq < 0 ? body : body.slice(0, eq);
    const flag = known.find((f) => f.name === name);
    if (!flag) return name === "h" || name === "help" ? { ok: false, code: 0, message: "" } : bad(`flag provided but not defined: -${name}`);
    if (flag.takes) {
      if (eq < 0 && i + 1 === args.length) return bad(`flag needs an argument: -${name}`);
      flags[name] = eq < 0 ? args[++i] : body.slice(eq + 1);
      continue;
    }
    const value = eq < 0 ? "true" : body.slice(eq + 1);
    const on = truths.get(value);
    if (on === undefined) return bad(`invalid boolean value ${quote(value)} for -${name}: parse error`);
    flags[name] = on;
  }
  return { ok: true, flags: flags as Values<Flags>, rest: args.slice(i) };
}

// The list of flags a command's usage ends with.
export function describeFlags(flags: readonly Flag[]): string {
  return flags.map((f) => `  -${f.name}${f.takes ? ` ${f.takes}` : ""}\n    \t${f.usage}${f.otherwise ? ` (default ${quote(f.otherwise)})` : ""}\n`).join("");
}

export type Command<Flags extends readonly Flag[]> = {
  usage: string;
  summary: string; // empty for a command whose help has no such line
  flags: Flags; // in order of name
  helpOnArguments?: boolean; // an argument it doesn't take is answered with the whole help, not only the usage
};

// Reads the flags of a command that takes no arguments, and prints what a wrong or a --help needs.
export function parseCommand<const Flags extends readonly Flag[]>(
  { usage, summary, flags: known, helpOnArguments = false }: Command<Flags>,
  args: string[],
  stderr: Output,
): Extract<Parsed<Flags>, { ok: true }> | { ok: false; code: 0 | 1 } {
  const parsed = parseFlags(known, args);
  if (parsed.ok && parsed.rest.length === 0) return parsed;
  const help = `usage: kman ${usage}\n${summary && `${summary}\n`}${describeFlags(known)}`;
  stderr.write(parsed.ok ? (helpOnArguments ? help : `usage: kman ${usage}\n`) : parsed.message + help);
  return { ok: false, code: parsed.ok ? 1 : parsed.code };
}
