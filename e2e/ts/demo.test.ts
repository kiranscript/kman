import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DashboardSession } from "./lib/dashboard.ts";
import { filesUnder } from "./lib/files.ts";
import { Home, installed, notInContainer, serveWithAdmin, type Server } from "./lib/kman.ts";
import { group, windows } from "./lib/suite.ts";

interface Demo {
  kman: Server;
  /** The throwaway install. */
  dir: string;
  /** A browser at the demo's dashboard. */
  browser: DashboardSession;
}

const demoLink = /^\s*(http:\/\/kman\.localhost:(\d+)\/ui\/)\s*$/m;

/** Runs kman demo in home until it has printed its link. */
async function startDemo(home: Home): Promise<Demo> {
  const kman = await home.start(["demo", "--print-link"], { ready: ({ output }) => demoLink.test(output), timeout: 60_000 });
  const [, link, port] = kman.output.match(demoLink)!;
  const dir = kman.output.match(/a throwaway install in (\S+),/)?.[1];
  assert.ok(dir, `kman demo did not say where its install is:\n${kman.output}`);
  return { kman, dir, browser: new DashboardSession(`127.0.0.1:${port}`, new URL(link!).origin) };
}

/** An install's files: the config directory's contents, and the data directory's names, as a running server's database changes by itself. */
async function contents(home: Home): Promise<Record<string, string>> {
  const config = (await filesUnder(home.configDir)).map(async (name) => [name, await readFile(join(home.configDir, name), "utf8")] as const);
  const data = (await filesUnder(home.dataDir)).map((name) => [join("data", name), ""] as const);
  return Object.fromEntries([...(await Promise.all(config)), ...data]);
}

group("demo", (test) => {
  test("the demo refuses a real install, and leaves it as it was", async (t) => {
    const home = await installed(t);
    const before = await contents(home);
    const { stderr, code } = await home.run(["demo", "--config-dir", home.configDir]);
    assert.equal(code, 1, stderr);
    assert.ok(stderr.includes("never runs against one"), stderr);
    assert.deepEqual(await contents(home), before, "the demo changed the install it refused");
  });

  // Neither the default directory nor what the shell says of an install leads it there.
  test("the demo runs beside an install and never touches it", async (t) => {
    const { home, server, api } = await serveWithAdmin(t);
    const before = await contents(home);
    const demo = await startDemo(
      home.with({ KMAN_ADMIN_URL: `http://${server.admin}`, KMAN_ADMIN_TOKEN: api.token, KMAN_PROXY_LISTEN: "127.0.0.1:1" }),
    );
    assert.ok(!demo.kman.output.includes(`http://${server.admin}`), `the demo talked of the real install:\n${demo.kman.output}`);

    const { browser } = demo;
    const status = await browser.get("/ui/api/auth/status");
    assert.equal(status.status, 200, status.body);
    const { demo: isDemo, needs_setup, authenticated } = JSON.parse(status.body) as Record<string, boolean>;
    assert.deepEqual([isDemo, needs_setup, authenticated], [true, false, false], status.body);
    await browser.mustPost("/ui/api/auth/demo");
    const list = await browser.get("/ui/api/v1/incidents?open=true");
    assert.equal(list.status, 200, list.body);
    assert.equal((JSON.parse(list.body) as { incidents: unknown[] }).incidents.length, 3, list.body);
    assert.deepEqual((await api.listIncidents({ open: true })).incidents, [], "the demo's incidents reached the real install");

    await demo.kman.stop();
    if (!windows) assert.equal(await demo.kman.wait(), 0, `the exit code:\n${demo.kman.logs}`);
    assert.deepEqual(await contents(home), before, "the demo changed the real install");
    await server.stop();
  });

  for (const signal of ["SIGHUP", "SIGTERM"] as const) {
    test(`the demo ends and deletes itself on ${signal}, as when its terminal closes`, async (t) => {
      if (windows) t.skip("Windows has no hangup");
      notInContainer(t);
      const demo = await startDemo(await Home.create(t));
      assert.ok(existsSync(demo.dir), `there is no install at ${demo.dir}`);
      demo.kman.signal(signal);
      assert.equal(await demo.kman.wait(30_000), 0, `the exit code:\n${demo.kman.logs}`);
      assert.ok(!existsSync(demo.dir), `the demo's install is still at ${demo.dir}`);
    });
  }
});
