// The gateway thread with a control thread that does what a test says, among others things no real one should.
import assert from "node:assert/strict";
import http from "node:http";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";
import { fullConfig } from "../cmd/config.ts";
import { textLogger } from "../token/log.ts";
import { runGateway, type Served } from "./gateway-thread.ts";

const config = fullConfig({ data_dir: "/nowhere", key_source: "env", master_key_file: "", proxy_listen: "127.0.0.1:0", admin_listen: "127.0.0.1:0", allow_plain_http: false });

// What a control thread that behaves does. on.<message> can be replaced.
const behaved = `
const { parentPort: gateway } = require("node:worker_threads");
const change = { generation: 1, reset: true, upstreams: [], credentials: [{ id: "c", upstreamId: "u" }], keys: [], deletedUpstreams: [], deletedCredentials: [], deletedKeys: [] };
const secrets = [["c", new Uint8Array(4).fill(7)], ["gone", new Uint8Array(4)]];
const on = {
  applied({ id }) { if (id !== 1 || secrets[0][1].length !== 0) throw new Error("the secret is still in the control thread"); },
  listen() { gateway.postMessage({ type: "listening" }); },
  probe() { gateway.postMessage({ type: "probed", error: "" }); },
  stop() { gateway.close(); },
};
gateway.on("message", (message) => on[message.type](message));
const start = () => gateway.postMessage({ type: "change", id: 1, change, secrets }, secrets.map(([, s]) => s.buffer));
`;

function running(t: TestContext, code: string, ready?: (served: Served) => Promise<void>) {
  const worker = new Worker(code, { eval: true });
  t.after(() => worker.terminate());
  const stop = new AbortController();
  let log = "";
  const up = Promise.withResolvers<string>();
  const logger = textLogger((line) => {
    log += line.replace(/^time=\S+ /, "");
    if (line.includes("kman is running")) up.resolve(/addr=(\S+)/.exec(log)![1]);
  }, () => 0);
  const ended = runGateway(worker, { config, log: logger, now: Date.now, monotonic: () => performance.now(), warmUpMs: 0, ready, stop: stop.signal });
  ended.catch(() => {});
  const address = Promise.race([up.promise, ended.then(() => "")]);
  address.catch(() => {});
  return { ended, stop: () => stop.abort(), address, log: () => log, worker };
}

const get = async (address: string, path: string): Promise<number> => (await fetch(`http://${address}${path}`)).status;
const refuses = (address: string) => assert.rejects(new Promise((resolve, reject) => http.get(`http://${address}/`, resolve).on("error", reject)), { code: "ECONNREFUSED" });

test("it serves until it is asked to stop, and then both threads end", async (t) => {
  const kman = running(t, `${behaved} start();`);
  const address = await kman.address;
  assert.equal(await get(address, "/kman/readyz"), 200);
  const exited = new Promise((resolve) => kman.worker.once("exit", resolve));
  kman.stop();
  await kman.ended;
  assert.equal(await exited, 0);
  await refuses(address);
  assert.match(kman.log(), /msg="shutting down"\n$/);
});

test("whoever started kman is told where it serves, and is done with that before kman ends", async (t) => {
  const [told, done] = [Promise.withResolvers<Served>(), Promise.withResolvers<void>()];
  const dashboard = { url: "http://kman.localhost:1", setupURL: "" };
  const kman = running(t, `${behaved} on.listen = () => gateway.postMessage({ type: "listening", dashboard: ${JSON.stringify(dashboard)} }); start();`, (served) => {
    told.resolve(served);
    return done.promise;
  });
  assert.deepEqual(await told.promise, { proxyURL: `http://${await kman.address}`, dashboard });
  kman.stop();
  const address = await kman.address;
  assert.equal(await Promise.race([kman.ended, get(address, "/kman/readyz")]), 200, "it did not wait");
  done.resolve();
  await kman.ended;
});

const deaths: [how: string, code: string, says: RegExp][] = [
  ["throws as it starts", `throw new Error("no memory")`, /^Error: the control thread failed: Error: no memory\n/],
  ["ends without a word as it starts", `process.exit(0)`, /^Error: the control thread ended with code 0$/],
  ["could not start", `${behaved} gateway.postMessage({ type: "failed", error: "store: it is held" }); gateway.close();`, /^Error: store: it is held$/],
  ["throws before the admin side is up", `${behaved} on.listen = () => { throw new Error("listen") }; start();`, /^Error: the control thread failed: Error: listen\n/],
];
for (const [how, code, says] of deaths) {
  test(`kman does not start when the control thread ${how}`, async (t) => {
    const kman = running(t, code);
    await assert.rejects(kman.ended, says);
    assert.doesNotMatch(kman.log(), /kman is running/);
  });
}

const later: [how: string, code: string, says: RegExp][] = [
  ["throws", `on.probe = () => { throw new Error("out of luck") };`, /^Error: the control thread failed: Error: out of luck\n/],
  ["leaves a promise rejected", `on.probe = () => { void Promise.reject(new Error("unheard")) };`, /^Error: the control thread failed: Error: unheard\n/],
  ["exits", `on.probe = () => process.exit(0);`, /^Error: the control thread ended with code 0$/],
  ["runs out of messages", `on.probe = () => gateway.close();`, /^Error: the control thread ended with code 0$/],
];
for (const [how, code, says] of later) {
  test(`kman ends when the control thread ${how} while it serves`, async (t) => {
    const kman = running(t, `${behaved} ${code} start();`);
    get(await kman.address, "/kman/readyz").catch(() => {});
    await assert.rejects(kman.ended, says);
  });
}

test("a listener of the control thread that fails shuts kman down, and that is an error", async (t) => {
  const kman = running(t, `${behaved} on.probe = () => gateway.postMessage({ type: "listener failed", error: "admin listener: gone" }); start();`);
  get(await kman.address, "/kman/readyz").catch(() => {});
  await assert.rejects(kman.ended, { message: "admin listener: gone" });
  assert.match(kman.log(), /level=ERROR msg="a listener failed; shutting down" err="admin listener: gone"\n/);
});

test("a control thread too busy to answer makes kman not ready, not dead", async (t) => {
  const kman = running(t, `${behaved} on.probe = () => {}; start();`);
  assert.equal(await get(await kman.address, "/kman/readyz"), 503);
  assert.match(kman.log(), /msg="kman is not ready" master_key=ok store=failing store_err="the store did not answer in 2 s"/);
  kman.stop();
  await kman.ended;
});

test("kman that is asked to stop while it starts ends at once", async (t) => {
  const kman = running(t, `setInterval(() => {}, 1000)`);
  kman.stop();
  await assert.rejects(kman.ended, { message: "asked to stop" });
});
