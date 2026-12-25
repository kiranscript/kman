import assert from "node:assert/strict";
import { send } from "./lib/http.ts";
import { installed } from "./lib/kman.ts";
import { group } from "./lib/suite.ts";

group("health", (test) => {
  test("the proxy listener says that kman runs and that it is ready", async (t) => {
    const server = await (await installed(t)).serve();
    const live = await send(server.proxy, "/kman/healthz");
    assert.deepEqual([live.status, live.body], [200, '{"status":"ok"}\n']);
    const ready = await send(server.proxy, "/kman/readyz");
    assert.deepEqual([ready.status, ready.body], [200, '{"status":"ready","checks":{"master_key":"ok","store":"ok","spend_flush":"ok"}}\n']);
    assert.equal((await send(server.admin, "/kman/readyz")).status, 404);
    assert.equal((await send(server.proxy, "/kman/readyz", { method: "POST" })).status, 405);
  });

  test("healthcheck finds the proxy in kman.yaml, and fails when nothing answers", async (t) => {
    const home = await installed(t);
    const server = await home.serve();
    await home.editConfig("proxy_listen: 127.0.0.1:0", `proxy_listen: ${server.proxy.replace("127.0.0.1", "0.0.0.0")}`);
    assert.equal((await home.mustRun("healthcheck")).stdout, "ready\n");
    assert.equal((await home.mustRun("healthcheck", "--live")).stdout, "ok\n");
    await server.kill();
    const gone = await home.run(["healthcheck"]);
    assert.equal(gone.code, 1);
    assert.match(gone.stderr, /^kman healthcheck: Get "http:\/\/127\.0\.0\.1:\d+\/kman\/readyz": /);
  });
});
