import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { day, install, noon, type Install } from "../../testing/alerts.ts";
import { keyById, updateKey } from "../store/keys.ts";
import { dollars } from "./budgets.ts";

const capped = `{"daily_cap_micro":10000000}`; // $10
const minute = 60_000;

// An install with one channel, whose checks run every minute.
async function watched(t: TestContext, now = noon, timeZone = "UTC", options: Parameters<typeof install>[2] = {}): Promise<Install> {
  const i = install(t, now, options);
  i.channel("hooks", { minSeverity: "medium" });
  await i.start(timeZone);
  return i;
}

const has = (body: string, ...words: string[]) => {
  for (const word of words) assert.ok(body.includes(word), `the alert lacks ${word}: ${body}`);
};

test("a day's spend that passes a percentage of its cap alerts once for the day, and again the next day", async (t) => {
  const i = await watched(t);
  i.key("abcd1234", "my-app", capped);
  i.spent("abcd1234", "2026-11-04", 4_000_000);
  await i.pass(minute);
  assert.deepEqual(i.bodies("hooks"), []);
  i.spent("abcd1234", "2026-11-04", 4_500_000);
  await i.pass(minute);
  const [first, ...rest] = i.bodies("hooks");
  assert.equal(rest.length, 0);
  has(first, "[MEDIUM] my-app has used 80% of its daily cap", "abcd1234", "Period: 2026-11-04", "Spent: $8.50", "Limit: $10 (daily cap)", "/ui/keys/abcd1234");
  i.spent("abcd1234", "2026-11-04", 100_000);
  await i.pass(60 * minute);
  assert.equal(i.got("hooks").length, 1);
  i.spent("abcd1234", "2026-11-05", 6_000_000);
  await i.pass(12 * 60 * minute, minute);
  assert.equal(i.got("hooks").length, 2);
  has(i.bodies("hooks")[1], "50%", "2026-11-05");
});

test("spend that jumps past several percentages alerts once, for the highest, also after a restart", async (t) => {
  const i = await watched(t);
  i.key("abcd1234", "my-app", capped);
  i.spent("abcd1234", "2026-11-04", 10_200_000);
  await i.pass(minute);
  assert.equal(i.got("hooks").length, 1);
  has(i.bodies("hooks")[0], "HIGH", "100%");
  await i.restart();
  await i.pass(5 * minute);
  assert.equal(i.got("hooks").length, 1);
});

test("a key's own percentages and soft budget stand in for the install's and the cap", async (t) => {
  let defaults: number[] = [];
  const i = await watched(t, noon, "UTC", { softBudgets: () => defaults });
  i.key("aaaa0001", "plain", capped);
  i.key("bbbb0001", "own", `{"monthly_budget_micro":100000000,"soft_budget_percents":[10,95]}`);
  i.key("cccc0001", "both", `{"daily_cap_micro":10000000,"daily_budget_micro":5000000,"soft_budget_percents":[100]}`);
  i.spent("aaaa0001", "2026-11-04", 3_000_000);
  i.spent("bbbb0001", "2026-11-01", 11_000_000);
  i.spent("cccc0001", "2026-11-04", 5_000_000);
  await i.pass(minute);
  assert.equal(i.got("hooks").length, 2); // of the install's own there are none
  has(i.bodies("hooks")[0], "own has used 10% of its monthly soft budget", "2026-11", "$100 (monthly soft budget)");
  has(i.bodies("hooks")[1], "both has used 100% of its daily soft budget", "$5 (daily soft budget)");
  defaults = [25, 40]; // a change of the setting holds from the next check on
  await i.pass(minute);
  assert.equal(i.got("hooks").length, 3);
  has(i.bodies("hooks")[2], "plain has used 25%");
});

test("a warning follows a channel's switch and its minimum severity", async (t) => {
  const i = install(t);
  i.channel("off", { lifecycleAlerts: false });
  i.channel("high", { minSeverity: "high" });
  i.key("abcd1234", "my-app", capped);
  await i.start();
  i.spent("abcd1234", "2026-11-04", 8_500_000);
  await i.pass(minute);
  assert.deepEqual([i.bodies("off"), i.bodies("high")], [[], []]);
  i.spent("abcd1234", "2026-11-04", 2_000_000);
  await i.pass(minute);
  assert.deepEqual([i.got("off").length, i.got("high").length], [0, 1]);
  has(i.bodies("high")[0], "100%");
});

test("only an active standard key warns, and one with a policy that can't be read stops no other", async (t) => {
  const i = await watched(t);
  const expiresAt = noon + day / 2; // and so of its expiry, too
  i.key("dis00001", "disabled", capped, { expiresAt });
  i.key("rev00001", "revoked", capped, { expiresAt });
  i.key("can00001", "canary", capped, { kind: "canary", expiresAt });
  i.key("bad00001", "unreadable", `{"nope":1}`);
  i.key("good0001", "fine", capped);
  i.store.do((tx) => [
    updateKey(tx, { ...keyById(tx, "dis00001"), status: "disabled", disabledAt: noon }),
    updateKey(tx, { ...keyById(tx, "rev00001"), status: "revoked", revokedAt: noon }),
  ]);
  for (const id of ["dis00001", "rev00001", "can00001", "bad00001", "good0001"]) i.spent(id, "2026-11-04", 9_000_000);
  await i.pass(minute);
  assert.equal(i.got("hooks").length, 1);
  has(i.bodies("hooks")[0], "fine", "good0001");
  assert.match(i.logged.join(""), /level=WARN msg="alerts: a key's policy could not be read, so it has no spend warnings" key=bad00001 err=/);
});

