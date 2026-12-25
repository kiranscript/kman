import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DashboardSession } from "./lib/dashboard.ts";
import { installed, serveWithAdmin } from "./lib/kman.ts";
import { group } from "./lib/suite.ts";

group("rekey", (test) => {
  test("a rekey while running keeps the credentials, and the old master key stops working", async (t) => {
    const { home, server, api } = await serveWithAdmin(t);
    await api.addOpenAI();
    const before = await api.getUpstream("openai");
    const keyFile = join(home.configDir, "master.key");
    const oldKey = await readFile(keyFile, "utf8");

    const dashboard = await DashboardSession.signIn(server);
    const rekeyed = await dashboard.mustPost<{ ok: boolean; secrets: number }>("/ui/api/system/rekey", {});
    assert.ok(rekeyed.ok && rekeyed.secrets >= 1, JSON.stringify(rekeyed));
    assert.notEqual(await readFile(keyFile, "utf8"), oldKey, "the rekey left master.key as it was");
    await server.stop();

    // With the new master key the credential still decrypts: kman would not start otherwise.
    const again = await home.serve();
    const { credentials } = await (await home.admin(again)).getUpstream("openai");
    assert.deepEqual(credentials?.map((c) => [c.id, c.last4]), [[before.credentials![0]!.id, "WXYZ"]]);
    await again.stop();

    await writeFile(keyFile, oldKey);
    await home.refused("does not unwrap");
  });

  test("kman will not start while another process holds the database", async (t) => {
    const home = await installed(t);
    const db = new DatabaseSync(join(home.dataDir, "kman.db"));
    t.cleanup(() => db.close());
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT");
    await home.refused("another process holds the database");
  });
});
