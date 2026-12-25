// The composition root: the only code that reads the wall clock, wires the modules together, and may import any of them.
import { help } from "./cmd/help.ts";
import { keygen } from "./cmd/keygen.ts";
import { stamp } from "./cmd/stamp.ts";
import { fileOutput, type Sys } from "./cmd/sys.ts";
import { quote } from "./cmd/text.ts";
import { httpsGet } from "./cmd/update.ts";
import { version } from "./cmd/version.ts";

// Commands the Go build has and this one does not have yet. The port is done when the list is empty.
const unported = ["serve", "service", "healthcheck", "reset-password", "demo"];

// Runs the command in args and returns kman's exit code. A usage error is an error: 1.
async function run(args: string[], sys: Sys): Promise<number> {
  const [name = "", ...rest] = args;
  if (["-h", "-help", "--help", "help"].includes(name)) {
    sys.stdout.write(help);
    return 0;
  }
  if (name === "" || name.startsWith("-") || unported.includes(name)) {
    sys.stderr.write(`kman${unported.includes(name) ? ` ${name}` : ""}: not in the Node build yet\n`);
    return 1;
  }
  switch (name) {
    case "keygen":
      return keygen(rest, sys);
    case "version":
      return version(rest, { ...sys, get: httpsGet(sys.env) }, stamp);
  }
  sys.stderr.write(`kman: unknown command ${quote(name)}\n\n${help}`);
  return 1;
}

const sys: Sys = { stdout: fileOutput(1, "/dev/stdout"), stderr: fileOutput(2, "/dev/stderr"), env: process.env };
run(process.argv.slice(2), sys).then(
  (code) => process.exit(code), // at once: a connection given up on must not keep kman running
  (err: unknown) => {
    console.error("kman:", err);
    process.exit(1);
  },
);
