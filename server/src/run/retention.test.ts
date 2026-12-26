// The built executable deletes what is past its time as the retention setting says, also when that changes while it runs.
import assert from "node:assert/strict";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { administered, json, type Api } from "../../testing/dashboard.ts";
import { install, serve, type Install } from "../../testing/install.ts";
import { exe } from "../../testing/kman.ts";

const dayMs = 24 * 3600 * 1000;
const [past, recent] = [2500, 3]; // events, of which the first are pruned in more than one step

// An install whose retention setting is this, with events of 40 days and of 1 day ago.
function kept(t: TestContext, retention: string): Install {
  const home = install(t, "v0.4.0.db");
  const db = new DatabaseSync(path.join(home.data, "kman.db"));
  db.prepare("INSERT INTO settings (key, value_json, updated_at, generation) VALUES ('retention', ?, 1767225600000, 1)").run(JSON.stringify(retention));
  db.exec("DELETE FROM events");
  const add = db.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO events (ts, kind, operation, status) SELECT ?, 'request', 'GET /v1/models', 200 FROM n");
  add.run(past, Date.now() - 40 * dayMs);
  add.run(recent, Date.now() - dayMs);
  db.close();
  return home;
}

const events = async (api: Api) => {
  const { events, more } = json<{ events: unknown[]; more: boolean }>(await api("GET", "/events?limit=1000"));
  return more ? "more" : events.length;
};
type Entry = { actor: string; action: string; after?: unknown };
const prunes = async (api: Api) => json<{ entries: Entry[] }>(await api("GET", "/audit?action=data.prune")).entries.map(({ actor, after }) => [actor, after]);

async function pruned(t: TestContext, file: string) {
  const kman = serve(t, kept(t, "keep_everything"), [], file);
  const api = await administered(kman);
  assert.deepEqual([await events(api), await prunes(api)], ["more", []]);
  json(await api("PATCH", "/settings", { retention: "default" }));
  while ((await events(api)) === "more") await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(await events(api), recent);
  assert.match((await kman.logged(/msg="retention pruned".*/))[0], new RegExp(`events=${past} `));
  return prunes(api);
}

test("retention that is turned on while kman runs deletes what is past its time, and says so in the audit log", { timeout: 30_000 }, async (t) => {
  const go = process.env["KMAN_GO_BIN"];
  const [ours, theirs] = await Promise.all([pruned(t, exe), go && pruned(t, go)]);
  assert.equal(ours.length, 1);
  assert.equal(ours[0][0], "system:retention");
  if (theirs) assert.deepEqual(ours, theirs, "as Go records it");
});

test("kman prunes when it starts, unless the setting keeps everything", { timeout: 30_000 }, async (t) => {
  const [on, off] = await Promise.all(["default", "keep_everything"].map(async (setting) => {
    const kman = serve(t, kept(t, setting));
    return { kman, api: await administered(kman) };
  }));
  await on.kman.logged(/msg="retention pruned"/);
  assert.deepEqual([await events(on.api), await events(off.api), await prunes(off.api)], [recent, "more", []]);
});
