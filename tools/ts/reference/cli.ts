// The CLI reference, docs/cli.md, made from the help each command prints, so that it can't say what kman does not.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Command = {
  name: string;
  summary: string; // what it does, starting in lower case and without the full stop
  help: string;
  subcommands: { name: string; help: string }[]; // empty for a command that has none
};

// The commands, in the page's order. Their help comes from kman itself; #318 takes the names and summaries from there too.
export const summaries: [name: string, summary: string][] = [
  ["serve", "run the proxy and the dashboard"],
  ["service", "install, uninstall, start, stop or inspect kman as an OS background service"],
  ["healthcheck", "ask a running kman whether it can serve requests; exits 0 when ready, for a container HEALTHCHECK or a monitor"],
  ["reset-password", "mint a one-time browser link to reset the operator password"],
  ["demo", "try kman on a throwaway install with a mock upstream and fake data, which a week of traffic has already filled with leaks to answer"],
  ["keygen", "print a new master key and store nothing"],
  ["version", "print the version, the commit and the build date; --check asks GitHub for a newer release"],
];

// The commands as the kman executable at bin prints them.
export function commandsOf(bin: string): Command[] {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "kman-reference-"));
  try {
    const help = (...args: string[]): string => {
      const { stdout, stderr, error } = spawnSync(bin, [...args, "-h"], { encoding: "utf8", env: { HOME: home, USERPROFILE: home, APPDATA: home }, timeout: 30_000 });
      if (error) throw error;
      const text = (stdout + stderr).replaceAll("\r\n", "\n");
      if (text === "") throw new Error(`kman ${args.join(" ")} -h printed nothing`);
      // Go's flag package heads the help of a command that has none of its own "Usage of demo:".
      return text.replace(`Usage of ${args[0]}:`, `usage: kman ${args[0]} [flags]`);
    };
    return summaries.map(([name, summary]) => {
      const text = help(name);
      const names = /^usage: kman \S+ <([a-z|-]+)>/.exec(text)?.[1].split("|") ?? [];
      return { name, summary, help: text, subcommands: names.map((sub) => ({ name: sub, help: help(name, sub) })) };
    });
  } finally {
    fs.rmSync(home, { recursive: true });
  }
}

export function cliReference(commands: Command[]): string {
  const block = (help: string): string => `\n\`\`\`\n${help}\`\`\`\n`;
  const rows = commands.map((c) => `| [\`kman ${c.name}\`](#kman-${c.name}) | ${c.summary} |\n`);
  const sections = commands.map((c) => {
    const what = c.summary[0].toUpperCase() + c.summary.slice(1);
    const help = c.subcommands.length === 0 ? block(c.help) : c.subcommands.map((sub) => `\n### \`kman ${c.name} ${sub.name}\`\n${block(sub.help)}`).join("");
    return `\n## \`kman ${c.name}\`\n\n${what}.\n${help}`;
  });
  return `# CLI reference

Generated from the help each command prints; do not edit by hand. Regenerate it with
\`go test ./cmd/kman -run CLIReferenceIsCurrent -update\`. CI fails when it is stale.

Running \`kman\` on its own initializes an install if needed, starts the server in the foreground, and opens the web dashboard (or opens the dashboard of an already-running local server). \`kman --no-open\` leaves the browser closed. Operational configuration and incident response live in the browser dashboard and the \`/admin/v1\` API.

| Command | What it does |
|---|---|
${rows.join("")}${sections.join("")}`;
}
