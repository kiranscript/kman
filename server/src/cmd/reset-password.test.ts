import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Browser, password } from "../../testing/dashboard.ts";
import { tempDir, write } from "../../testing/files.ts";
import { install, serve, type Install } from "../../testing/install.ts";
import { cleanEnv, exe, inOurWords, run } from "../../testing/kman.ts";

const go = process.env["KMAN_GO_BIN"];
const reset = (home: Install, env: Record<string, string> = {}, file = exe) => run(file, ["reset-password", "--config-dir", home.config], { env: cleanEnv({ ...home.env, ...env }) });

function configure(home: Install, change: (yaml: string) => string): void {
  const file = path.join(home.config, "kman.yaml");
  fs.writeFileSync(file, change(fs.readFileSync(file, "utf8")));
}

for (const [build, file] of [["this build", exe], ["the Go build", go]] as const) {
  test(`with ${build}'s reset-password, whoever has the machine ends every session of a running kman and sets a new password`, { skip: !file && "set KMAN_GO_BIN to a kman built with go build" }, async (t) => {
    const home = install(t, "v0.4.0.db");
    const kman = serve(t, home);
    const address = await kman.address("admin");
    const [, origin, setup] = await kman.logged(/msg="dashboard setup required" url=(http:\/\/[^/]+)\/ui\/setup\/(\S+)\n/);
    const [before, after] = [new Browser(address, origin), new Browser(address, origin)];
    const keys = async (browser: Browser) => (await browser.ask("GET", "/ui/api/v1/keys")).status;
    assert.equal((await before.ask("POST", `/ui/api/auth/setup/${setup}`, { password })).status, 200);
    assert.equal(await keys(before), 200);

    const { code, stdout, stderr } = await reset(home, { KMAN_ADMIN_URL: `http://${address}` }, file);
    assert.deepEqual([code, stderr], [0, ""]);
    const [, link, token] = /^Open this one-time password reset link in your browser \(valid for 1 hour\):\n\n {2}(http:\S+\/ui\/setup\/(\S+))\n$/.exec(stdout) ?? assert.fail(stdout);
    assert.equal(link, `${origin}/ui/setup/${token}`);
    assert.equal(await keys(before), 401, "the old session still works");

    const changed = "a-new-password-for-it";
    assert.equal((await after.ask("POST", `/ui/api/auth/setup/${token}`, { password: changed })).status, 200);
    assert.deepEqual([await keys(after), await keys(before)], [200, 401]);
    assert.notEqual((await before.ask("POST", `/ui/api/auth/setup/${token}`, { password })).status, 200, "the link worked twice");
    assert.notEqual((await before.ask("POST", "/ui/api/auth/login", { password })).status, 200, "the forgotten password still works");
    assert.equal((await before.ask("POST", "/ui/api/auth/login", { password: changed })).status, 200);
  });
}

test("a kman that is stopped gets a link too, and the audit log has it", async (t) => {
  const home = install(t, "v0.4.0.db");
  configure(home, (yaml) => `${yaml}dashboard:\n  url: https://dash.example\n`);
  assert.match((await reset(home)).stdout, /\n {2}https:\/\/dash\.example\/ui\/setup\/\S+\n$/);
  if (go) assert.match((await reset(home, {}, go)).stdout, /\n {2}https:\/\/dash\.example\/ui\/setup\/\S+\n$/);
  const db = new DatabaseSync(path.join(home.data, "kman.db"), { readOnly: true });
  t.after(() => db.close());
  const [ours, theirs = ours] = db.prepare("SELECT actor, action, target_kind, substr(target_id, 1, 3) AS target, incident_id, before_json, json_remove(after_json, '$.id', '$.expires_at') AS after, client_ip, request_id FROM audit_log ORDER BY id DESC LIMIT ?").all(go ? 2 : 1).reverse();
  assert.equal(ours["actor"], "system:reset");
  assert.deepEqual(ours, theirs);
});

test("reset-password refuses what the Go build refuses, in the same words", async (t) => {
  const other = write(tempDir(t), "other.key", `${Buffer.alloc(32, 7).toString("base64")}\n`);
  const refusals: [string, (home: Install) => void, RegExp][] = [
    ["a port kman chooses", () => {}, /cannot determine dashboard port when listen address uses port 0; configure a fixed port or set KMAN_ADMIN_URL\n$/],
    ["no dashboard", (home) => configure(home, (yaml) => `${yaml}dashboard: false\n`), /the dashboard is disabled in configuration\n$/],
    ["no database", (home) => (fs.rmSync(path.join(home.data, "kman.db")), configure(home, (yaml) => yaml.replace(/^admin_listen: .*$/m, "admin_listen: 127.0.0.1:8081"))), /holds no kman database \(.*\): there is nothing to reset\n$/],
    ["another master key", (home) => configure(home, (yaml) => yaml.replace(/^master_key_file: .*$/m, `master_key_file: ${other}`).replace(/^admin_listen: .*$/m, "admin_listen: 127.0.0.1:8081")), /^kman reset-password: \S.*\n$/],
    ["no kman.yaml", (home) => fs.rmSync(path.join(home.config, "kman.yaml")), /kman\.yaml/],
  ];
  for (const [name, change, says] of refusals) {
    const home = install(t, "v0.4.0.db");
    change(home);
    const ours = await reset(home);
    assert.deepEqual([ours.code, ours.stdout], [1, ""], name);
    assert.match(ours.stderr, says, name);
    if (!go) continue;
    const theirs = await reset(home, {}, go);
    assert.deepEqual(ours, { ...theirs, stderr: inOurWords(theirs.stderr) }, name);
  }
});
