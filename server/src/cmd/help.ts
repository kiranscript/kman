// Every command, in the group a beginner would look for it in. brief is its line in kman --help. summary, where it says
// more, is what the command's own help and its page in docs/cli.md say.
type Known = { name: string; brief: string; summary?: string };

const groups: { title: string; commands: Known[] }[] = [
  {
    title: "Run",
    commands: [
      { name: "serve", brief: "run the proxy and the dashboard" },
      { name: "service", brief: "install, uninstall, start, stop or inspect kman as an OS background service" },
      {
        name: "demo",
        brief: "try kman on a throwaway install with fake traffic and leaks to answer",
        summary: "try kman on a throwaway install with a mock upstream and fake data, which a week of traffic has already filled with leaks to answer",
      },
      {
        name: "healthcheck",
        brief: "ask a running kman whether it can serve requests",
        summary: "ask a running kman whether it can serve requests; exits 0 when ready, for a container HEALTHCHECK or a monitor",
      },
    ],
  },
  {
    title: "Maintenance",
    commands: [
      { name: "reset-password", brief: "mint a one-time browser link to reset the operator password" },
      { name: "keygen", brief: "print a new master key and store nothing" },
      {
        name: "version",
        brief: "print the version and build date; --check asks GitHub for a newer release",
        summary: "print the version, the commit and the build date; --check asks GitHub for a newer release",
      },
    ],
  },
];

const known = groups.flatMap(({ commands }) => commands);

// The commands in the order of docs/cli.md, which tools/ts/reference makes from this.
export const summaries: [name: string, summary: string][] = ["serve", "service", "healthcheck", "reset-password", "demo", "keygen", "version"].map((name) => {
  const { brief, summary = brief } = known.find((command) => command.name === name)!;
  return [name, summary];
});

// A command's summary as the sentence its own help has.
export function sentenceOf(name: string): string {
  const [, summary] = summaries.find(([command]) => command === name)!;
  return `${summary[0].toUpperCase()}${summary.slice(1)}.`;
}

const width = Math.max(...known.map(({ name }) => name.length));

// What kman --help prints.
export const help =
  "usage: kman <command> [flags]\n" +
  groups.map(({ title, commands }) => `\n${title}\n${commands.map(({ name, brief }) => `  ${name.padEnd(width)}  ${brief}\n`).join("")}`).join("") +
  "\nkman <command> --help says what a command takes.\n" +
  "kman on its own initializes if needed, runs the server in the foreground, and opens the dashboard (or opens it if already running). kman --no-open leaves the browser closed.\n";
