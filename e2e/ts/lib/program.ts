// Runs programs, and stops every one of them when the tests end, however they end.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, symlink } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { windows, type T } from "./suite.ts";

const alive = new Set<ChildProcess>();
process.on("exit", () => alive.forEach((child) => child.kill("SIGKILL")));
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(1));

/** Kills child when the test process ends, if it is still running then. */
export function track(child: ChildProcess): void {
  alive.add(child);
  child.on("exit", () => alive.delete(child));
}

export interface Ran {
  stdout: string;
  stderr: string;
  code: number;
}

/** Runs a program to its end. One that has not ended after 30 s is killed, and is an error. */
export async function runProgram(
  command: string,
  args: string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; input?: string; timeout?: number },
): Promise<Ran> {
  const { promise, resolve, reject } = Promise.withResolvers<Ran>();
  const timeout = options.timeout ?? 30_000;
  const child = spawn(command, args, { cwd: options.cwd, env: options.env, stdio: "pipe" });
  track(child);
  let stdout = "";
  let stderr = "";
  let late = false;
  child.stdout.setEncoding("utf8").on("data", (s: string) => (stdout += s));
  child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
  child.stdin.on("error", () => {}); // a program need not read its input
  child.stdin.end(options.input ?? "");
  const timer = setTimeout(() => {
    late = true;
    child.kill("SIGKILL");
  }, timeout);
  child.on("error", reject);
  child.on("close", (code) => {
    clearTimeout(timer);
    if (late) reject(new Error(`${command} ${args.join(" ")} ran over ${timeout / 1000} s and was killed:\n${stderr}`));
    else resolve({ stdout, stderr, code: code ?? -1 });
  });
  return promise;
}

/** Where PATH has a program, by its file's name. */
export function findProgram(name: string): string | undefined {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => join(dir, name))
    .find((file) => existsSync(file));
}

/** Skips a test of something written for a Unix shell on Windows, and where one of the programs it runs is missing. */
export function needsUnix(t: T, ...programs: string[]): void {
  if (windows) t.skip("it is for a Unix shell");
  for (const program of ["sh", ...programs]) if (!findProgram(program)) t.skip(`${program} is not installed`);
}

const systemTools = [
  ...["tar", "gzip", "sha256sum", "shasum", "uname", "mktemp", "rm", "mkdir", "chmod", "mv", "cp", "awk", "grep", "sed", "cat"],
  ...["head", "tail", "tr", "id", "dirname", "basename", "wc", "cut"],
];

/** Makes dir a PATH with only the system tools install.sh needs, and more: no program that verifies signatures. */
export async function linkTools(dir: string, ...more: string[]): Promise<void> {
  await mkdir(dir);
  for (const name of [...systemTools, ...more]) {
    const found = findProgram(name);
    if (found) await symlink(found, join(dir, name));
  }
}
