import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { serveWithAdmin, type Home } from "./lib/kman.ts";
import { group } from "./lib/suite.ts";

/** Everything the store has on disk, with the files' names. */
async function storeFiles(home: Home): Promise<[name: string, bytes: Buffer][]> {
  const names = (await readdir(home.dataDir)).filter((name) => name.startsWith("kman.db"));
  assert.ok(names.length > 0, "there are no database files");
  return Promise.all(names.map(async (name): Promise<[string, Buffer]> => [name, await readFile(join(home.dataDir, name))]));
}

group("key", (test) => {
  test("plain kman, with one running, prints the dashboard's address and binds nothing", async (t) => {
    const { home, server } = await serveWithAdmin(t);
    const { stdout } = await home.with({ KMAN_ADMIN_URL: `http://${server.admin}` }).mustRun();
    assert.ok(stdout.includes("kman.localhost") && stdout.includes("/ui/"), stdout);
    assert.ok(!stdout.includes("/ui/login/"), `it printed a legacy login link:\n${stdout}`);
  });

  test("a key survives a restart, and its secret is shown once", async (t) => {
    const { home, server, api } = await serveWithAdmin(t);
    await api.addOpenAI();
    const created = await api.createKey({ name: "my-app", upstream: "openai", ttl_seconds: 30 * 86400, note: "billing" });
    const { secret } = created;
    assert.match(secret, /^kmn_[0-9A-Za-z]{8}_[0-9A-Za-z]{49}$/);
    assert.equal(created.sdk_env, "OPENAI_API_KEY");

    const { keys } = await api.listKeys({ name: "my-app" });
    assert.equal(keys.length, 1);
    const key = keys[0]!;
    assert.deepEqual([key.name, key.upstream, key.note], ["my-app", "openai", "billing"]);
    const byId = await api.getKey(key.id);
    for (const field of ["id", "name", "upstream", "note", "expires_at"] as const) assert.equal(byId[field], key[field], field);

    await api.updateKey(key.id, { note: "moved" });
    let seen = "";
    for (const path of ["/keys", "/keys?name=my-app", `/keys/${key.id}`, "/audit"]) {
      const answer = await api.raw("GET", path);
      assert.equal(answer.status, 200, `GET ${path}`);
      seen += answer.body;
    }
    seen += (await home.with({ KMAN_ADMIN_URL: `http://${server.admin}` }).mustRun()).stdout;
    await server.stop();
    seen += server.logs;
    assert.ok(seen.includes(key.id), "what was looked through does not mention the key at all");
    assert.ok(!seen.includes(secret), `the secret was shown again:\n${seen}`);

    const restarted = await home.serve();
    const kept = await (await home.admin(restarted)).getKey(key.id);
    assert.deepEqual([kept.id, kept.note], [key.id, "moved"]);
    await restarted.stop();
    const random = secret.split("_")[2]!.slice(0, 43); // the secret itself, without the key id or checksum
    for (const [name, bytes] of await storeFiles(home)) assert.ok(!bytes.includes(random), `${name} holds the secret`);
  });
});
