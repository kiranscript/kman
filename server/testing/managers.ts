// Stand-ins for the programs that manage a system's services. They only write down what they are asked, so that no test
// installs, starts or removes a service. The PATH they are on has nothing else, and kman finds these programs by PATH
// alone: without a stand-in, it finds none.
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import { tempDir, write } from "./files.ts";

const windows = process.platform === "win32";

export class Managers {
  readonly dir: string;
  readonly #log: string;

  constructor(t: TestContext) {
    this.dir = tempDir(t);
    this.#log = path.join(this.dir, "calls");
    fs.writeFileSync(this.#log, "");
    if (windows) {
      // Windows starts nothing but an executable. Node is one, and does what this module says before it looks at its
      // arguments, of which it takes the first for the path of a script.
      write(
        this.dir,
        "fake.cjs",
        `const [fs, path] = [require("node:fs"), require("node:path")];
const name = path.basename(process.execPath, ".exe");
const args = [path.basename(process.argv[1] ?? ""), ...process.argv.slice(2)];
const xml = args.indexOf("/XML") + 1;
if (xml > 0) {
  const task = fs.readFileSync(args[xml]);
  fs.appendFileSync(${JSON.stringify(this.#log)}, task[0] === 0xff && task[1] === 0xfe ? task.toString("utf16le", 2) : "the task is not UTF-16\\n");
  args[xml] = "TASK";
}
fs.appendFileSync(${JSON.stringify(this.#log)}, [name, ...args].join(" ") + "\\n");
const answer = path.join(${JSON.stringify(this.dir)}, name + "-" + args[0]);
if (fs.existsSync(answer)) fs.writeSync(1, fs.readFileSync(answer));
process.exit(fs.existsSync(answer + ".fails") || (name === "sc" && !fs.existsSync(answer)) ? 3 : 0);
`,
      );
      for (const name of ["schtasks.exe", "sc.exe"]) fs.linkSync(process.execPath, path.join(this.dir, name));
      return;
    }
    const script = `#!/bin/sh
echo "\${0##*/} $*" >> '${this.#log}'
[ "$1" = --user ] && shift
[ -f '${this.dir}'/"\${0##*/}-$1" ] && while IFS= read -r line; do echo "$line"; done < '${this.dir}'/"\${0##*/}-$1"
[ ! -f '${this.dir}'/"\${0##*/}-$1.fails" ] || exit 3
`;
    for (const name of ["systemctl", "launchctl"]) fs.writeFileSync(path.join(this.dir, name), script, { mode: 0o755 });
  }

  // What kman must have in its environment.
  get env(): Record<string, string> {
    return { PATH: this.dir, ...(windows && { NODE_OPTIONS: `--require=${path.join(this.dir, "fake.cjs").replaceAll("\\", "/")}` }) };
  }

  // Makes a program print something when it is asked for action, and fail when it should.
  answers(program: string, action: string, output: string, fails = false): void {
    write(this.dir, `${program}-${action}`, output);
    if (fails) write(this.dir, `${program}-${action}.fails`, "");
  }

  // What the programs were asked since the last call of this.
  calls(): string {
    const calls = fs.readFileSync(this.#log, "utf8");
    fs.writeFileSync(this.#log, "");
    return calls;
  }
}
