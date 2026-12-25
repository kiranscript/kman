import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { textLogger } from "../token/log.ts";
import { Readiness, withHealth } from "./health.ts";

// The health routes in front of a gateway that answers 418.
async function fixture(t: TestContext) {
  const state = { keyLoaded: true, storeError: "", refusing: false, now: 5000, probes: 0, forwarded: [] as string[], lines: [] as string[] };
  const log = textLogger((line) => state.lines.push(line.replace(/^time=\S+ /, "").trimEnd()), () => 0);
  const checks = {
    masterKey: () => state.keyLoaded,
    store: async () => {
      state.probes++;
      await Promise.resolve();
      if (state.storeError) throw new Error(state.storeError);
    },
    spendRefused: () => state.refusing,
  };
  const handler = withHealth((req, res) => {
    state.forwarded.push(req.url!);
    res.writeHead(418).end();
  }, new Readiness(checks, () => state.now, log));
  const server = http.createServer((req, res) => void handler(req, res)).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close().closeAllConnections());
  const call = async (method: string, path: string) => {
    const request = http.request({ port: (server.address() as AddressInfo).port, host: "127.0.0.1", method, path }).end();
    const [res] = (await once(request, "response")) as [http.IncomingMessage];
    let body = "";
    for await (const chunk of res.setEncoding("utf8")) body += chunk;
    return { status: res.statusCode, body, headers: res.headers };
  };
  return { state, call };
}

const report = (status: string, failing?: string) => {
  const said = (name: string) => (name === failing ? "failing" : "ok");
  return `{"status":"${status}","checks":{"master_key":"${said("master_key")}","store":"${said("store")}","spend_flush":"${said("spend_flush")}"}}\n`;
};

test("the health routes answer, and every other path reaches the gateway as it came", async (t) => {
  const { state, call } = await fixture(t);
  const live = await call("GET", "/kman/healthz?x=1");
  assert.deepEqual([live.status, live.body, live.headers["cache-control"], live.headers["content-type"]], [200, '{"status":"ok"}\n', "no-store", "application/json"]);
  const ready = await call("GET", "/kman/readyz");
  assert.deepEqual([ready.status, ready.body, ready.headers["content-length"]], [200, report("ready"), String(ready.body.length)]);
  assert.deepEqual([state.forwarded, state.lines], [[], []]);
  const others = ["/v1/chat/completions", "/healthz", "/readyz", "/kman/healthz/x", "/kman/", "/kman//healthz", "/%zz"];
  for (const path of others) assert.equal((await call("POST", path)).status, 418, path);
  assert.deepEqual(state.forwarded, others);
});

test("readiness names the check that fails, and only the log says why", async (t) => {
  const { state, call } = await fixture(t);
  const cases: [string, () => void, () => void][] = [
    ["master_key", () => (state.keyLoaded = false), () => (state.keyLoaded = true)],
    ["store", () => (state.storeError = "store: disk I/O error"), () => (state.storeError = "")],
    ["spend_flush", () => (state.refusing = true), () => (state.refusing = false)],
  ];
  for (const [name, fail, mend] of cases) {
    fail();
    for (let i = 0; i < 2; i++) {
      const { status, body } = await call("GET", "/kman/readyz");
      assert.deepEqual([status, body], [503, report("not_ready", name)]);
      state.now += 1000;
    }
    mend();
    assert.equal((await call("GET", "/kman/readyz")).status, 200);
    state.now += 1000;
  }
  const again = 'level=INFO msg="kman is ready again"';
  assert.deepEqual(state.lines, [
    'level=WARN msg="kman is not ready" master_key=failing store=ok store_err=<nil> spend_flush=ok',
    again,
    'level=WARN msg="kman is not ready" master_key=ok store=failing store_err="store: disk I/O error" spend_flush=ok',
    again,
    'level=WARN msg="kman is not ready" master_key=ok store=ok store_err=<nil> spend_flush=failing',
    again,
  ]);
});

test("the store is probed at most once a second, however many ask", async (t) => {
  const { state, call } = await fixture(t);
  await Promise.all(Array.from({ length: 5 }, () => call("GET", "/kman/readyz")));
  state.now += 999;
  await call("GET", "/kman/readyz");
  assert.equal(state.probes, 1);
  state.storeError = "gone";
  state.now += 1;
  assert.equal((await call("GET", "/kman/readyz")).status, 503);
  assert.equal(state.probes, 2);
});

test("the health routes take only GET and HEAD", async (t) => {
  const { state, call } = await fixture(t);
  for (const path of ["/kman/healthz", "/kman/readyz"]) {
    const head = await call("HEAD", path);
    assert.deepEqual([head.status, head.body], [200, ""]);
    const post = await call("POST", path);
    assert.deepEqual([post.status, post.headers.allow, post.body], [405, "GET, HEAD", "method not allowed\n"]);
  }
  assert.deepEqual(state.forwarded, []);
});
