// Starts the kman executable under test, in an environment of its own.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { AdminClient } from "./admin.ts";
import { DashboardSession } from "./dashboard.ts";
import { runProgram, track, type Ran } from "./program.ts";
import { windows, type T } from "./suite.ts";
import { eventually, sleep } from "./wait.ts";

/** The executable under test. */
export const kman = resolve(process.env.KMAN_E2E_BIN ?? "");
if (!process.env.KMAN_E2E_BIN || !existsSync(kman)) {
  throw new Error(`set KMAN_E2E_BIN to the kman executable to test (it is ${JSON.stringify(process.env.KMAN_E2E_BIN ?? "")})`);
}

/** Whether the Node executable is tested in safe mode (--node-options=--jitless). */
export const safeMode = process.env.KMAN_E2E_SAFE === "1";

/** Arguments to pass to the kman executable, prepending safe mode when requested. */
export function kmanArgs(args: string[]): string[] {
  return safeMode ? ["--node-options=--jitless", ...args] : args;
}

/** Skips a test that expects kman to run outside a container when the tests run in one. */
export function notInContainer(t: T): void {
  if (existsSync("/.dockerenv") || existsSync("/run/.containerenv")) t.skip("the tests run in a container");
}

/**
 * An empty user environment for kman: every home and config location points into
 * a fresh directory, and no network is reachable through the proxy variables.
 */
export class Home {
  readonly t: T;
  readonly root: string;
  readonly env: Readonly<Record<string, string>>;
  /** Shared by every copy with() makes: they are one install. */
  readonly #owner: { token?: string };

  private constructor(t: T, root: string, env: Record<string, string>, owner: { token?: string }) {
    this.t = t;
    this.root = root;
    this.env = env;
    this.#owner = owner;
  }

  static async create(t: T): Promise<Home> {
    const root = await t.tempDir();
    const env: Record<string, string> = { PATH: process.env.PATH ?? "" };
    for (const name of ["HOME", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "TMPDIR", "TEMP", "TMP"]) {
      env[name] = join(root, name);
      await mkdir(env[name], { mode: 0o700 });
    }
    // Windows needs it to start a process.
    if (process.env.SYSTEMROOT) env.SYSTEMROOT = process.env.SYSTEMROOT;
    env.HTTPS_PROXY = env.HTTP_PROXY = "http://127.0.0.1:1";
    return new Home(t, root, env, {});
  }

