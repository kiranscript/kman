// The composition root: the only code that reads the wall clock, wires the modules together, and may import any of them.
import { isatty } from "node:tty";
import { desktop } from "./cmd/browser.ts";
import { demo } from "./cmd/demo.ts";
import { healthcheck } from "./cmd/healthcheck.ts";
import { help } from "./cmd/help.ts";
import { keygen } from "./cmd/keygen.ts";
import { launch } from "./cmd/launch.ts";
import { resetPassword } from "./cmd/reset-password.ts";
import { refuseRuntimeOptions } from "./cmd/runtime-options.ts";
import { ignoreRuntimeOptions } from "./cmd/runtime.ts";
import { serve } from "./cmd/serve.ts";
import { runProgram, service } from "./cmd/service.ts";
import { stamp } from "./cmd/stamp.ts";
import { fileOutput, type Sys } from "./cmd/sys.ts";
import { httpsGet } from "./cmd/update.ts";
import { version } from "./cmd/version.ts";
import { startControlThread } from "./run/control.ts";
import { quote } from "./token/text.ts";

// Runs the command in args and returns kman's exit code. A usage error is an error: 1.
async function run(args: string[], sys: Sys): Promise<number> {
  const [name = "-", ...rest] = args; // with none, it is plain kman, as with only flags
  if (["-h", "-help", "--help", "help"].includes(name)) {
    sys.stdout.write(help);
    return 0;
  }
  const serving = { ...sys, monotonic: () => performance.now(), safeMode: process.execArgv.includes("--jitless"), startControl: startControlThread };
  if (name.startsWith("-")) return launch(args, { ...serving, run: runProgram, desktop: desktop(sys.env, isatty(0) && isatty(1)) });
  switch (name) {
    case "serve":
      return serve(rest, serving);
    case "service":
      return service(rest, { ...sys, run: runProgram });
    case "healthcheck":
      return healthcheck(rest, sys);
    case "reset-password":
      return resetPassword(rest, sys);
    case "demo":
      return demo(rest, { ...serving, desktop: desktop(sys.env, isatty(0) && isatty(1)) });
    case "keygen":
      return keygen(rest, sys);
    case "version":
      return version(rest, { ...sys, get: httpsGet(sys.env) }, stamp);
  }
  sys.stderr.write(`kman: unknown command ${quote(name)}\n\n${help}`);
  return 1;
}

refuseRuntimeOptions(process.execArgv);
ignoreRuntimeOptions(process.env);
const sys: Sys = { stdout: fileOutput(1, "/dev/stdout"), stderr: fileOutput(2, "/dev/stderr"), env: process.env, now: Date.now };
run(process.argv.slice(2), sys).then(
  (code) => process.exit(code), // at once: a connection given up on must not keep kman running
  (err: unknown) => {
    console.error("kman:", err);
    process.exit(1);
  },
);
