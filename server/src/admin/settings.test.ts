import assert from "node:assert/strict";
import { test } from "node:test";
import { bench, owner } from "../../testing/admin.ts";
import { listSettings, putSetting } from "../store/settings.ts";
import { defaultSettings, getSettings, updateSettings, type Settings } from "./settings.ts";

const day = 24 * 60 * 60;

test("a new install has the defaults, or what kman.yaml sets, until an operator changes them", async (t) => {
  const { admin } = await bench(t);
  assert.deepEqual(getSettings(admin, owner), {
    max_key_lifetime_seconds: 365 * day, default_key_ttl_seconds: 90 * day, spend_timezone: "UTC", expose_client_addresses: false,
    learning_period_seconds: 7 * day, soft_budget_defaults: [50, 80, 100], retention: "default", update_check: false,
    trusted_proxies: [], dashboard_trusted_proxies: [],
  });
  const configured = await bench(t, { settingDefaults: { ...defaultSettings, update_check: true, trusted_proxies: ["10.0.0.0/8"] } });
  assert.deepEqual(getSettings(configured.admin, owner).trusted_proxies, ["10.0.0.0/8"]);
  await updateSettings(configured.admin, owner, { trusted_proxies: [] });
  assert.deepEqual([getSettings(configured.admin, owner).trusted_proxies, getSettings(configured.admin, owner).update_check], [[], true]);
});

test("an update changes and audits only what differs, and is published whole", async (t) => {
  const b = await bench(t);
  const want: Settings = { ...defaultSettings, retention: "keep_everything", learning_period_seconds: 0, soft_budget_defaults: [10, 1000] };
  assert.deepEqual(await updateSettings(b.admin, owner, { learning_period_seconds: 0, retention: "keep_everything", soft_budget_defaults: [10, 1000], update_check: false }), want);
  assert.deepEqual(getSettings(b.admin, owner), want);
  assert.deepEqual(
    b.audit().map((e) => [e.action, e.targetKind, e.targetId, e.beforeJSON, e.afterJSON]),
    [
      ["settings.set", "setting", "soft_budget_defaults", "[50,80,100]", "[10,1000]"],
      ["settings.set", "setting", "learning_period", "604800", "0"],
      ["settings.set", "setting", "retention", '"default"', '"keep_everything"'],
    ],
  );
  assert.deepEqual(b.published.map(({ settings }) => settings), [want]);
  await updateSettings(b.admin, owner, { retention: "keep_everything" });
  assert.equal(b.published.length, 1);
});

test("a lifetime and a TTL can move together", async (t) => {
  const { admin } = await bench(t);
  await assert.rejects(updateSettings(admin, owner, { max_key_lifetime_seconds: 30 * day }), { message: "default_key_ttl must not exceed max_key_lifetime" });
  assert.equal((await updateSettings(admin, owner, { max_key_lifetime_seconds: 30 * day, default_key_ttl_seconds: 30 * day })).default_key_ttl_seconds, 30 * day);
});

test("a bad value is refused and changes nothing", async (t) => {
  const b = await bench(t);
  const cases: [Partial<Settings>, string][] = [
    [{}, "the update names no setting"],
    [{ max_key_lifetime_seconds: 3650 * day + 1 }, "max_key_lifetime must be between 1 hour and 3650 days"],
    [{ default_key_ttl_seconds: 3599 }, "default_key_ttl must be between 1 hour and 3650 days"],
    [{ spend_timezone: "" }, "spend_timezone must name an IANA time zone, such as UTC or Europe/Berlin"],
    [{ spend_timezone: "Local" }, "spend_timezone must name an IANA time zone, such as UTC or Europe/Berlin"],
    ...["Mars/Olympus", "+01:00", "europe/berlin", "utc"].map((zone): [Partial<Settings>, string] => [{ spend_timezone: zone }, `spend_timezone "${zone}" is not a time zone kman knows`]),
    [{ learning_period_seconds: 90 * day + 1 }, "learning_period must be between 0 (none) and 90 days"],
    [{ learning_period_seconds: -1 }, "learning_period must be between 0 (none) and 90 days"],
    [{ soft_budget_defaults: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }, "soft_budget_defaults holds at most 10 percentages"],
    ...[[0], [50, 50], [80, 50], [1001]].map((soft_budget_defaults): [Partial<Settings>, string] => [{ soft_budget_defaults }, "soft_budget_defaults must be rising percentages from 1 to 1000"]),
    [{ retention: "forever" }, 'retention "forever" must be default or keep_everything'],
    [{ trusted_proxies: ["10.0.0.0/8", "x"] }, 'trusted_proxies "x": use an address or a network such as 10.0.0.0/8'],
    [{ dashboard_trusted_proxies: ["x"] }, 'dashboard_trusted_proxies "x": use an address or a network such as 10.0.0.0/8'],
  ];
  for (const [update, message] of cases) await assert.rejects(updateSettings(b.admin, owner, update), { code: "invalid", message });
  assert.deepEqual([b.published, b.audit(), b.settings()], [[], [], defaultSettings]);
  for (const zone of ["Europe/Berlin", "Asia/Kolkata", "Asia/Calcutta", "Etc/UTC", "America/Argentina/Buenos_Aires"]) await updateSettings(b.admin, owner, { spend_timezone: zone });
});

test("a newer kman's setting is left alone, and one that can't be read is named", async (t) => {
  const b = await bench(t);
  const put = (key: string, json: string) => b.store.do((tx) => putSetting(tx, key, json, 1));
  put("from_the_future", "{}");
  put("trusted_proxies", "null");
  assert.deepEqual(b.settings(), defaultSettings);
  await updateSettings(b.admin, owner, { update_check: true });
  assert.equal(b.store.do(listSettings).get("from_the_future"), "{}");
  put("retention", "7");
  assert.throws(b.settings, { message: "admin: setting retention holds 7: it is not a string" });
});
