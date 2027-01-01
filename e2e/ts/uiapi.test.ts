import assert from "node:assert/strict";
import { DashboardSession } from "./lib/dashboard.ts";
import { send } from "./lib/http.ts";
import { installed } from "./lib/kman.ts";
import { unixSocketPath } from "./lib/servers.ts";
import { group, windows } from "./lib/suite.ts";

group("uiapi", (test) => {
  test("the metrics refuse a dashboard session", async (t) => {
    const server = await (await installed(t)).serve();
    const dashboard = await DashboardSession.setUp(server);
    assert.equal((await dashboard.get("/ui/api/auth/sessions")).status, 200, "the session works where it belongs");
    assert.equal((await dashboard.get("/metrics")).status, 401);
  });

  test("with the admin API on a Unix socket, the dashboard has a listener of its own", async (t) => {
    if (windows) t.skip("uses a Unix socket");
    const home = await installed(t);
    const socket = `unix:${await unixSocketPath(t)}`;
    await home.editConfig("admin_listen: 127.0.0.1:0", `admin_listen: ${socket}`);
    await home.appendConfig("dashboard_listen: 127.0.0.1:0\n");
    const dashboard = await DashboardSession.setUp(await home.serve());
    assert.ok(dashboard.sessionCookie![1], "the session cookie is empty");
    assert.equal((await dashboard.get("/admin/v1/openapi.json")).status, 404, "the dashboard's listener serves the admin API");
    assert.equal((await send(socket, "/admin/v1/openapi.json")).status, 200, "the socket does not serve the admin API");
    for (const path of ["/ui/api/auth/status", "/ui/login"]) {
      assert.equal((await send(socket, path)).status, 404, `the socket serves ${path}`);
    }
  });

  for (const [what, setting] of [
    ["is turned off", "dashboard: false\n"],
    ["has a plain HTTP address that is not loopback", "dashboard:\n  url: http://not-loopback.example\n"],
  ] as const) {
    test(`the admin API is served when the dashboard ${what}`, async (t) => {
      const home = await installed(t);
      await home.appendConfig(setting);
      const { admin } = await home.serve();
      assert.equal((await send(admin, "/admin/v1/openapi.json")).status, 200);
      const Host = `kman.localhost:${admin.split(":").at(-1)}`;
      for (const path of ["/ui/login", "/ui/api/auth/status"]) {
        assert.equal((await send(admin, path, { headers: { Host } })).status, 404, `it serves ${path}`);
      }
    });
  }

  for (const [who, config, want] of [
    ["no trusted proxy", "", "127.0.0.1"],
    // The proxy listener's trusted_proxies is not the dashboard's (L-7).
    ["a trusted proxy of the proxy listener only", "trusted_proxies:\n  - 127.0.0.1\n", "127.0.0.1"],
    ["a trusted proxy of the dashboard", "dashboard:\n  trusted_proxies:\n    - 127.0.0.1\n", "198.51.100.2"],
  ] as const) {
    test(`with ${who}, a sign-in that names a forwarded address is audited from ${want}`, async (t) => {
      const home = await installed(t);
      await home.appendConfig(config);
      const server = await home.serve();
      const password = "trusted-proxy-audit-pw";
      const dashboard = await DashboardSession.setUp(server, password);
      const other = new DashboardSession(dashboard.addr, dashboard.origin);
      const login = await other.request("/ui/api/auth/login", {
        method: "POST",
        headers: { ...other.sameOrigin, "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.3, 198.51.100.2" },
        body: JSON.stringify({ password }),
      });
      assert.equal(login.status, 200, login.body);

      home.useAdminToken(await dashboard.mintAdminToken("owner"));
      const { entries } = await (await home.admin(server)).audit({ action: "dashboard.password_login", limit: 10 });
      assert.deepEqual(entries.map((e) => [e.action, e.actor, e.client_ip]), [["dashboard.password_login", "operator", want]]);
    });
  }

  test("an open dashboard stream does not hold kman from stopping", async (t) => {
    if (windows) t.skip("Windows cannot send SIGTERM to another process");
    const server = await (await installed(t)).serve();
    const dashboard = await DashboardSession.setUp(server);
    const stream = await dashboard.stream();
    await stream.opened();
    assert.match(stream.text, /^: kman stream\n/);

    const asked = Date.now();
    server.signal("SIGTERM");
    assert.equal(await server.wait(), 0, `the exit code:\n${server.logs}`);
    assert.ok(Date.now() - asked <= 5000, `kman took ${Date.now() - asked} ms to stop with a stream open`);
    await stream.ended;
    assert.doesNotMatch(server.logs, /level=ERROR/);
  });
});
