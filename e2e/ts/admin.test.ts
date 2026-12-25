import assert from "node:assert/strict";
import { wantAdminError } from "./lib/admin.ts";
import { send } from "./lib/http.ts";
import { installed, serveWithAdmin } from "./lib/kman.ts";
import { group } from "./lib/suite.ts";

group("admin", (test) => {
  test("an admin token is created, used, revoked and audited", async (t) => {
    const { api } = await serveWithAdmin(t);
    const { secret } = await api.createAdminToken("ci");
    assert.match(secret, /^kma_[0-9A-Za-z]{49}$/);
    const ci = api.withToken(secret);
    await ci.updateSettings({ spend_timezone: "Europe/Berlin" });
    assert.equal((await ci.settings()).spend_timezone, "Europe/Berlin");

    await api.revokeAdminToken("ci");
    await wantAdminError(ci.listAdminTokens(), "unauthorized");

    const page = await api.audit();
    // The ids of a setup token and of a session are random.
    const got = page.entries.map((e) => `${e.actor} ${e.action} ${e.target_kind}/${e.target_id.replace(/^(st|ds)_.*/, "$1_*")}`);
    assert.deepEqual(got, [
      "system:setup dashboard.setup_token setup_token/st_*",
      "system:setup dashboard.setup_token setup_token/st_*",
      "operator dashboard.setup_complete operator/operator",
      "operator dashboard.step_up dashboard_session/ds_*",
      "operator admin_token.create admin_token/owner",
      "operator dashboard.logout dashboard_session/ds_*",
      "owner admin_token.create admin_token/ci",
      "ci settings.set setting/spend_timezone",
      "owner admin_token.revoke admin_token/ci",
    ]);
    assert.equal(page.entries.at(-1)!.client_ip, "127.0.0.1");
    assert.ok(!JSON.stringify(page).includes(secret), "the audit log shows a secret");
  });

  test("the admin API serves its OpenAPI document to anyone, and nothing else", async (t) => {
    const { admin } = await (await installed(t)).serve();
    assert.equal((await send(admin, "/admin/v1/openapi.json")).status, 200);
    assert.equal((await send(admin, "/admin/v1/whoami")).status, 401);
  });
});
