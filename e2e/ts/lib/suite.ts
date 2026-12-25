// The test runner's thin layer over node:test. Every file is one behaviour
// group, declared with group(); a test gets a T, which cleans up after it.
import { mkdtemp, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { readSwitches } from "./switches.ts";

export const windows = process.platform === "win32";

/** How many of a group's tests run at once: most of a test's time is spent waiting on kman. */
const parallel = Number(process.env.KMAN_E2E_PARALLEL ?? Math.min(4, availableParallelism()));

/** Longer than any single wait in a test, so that a wait reports what it waited for. */
const defaultTimeout = 120_000;

class Skipped extends Error {}

type Undo = () => void | Promise<void>;

/** One running test: its cleanups, its temporary folders and its background failures. */
export class T {
  readonly #context: TestContext;
  readonly #undo: Undo[] = [];
  readonly #failures: Error[] = [];
  readonly #evidence: (() => string)[] = [];

  constructor(context: TestContext) {
    this.#context = context;
  }

  /** Runs undo when the test ends, whatever its outcome. The last added runs first. */
  cleanup(undo: Undo): void {
    this.#undo.push(undo);
  }

  /** Fails the test from a callback, where a throw would reach nobody. */
  fail(message: string): void {
    this.#failures.push(new Error(message));
  }

  /** Ends the test here, as skipped. */
  skip(reason: string): never {
    throw new Skipped(reason);
  }

  /** Prints a line with the test's result. */
  log(message: string): void {
    this.#context.diagnostic(message);
  }

  /** Adds what collect returns to the report, if the test fails. */
  evidence(collect: () => string): void {
    this.#evidence.push(collect);
  }

  /** A fresh folder, deleted when the test ends. */
  async tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "kman-e2e-"));
    // Windows holds a killed program's files open for a moment.
    this.cleanup(() => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
    return dir;
  }

  async run(body: Body, timeout: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the test ran over ${timeout / 1000} s`)), timeout);
    });
    let skipped: string | undefined;
    try {
      await Promise.race([(async () => body(this))(), late]);
    } catch (err) {
      if (err instanceof Skipped) skipped = err.message;
      else this.#failures.unshift(err as Error);
    }
    clearTimeout(timer);
    // Every cleanup runs, even after one fails: they stop what the test started.
    for (const undo of this.#undo.reverse()) {
      try {
        await undo();
      } catch (err) {
        this.#failures.push(err as Error);
      }
    }
    if (this.#failures.length > 0) {
      for (const collect of this.#evidence) this.log(collect());
      if (this.#failures.length === 1) throw this.#failures[0];
      throw new AggregateError(this.#failures, this.#failures.map((f) => f.message).join("\n"));
    }
    if (skipped !== undefined) this.#context.skip(skipped);
  }
}

export type Body = (t: T) => void | Promise<void>;
export type Test = (name: string, body: Body, options?: { timeout?: number }) => void;

/**
 * Declares a file's tests, which run a few at a time. name is the file's, without
 * .test.ts. Against the Node build (KMAN_E2E_SERVER=node) only what
 * node-groups.json switches on runs; the rest is reported as skipped.
 */
export function group(name: string, define: (test: Test) => void): void {
  const on = process.env.KMAN_E2E_SERVER === "node" ? (readSwitches()[name] ?? []) : "all";
  const declared = new Set<string>();
  void describe(name, { concurrency: parallel }, () => {
    define((title, body, options = {}) => {
      if (declared.has(title)) throw new Error(`${name} has two tests named ${JSON.stringify(title)}`);
      declared.add(title);
      const skip = on === "all" || on.includes(title) ? false : "not switched on for the Node build";
      void it(title, { skip }, (context) => new T(context).run(body, options.timeout ?? defaultTimeout));
    });
    const unknown = on === "all" ? [] : on.filter((title) => !declared.has(title));
    if (unknown.length > 0) throw new Error(`node-groups.json names tests ${name} does not have: ${JSON.stringify(unknown)}`);
  });
}