  /** The same home, with more environment variables set. */
  with(vars: Record<string, string>): Home {
    return new Home(this.t, this.root, { ...this.env, ...vars }, this.#owner);
  }

  /** Where kman keeps its files by default. */
  get configDir(): string {
    return windows ? join(this.root, "APPDATA", "kman") : join(this.root, "HOME", ".config", "kman");
  }

  get dataDir(): string {
    return windows ? join(this.root, "LOCALAPPDATA", "kman") : join(this.root, "HOME", ".local", "share", "kman");
  }

  get configFile(): string {
    return join(this.configDir, "kman.yaml");
  }

  /** Runs kman to its end, which must come within 30 s. */
  run(args: string[], input?: string): Promise<Ran> {
    return runProgram(kman, kmanArgs(args), { cwd: this.root, env: this.env, input });
  }

  /** Runs kman, which must exit 0. */
  async mustRun(...args: string[]): Promise<Ran> {
    const ran = await this.run(args);
    assert.equal(ran.code, 0, `kman ${args.join(" ")} exited ${ran.code}\nstdout:\n${ran.stdout}\nstderr:\n${ran.stderr}`);
    return ran;
  }

  /** Runs kman serve, which must exit 1 saying why. */
  async refused(why: string): Promise<void> {
    const { code, stderr } = await this.run(["serve"]);
    assert.equal(code, 1, `kman serve exited ${code}, want 1:\n${stderr}`);
    assert.ok(stderr.includes(why), `kman serve did not say ${JSON.stringify(why)}:\n${stderr}`);
  }

  /** Replaces the first from with to in kman.yaml, which must hold it. */
  async editConfig(from: string, to: string): Promise<void> {
    const text = await readFile(this.configFile, "utf8");
    assert.ok(text.includes(from), `kman.yaml lacks ${JSON.stringify(from)}:\n${text}`);
    await writeFile(this.configFile, text.replace(from, () => to));
  }

  async appendConfig(lines: string): Promise<void> {
    await appendFile(this.configFile, lines);
  }

  /** Starts kman serve, and waits until it listens. It is killed when the test ends. */
  serve(...args: string[]): Promise<Server> {
    return Server.start(this, ["serve", ...args]);
  }

  /** Starts another kman command that keeps running, such as plain kman, and waits until it is ready. */
  start(args: string[], options?: StartOptions): Promise<Server> {
    return Server.start(this, args, options);
  }

  /** An admin API client with the install's owner token, made on first use by going through the setup page. */
  async admin(server: Server): Promise<AdminClient> {
    if (this.#owner.token === undefined) {
      const dashboard = await DashboardSession.setUp(server);
      this.#owner.token = await dashboard.mintAdminToken("owner");
      await dashboard.post("/ui/api/auth/logout");
    }
    return new AdminClient(server.admin, this.#owner.token);
  }

  /** Makes admin() use token, for a test that did its own setup. */
  useAdminToken(token: string): void {
    this.#owner.token = token;
  }
}

export interface StartOptions {
  /** The kman to run, if not the one under test itself. A bare name is looked up in the home's PATH. */
  program?: string;
  /** Whether it is ready, asked whenever it has written something. By default, it is once both its listeners are up. */
  ready?: (server: Server) => boolean;
  /** How long it may take to get ready, in milliseconds. */
  timeout?: number;
}

function listening(server: Server): boolean {
  return server.proxy !== "" && server.admin !== "" && /msg="kman is running"\r?\n/.test(server.logs);
}

/** A running kman serve, or another kman command that keeps running. */
export class Server {
  /** host:port */
  proxy = "";
  /** host:port, or unix:<path> */
  admin = "";
  /** What it has written to stderr so far. */
  logs = "";
  /** What it has written to stdout so far. */
  output = "";
  readonly #command: string;
  readonly #child: ChildProcess;
  readonly #exited: Promise<number>;

  private constructor(command: string, child: ChildProcess) {
    this.#command = command;
    this.#child = child;
    const { promise, resolve } = Promise.withResolvers<number>();
    this.#exited = promise;
    child.on("error", (err) => {
      this.logs += `${err.message}\n`;
      resolve(-1);
    });
    child.on("close", (code) => resolve(code ?? -1)); // after the last of its logs
  }

  static async start(home: Home, args: string[], { program = kman, ready = listening, timeout = 30_000 }: StartOptions = {}): Promise<Server> {
    const argv = kmanArgs(args);
    const command = ["kman", ...argv].join(" ");
    const child = spawn(program, argv, { cwd: home.root, env: home.env, stdio: ["ignore", "pipe", "pipe"] });
    track(child);
    const server = new Server(command, child);
    home.t.cleanup(() => server.kill());
    home.t.evidence(() => `${command} log:\n${server.logs}`);
    const up = new Promise<"up">((resolve) => {
      child.stdout.setEncoding("utf8").on("data", (text: string) => {
        server.output += text;
        if (ready(server)) resolve("up");
      });
      child.stderr.setEncoding("utf8").on("data", (text: string) => {
        server.logs += text;
        for (const [, name, addr] of server.logs.matchAll(/msg="(proxy|admin) listening" addr=(\S+)\s/g)) {
          server[name as "proxy" | "admin"] ||= addr;
        }
        if (ready(server)) resolve("up");
      });
    });
    const first = await Promise.race([up, server.#exited, sleep(timeout, "late" as const, { ref: false })]);
    if (first === "late") throw new Error(`${command} was not ready after ${timeout / 1000} s:\n${server.output}${server.logs}`);
    if (first !== "up") throw new Error(`${command} exited ${first}:\n${server.output}${server.logs}`);
    return server;
  }

  signal(signal: NodeJS.Signals): void {
    assert.ok(this.#child.kill(signal), `could not send ${signal} to ${this.#command}`);
  }

  /** Waits for it to exit, and returns its exit code (-1 if a signal ended it). */
  async wait(timeout = 15_000): Promise<number> {
    const code = await Promise.race([this.#exited, sleep(timeout, undefined, { ref: false })]);
    if (code === undefined) throw new Error(`${this.#command} did not exit:\n${this.logs}`);
    return code;
  }

  /**
   * Stops it the way an operator would, or kills it where one process cannot
   * signal another. Either way its data is durable.
   */
  async stop(): Promise<void> {
    this.signal(windows ? "SIGKILL" : "SIGINT");
    await this.wait();
  }

  async kill(): Promise<void> {
    this.#child.kill("SIGKILL");
    await this.#exited;
  }

  /** Waits for a line of the log to match. */
  waitLog(pattern: RegExp): Promise<RegExpMatchArray> {
    return eventually(() => this.logs.match(pattern) ?? undefined, () => `${this.#command} did not log ${pattern}:\n${this.logs}`, { timeout: 10_000 });
  }
}

/**
 * A fresh home set up by kman serve on free loopback ports, and stopped again so
 * that the test can change kman.yaml first.
 */
export async function installed(t: T): Promise<Home> {
  notInContainer(t);
  const home = await Home.create(t);
  await mkdir(home.configDir, { recursive: true, mode: 0o700 });
  const keyFile = join(home.configDir, "master.key");
  await writeFile(keyFile, (await home.mustRun("keygen")).stdout, { mode: 0o600 });
  const first = await home
    .with({
      KMAN_MASTER_KEY_FILE: keyFile,
      KMAN_DATA_DIR: home.dataDir,
      KMAN_PROXY_LISTEN: "127.0.0.1:0",
      KMAN_ADMIN_LISTEN: "127.0.0.1:0",
    })
    .serve();
  await first.stop();
  return home;
}

/** An install, a fresh one unless given, running, with an owner's admin API client. */
export async function serveWithAdmin(t: T, given?: Home): Promise<{ home: Home; server: Server; api: AdminClient }> {
  const home = given ?? (await installed(t));
  const server = await home.serve();
  return { home, server, api: await home.admin(server) };
}