test("a day begins at midnight in the spend_timezone", async (t) => {
  const i = await watched(t, Date.UTC(2026, 10, 4, 23, 30), "Europe/Berlin"); // half past midnight on the 5th there
  i.key("abcd1234", "my-app", capped);
  i.spent("abcd1234", "2026-11-05", 9_000_000);
  await i.pass(minute);
  assert.equal(i.got("hooks").length, 1);
});

test("a month on course to pass its cap alerts once, before it does", async (t) => {
  const i = await watched(t, Date.UTC(2026, 10, 18, 12));
  i.key("abcd1234", "my-app", `{"monthly_cap_micro":100000000}`);
  i.key("cheap001", "cheap", `{"monthly_cap_micro":100000000}`);
  i.key("over0001", "over", `{"monthly_cap_micro":100000000,"soft_budget_percents":[100]}`);
  for (let on = 11; on <= 17; on++) {
    i.spent("abcd1234", `2026-11-${on}`, 7_000_000); // 49, and 7 for each of the 12 days left
    i.spent("cheap001", `2026-11-${on}`, 2_000_000);
  }
  i.spent("over0001", "2026-11-17", 120_000_000);
  await i.pass(minute);
  assert.equal(i.got("hooks").length, 2);
  const [projected, over] = i.bodies("hooks");
  has(projected, "[MEDIUM] my-app is projected to pass its monthly cap", "Period: 2026-11", "Projected: $133", "Limit: $100 (monthly cap)", "Spent so far: $49", "Daily average, last 7 days: $7", "Days left: 12");
  has(over, "over has used 100% of its monthly cap"); // which needs no projection
  i.spent("abcd1234", "2026-11-18", 400_000);
  await i.pass(120 * minute);
  assert.equal(i.got("hooks").length, 2);
});

test("a projection reads back across the start of the month, and holds a soft budget", async (t) => {
  const i = await watched(t, Date.UTC(2026, 11, 2, 12));
  i.key("abcd1234", "my-app", `{"monthly_budget_micro":100000000}`);
  for (const on of ["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01"]) i.spent("abcd1234", on, 10_000_000);
  await i.pass(minute);
  assert.equal(i.got("hooks").length, 1);
  has(i.bodies("hooks")[0], "projected to pass its monthly soft budget", "$300", "Spent so far: $10\\n", "Days left: 29", "Period: 2026-12");
});

test("a key about to expire alerts at 7 days, at 1 day and when it has expired, and again when its expiry moves", async (t) => {
  const i = await watched(t, noon);
  const expiresAt = noon + 8 * day;
  i.key("abcd1234", "my-app", `{}`, { expiresAt });
  const titles = () => i.bodies("hooks").map((body) => /\*(.*?)\*/.exec(body)![1]);
  const seen = ["[MEDIUM] my-app expires within 7 days", "[HIGH] my-app expires within a day", "[HIGH] my-app has expired"];
  await i.pass(minute);
  assert.deepEqual(titles(), []);
  await i.pass(2 * day, 10 * minute);
  assert.deepEqual(titles(), seen.slice(0, 1));
  has(i.bodies("hooks")[0], "Expires: 2026-11-12 12:00 UTC", "PATCH /admin/v1/keys/abcd1234");
  await i.pass(5.5 * day, 10 * minute);
  assert.deepEqual(titles(), seen.slice(0, 2));
  await i.pass(day, 10 * minute);
  assert.deepEqual(titles(), seen);
  has(i.bodies("hooks")[2], "Effect: its requests are refused with key_expired");
  i.store.do((tx) => updateKey(tx, { ...keyById(tx, "abcd1234"), expiresAt: Date.now() + 3 * day }));
  await i.pass(minute);
  assert.deepEqual(titles(), [...seen, seen[0]]);
});

test("a key made for two hours is not warned of a week ahead", async (t) => {
  const i = await watched(t);
  i.key("abcd1234", "my-app", `{}`, { createdAt: noon, expiresAt: noon + 2 * 60 * minute });
  await i.pass(10 * minute);
  assert.equal(i.got("hooks").length, 0);
  await i.pass(120 * minute, minute);
  assert.equal(i.got("hooks").length, 1);
  has(i.bodies("hooks")[0], "has expired");
});

test("a warning that no channel got is owed to one that is added later", async (t) => {
  const i = install(t, Date.UTC(2026, 10, 11, 12));
  i.key("abcd1234", "my-app", `{"monthly_cap_micro":100000000}`, { expiresAt: Date.UTC(2026, 10, 8, 12) });
  for (let on = 4; on <= 10; on++) i.spent("abcd1234", `2026-11-${String(on).padStart(2, "0")}`, 8_000_000);
  await i.start();
  i.channel("deaf", { lifecycleAlerts: false });
  await i.pass(minute);
  i.channel("hooks", { minSeverity: "medium" });
  await i.pass(2 * minute);
  assert.equal(i.got("deaf").length, 0);
  assert.deepEqual(i.bodies("hooks").map((body) => /\] (.*?)\*/.exec(body)![1]).sort(), ["my-app has expired", "my-app has used 50% of its monthly cap", "my-app is projected to pass its monthly cap"]);
});

test("the checks end when kman does", async (t) => {
  const i = await watched(t);
  i.key("abcd1234", "my-app", capped);
  i.alerts.stop();
  i.spent("abcd1234", "2026-11-04", 9_000_000);
  await i.pass(60 * minute);
  assert.deepEqual([i.got("hooks").length, i.outbox("hooks").pending], [0, 0]);
});

test("money is shown with no more digits than it takes", () => {
  assert.deepEqual([10_000_000n, 8_500_000n, 25_000n, 1n, 0n, 1_230_000n, 9_007_199_254_740_993_000_001n].map(dollars), ["$10", "$8.50", "$0.025", "$0.000001", "$0", "$1.23", "$9007199254740993.000001"]);
});
