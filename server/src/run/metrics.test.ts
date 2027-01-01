import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { api, served } from "../../testing/adminapi.ts";
import { anEvent } from "../../testing/events.ts";
import { EventPipeline } from "./events.ts";
import { metricsToAdmins, metricsToAll } from "./metrics.ts";

test("the metrics are for admin tokens alone, in Prometheus's form", async (t) => {
  const { admin, log, logged, bearer, secret, store } = await api(t);
  const pipeline = new EventPipeline(store, log, { urgent: () => {}, refusals: () => {} });
  t.after(() => pipeline.close());
  pipeline.take({ events: [anEvent({ keyId: "k1", upstreamId: "up" }), anEvent({ kind: "blocked", status: 401, blockedCode: "invalid_key" })], dropped: 3, droppedPriority: 0, waiting: 2, last: false });
  const call = await served(t, metricsToAdmins(admin, log, () => pipeline.metrics([])));
  const reply = await call("GET", "/metrics", undefined, bearer);
  assert.deepEqual([reply.status, reply.headers["content-type"], reply.headers["cache-control"]], [200, "text/plain; version=0.0.4; charset=utf-8", "no-store"]);
  for (const line of [`kman_requests_total{key_id="k1",status_class="2xx",upstream_id="up"} 1`, `kman_blocked_requests_total{code="invalid_key",key_id=""} 1`, `kman_events_dropped_total{lane="ordinary"} 3`]) {
    assert.ok(reply.text.includes(`\n${line}\n`), `no ${line} in ${reply.text}`);
  }
  const head = await call("HEAD", "/metrics", undefined, bearer);
  assert.deepEqual([head.status, head.headers["content-length"], head.text], [200, reply.headers["content-length"], ""]);
  for (const headers of [{}, { Authorization: "Bearer kma_wrong" }, { Cookie: `kman_session_8081=${secret}` }]) {
    const refused = await call("GET", `/metrics?token=${secret}`, undefined, headers);
    assert.deepEqual([refused.status, refused.headers["www-authenticate"], refused.text], [401, 'Bearer realm="kman admin"', "send an admin token as Authorization: Bearer kma_...\n"]);
  }
  mock.method(store, "do", () => assert.fail("the disk is gone"));
  const failed = await call("GET", "/metrics", undefined, bearer);
  assert.deepEqual([failed.status, failed.text], [500, "internal error: see the kman serve log\n"]);
  assert.match(logged.join(""), /level=ERROR msg="metrics: could not check an admin token" err="the disk is gone"/);
  mock.restoreAll();
});

test("the listener that an operator opts into serves the metrics to anyone, and nothing else", async (t) => {
  const call = await served(t, metricsToAll(() => "counted\n"));
  const all = async (method: string, path: string) => {
    const { status, text, headers } = await call(method, path);
    return [status, text, headers.allow];
  };
  assert.deepEqual(await all("GET", "/metrics?x=1"), [200, "counted\n", undefined]);
  assert.deepEqual(await all("GET", "/admin/v1/whoami"), [404, "404 page not found\n", undefined]);
  assert.deepEqual(await all("POST", "/metrics"), [405, "Method Not Allowed\n", "GET, HEAD"]);
});
