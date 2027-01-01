// The built executable, run from outside.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { TestContext } from "node:test";

// What Go's kman says of a file on Windows, which gives Go words of its own, in the words that Node has everywhere.
export const inOurWords = (text: string) =>
  text.replaceAll("The system cannot find the file specified.", "no such file or directory").replaceAll("The file exists.", "file exists").replaceAll("GetFileAttributesEx ", "stat ");

export const exe = path.join(import.meta.dirname, "..", "build", process.platform === "win32" ? "kman.exe" : "kman");

export type Result = { code: number | null; stdout: string; stderr: string };

// An environment with nothing of the caller's in it but what a process needs to start.
export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const keep = ["PATH", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR"];
  return { ...Object.fromEntries(keep.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))), ...extra };
}

const runMs = 30_000; // after which it is one that serves, and would outlive the test

export function run(file: string, args: string[], options: { env?: Record<string, string>; cwd?: string; stdout?: number } = {}): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env: options.env ?? cleanEnv(), cwd: options.cwd, stdio: ["ignore", options.stdout ?? "pipe", "pipe"], timeout: runMs, killSignal: "SIGKILL" });
    const result: Result = { code: null, stdout: "", stderr: "" };
    child.stdout?.setEncoding("utf8").on("data", (s: string) => (result.stdout += s));
    child.stderr?.setEncoding("utf8").on("data", (s: string) => (result.stderr += s));
    child.on("error", reject);
    child.on("close", (code) => resolve({ ...result, code }));
  });
}

// A kman serve, or another kman that keeps running, until the test ends.
export class Serving {
  log = "";
  output = ""; // on stdout
  readonly child: ChildProcess;
  readonly exited: Promise<number | NodeJS.Signals>;
  #heard = Promise.withResolvers<void>();

  constructor(t: TestContext, args: string[], env: Record<string, string>, file = exe) {
    this.child = spawn(file, args, { env: cleanEnv(env), stdio: ["ignore", "pipe", "pipe"] });
    this.child.stdout!.setEncoding("utf8").on("data", (s: string) => {
      this.output += s;
      this.#wake();
    });
    this.child.stderr!.setEncoding("utf8").on("data", (s: string) => {
      this.log += s;
      this.#wake();
    });
    this.exited = new Promise((resolve, reject) => {
      this.child.on("error", reject);
      this.child.on("close", (code, signal) => {
        resolve(code ?? signal!);
        this.#wake();
      });
    });
    t.after(async () => {
      this.child.kill("SIGKILL");
      await this.exited;
    });
  }

  // Waits until the log matches.
  logged(pattern: RegExp): Promise<RegExpExecArray> {
    return this.#told(() => pattern.exec(this.log), pattern);
  }

  // Waits until stdout matches.
  printed(pattern: RegExp): Promise<RegExpExecArray> {
    return this.#told(() => pattern.exec(this.output), pattern);
  }

  // The address a listener has, once kman runs.
  async address(listener: string): Promise<string> {
    await this.logged(/msg="kman is running"/);
    return (await this.logged(new RegExp(`msg="${listener} listening" addr=(\\S+)`)))[1];
  }

  // Asks it to stop, and returns how it ended. Windows can only kill it, which counts as 0.
  async stop(): Promise<number | NodeJS.Signals> {
    this.child.kill("SIGTERM");
    const ended = await this.exited;
    return process.platform === "win32" ? 0 : ended;
  }

  async #told(look: () => RegExpExecArray | null, pattern: RegExp): Promise<RegExpExecArray> {
    for (;;) {
      const found = look();
      if (found) return found;
      assert.ok(this.child.exitCode === null && this.child.signalCode === null, `kman ended before it said ${pattern}:\n${this.output}${this.log}`);
      await this.#heard.promise;
    }
  }

  #wake(): void {
    this.#heard.resolve();
    this.#heard = Promise.withResolvers();
  }
}
