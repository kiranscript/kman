import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sentinel } from "./lib/admin.ts";
import { serveWithAdmin } from "./lib/kman.ts";
import { group } from "./lib/suite.ts";

group("upstream", (test) => {
  test("an upstream from a preset survives a restart", async (t) => {
    const { home, server, api } = await serveWithAdmin(t);
    assert.equal((await api.addOpenAI()).host, "api.openai.com");
    const before = await api.getUpstream("openai");
    assert.deepEqual([before.preset, before.preset_version, before.host], ["openai", 1, "api.openai.com"]);
    assert.deepEqual(before.credentials?.map((c) => c.last4), ["WXYZ"]);

    await server.stop();
    const after = await (await home.admin(await home.serve())).getUpstream("openai");
    assert.equal(after.host, before.host);
    assert.deepEqual(after.credentials?.map((c) => c.id), before.credentials!.map((c) => c.id));
  });

  test("a credential reaches no output, log or file in the clear", async (t) => {
    const { home, server, api } = await serveWithAdmin(t);
    const answers = [
      await api.raw("POST", "/upstreams", { body: { name: "openai", preset: "openai", credential: { secret: sentinel } } }),
      await api.raw("GET", "/upstreams"),
      await api.raw("GET", "/upstreams/openai"),
      await api.raw("GET", "/audit"),
      await api.raw("POST", "/credentials", { body: { name: "Bad Name", upstream: "openai", secret: sentinel } }),
    ];
    assert.deepEqual(answers.map((a) => a.status), [201, 200, 200, 200, 400]);
    await server.stop();

    for (const { body } of answers) assert.ok(!body.includes(sentinel), `the admin API returned the credential:\n${body}`);
    assert.ok(!server.logs.includes(sentinel), `the server logged the credential:\n${server.logs}`);
    const files = (await readdir(home.dataDir)).filter((name) => name.startsWith("kman.db"));
    assert.ok(files.length > 0, "there are no database files");
    for (const name of files) {
      assert.ok(!(await readFile(join(home.dataDir, name))).includes(sentinel), `${name} holds the credential in the clear`);
    }
  });

  test("kman will not start with a credential that does not decrypt", async (t) => {
    const { home, server, api } = await serveWithAdmin(t);
    const { id } = (await api.addOpenAI()).credentials![0]!;
    await server.stop();

    const db = new DatabaseSync(join(home.dataDir, "kman.db"));
    const { changes } = db.prepare("UPDATE credentials SET ciphertext = x'00112233' WHERE id = ?").run(id);
    db.close();
    assert.equal(changes, 1);
    await home.refused(id);
  });
});
