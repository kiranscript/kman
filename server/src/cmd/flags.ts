// A command's flags, read the way Go's flag package reads them, so that every command line keeps its meaning, its
// messages and its exit code: -name and --name are the same, a switch takes a value only after "=", and the first
// argument that is not a flag ends them.
import { quote } from "./text.ts";

export type Switch = { name: string; usage: string };

export type Parsed<Name extends string> =
  | { ok: true; flags: Record<Name, boolean>; rest: string[] }
  // message is what to print before the usage. A request for help has none, and is not an error.
  | { ok: false; code: 0 | 1; message: string };

const truths = new Map([
  ...["1", "t", "T", "true", "TRUE", "True"].map((s) => [s, true] as const),
  ...["0", "f", "F", "false", "FALSE", "False"].map((s) => [s, false] as const),
]);

export function parseFlags<Name extends string>(switches: readonly (Switch & { name: Name })[], args: string[]): Parsed<Name> {
  const flags = Object.fromEntries(switches.map((s) => [s.name, false])) as Record<Name, boolean>;
  const bad = (message: string): Parsed<Name> => ({ ok: false, code: 1, message: `${message}\n` });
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
    const known = switches.find((s) => s.name === name);
    if (!known) return name === "h" || name === "help" ? { ok: false, code: 0, message: "" } : bad(`flag provided but not defined: -${name}`);
    const value = eq < 0 ? "true" : body.slice(eq + 1);
    const on = truths.get(value);
    if (on === undefined) return bad(`invalid boolean value ${quote(value)} for -${name}: parse error`);
    flags[known.name] = on;
  }
  return { ok: true, flags, rest: args.slice(i) };
}

// The list of flags a command's usage ends with.
export function describeFlags(switches: readonly Switch[]): string {
  return switches.map((s) => `  -${s.name}\n    \t${s.usage}\n`).join("");
}
