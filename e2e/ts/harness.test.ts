// The suite's own helpers, through the real binary.
import assert from "node:assert/strict";
import { wantAdminError } from "./lib/admin.ts";
import { header } from "./lib/http.ts";
import { installed, serveWithAdmin } from "./lib/kman.ts";
import { unixSocketPath } from "./lib/servers.ts";
import { Sink } from "./lib/sink.ts";
import { group, windows } from "./lib/suite.ts";

group("harness", (test) => {
  test("the admin client signs in with a token, and is refused without a good one", async (t) => {
    const { api } = await serveWithAdmin(t);
    assert.equal((await api.whoami()).actor, "owner");
    for (const token of ["", "kma_notarealtoken"]) await wantAdminError(api.withToken(token).whoami(), "unauthorized");
    const answer = await api.raw("GET", "/whoami");
    assert.equal(answer.status, 200, answer.body);
    assert.equal(header(answer, "Cache-Control"), "no-store");
  });

  test("the admin client works over a Unix socket", async (t) => {
    if (windows) t.skip("uses a Unix socket");
    const home = await installed(t);
    const first = await home.serve();
    await home.admin(first); // the setup page is not on the socket
    await first.stop();
    await home.editConfig("admin_listen: 127.0.0.1:0", `admin_listen: unix:${await unixSocketPath(t)}`);
    const api = await home.admin(await home.serve());
    assert.equal((await api.whoami()).actor, "owner");
  });

  test("a sink hears the alerts of a channel that posts to it", async (t) => {
    const { api } = await serveWithAdmin(t);
    const sink = await Sink.start(t, 200);
    assert.ok(await api.addWebhook("pager", sink));
    assert.equal((await api.testChannel("pager")).ok, true);
    const alert = await sink.waitFor(`"kind":"test"`);
    assert.equal(alert.uri, "/in/TOKEN-pager");
  });
});
