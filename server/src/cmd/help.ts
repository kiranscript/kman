type Group = { title: string; commands: [name: string, what: string][] };

const groups: Group[] = [
  {
    title: "Run",
    commands: [
      ["serve", "run the proxy and the dashboard"],
      ["service", "install, uninstall, start, stop or inspect kman as an OS background service"],
      ["demo", "try kman on a throwaway install with fake traffic and leaks to answer"],
      ["healthcheck", "ask a running kman whether it can serve requests"],
    ],
  },
  {
    title: "Maintenance",
    commands: [
      ["reset-password", "mint a one-time browser link to reset the operator password"],
      ["keygen", "print a new master key and store nothing"],
      ["version", "print the version and build date; --check asks GitHub for a newer release"],
    ],
  },
];

const width = Math.max(...groups.flatMap((g) => g.commands.map(([name]) => name.length)));

// Every command, in the group a beginner would look for it in, each with what it does.
export const help =
  "usage: kman <command> [flags]\n" +
  groups.map((g) => `\n${g.title}\n${g.commands.map(([name, what]) => `  ${name.padEnd(width)}  ${what}\n`).join("")}`).join("") +
  "\nkman <command> --help says what a command takes.\n" +
  "kman on its own initializes if needed, runs the server in the foreground, and opens the dashboard (or opens it if already running). kman --no-open leaves the browser closed.\n";
