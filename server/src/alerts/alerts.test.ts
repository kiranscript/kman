import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test, type TestContext } from "node:test";
import { answer, hang, install, noon, sample, type Got, type Install } from "../../testing/alerts.ts";
import { anEvent } from "../../testing/events.ts";
import { enqueueAlert } from "../store/alerts.ts";
import { appendAudit } from "../store/audit.ts";
import { createCredential } from "../store/credentials.ts";
import { createUpstream } from "../store/upstreams.ts";
import { auditAlert } from "./audit.ts";
import { readAlert } from "./alert.ts";

const minute = 60_000;
const hour = 60 * minute;

const verify = (got: Got, secret = "kmwhsec_s3cret") => {
  const mac = createHmac("sha256", secret).update(`${got.headers["X-Kman-Timestamp"]}.${got.body}`).digest("hex");
  return got.headers["X-Kman-Signature"] === `v1=${mac}`;
};

const audited = (i: Install, action: string, targetKind: string, targetId: string, more: Partial<Parameters<typeof appendAudit>[1]> = {}) => {
  i.store.do((tx) => {
    const entry = appendAudit(tx, { ts: noon, actor: "owner", action, targetKind, targetId, incidentId: 0, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "", ...more });
    i.alerts.alertAudit(tx, entry);
  });
  i.alerts.wake();
};

const withUpstream = (i: Install, name: string, credential: string): string =>
  i.store.do((tx) => {
    const up = createUpstream(tx, {
      name, preset: "openai", presetVersion: 1, profile: "openai", host: "api.openai.com", port: 443, tls: true, serverName: "",
      pathAllowlistJSON: `["/v1/"]`, injectUsage: true, authJSON: "{}", sdkEnv: "", sdkBasePath: "", priceMultiplierPPM: 1_000_000, createdAt: noon,
    });
    createCredential(tx, { id: `cr_${name}`, upstreamId: up.id, name: credential, ciphertext: Buffer.from("sealed"), nonce: Buffer.from("n"), dataKeyId: "dek_1", last4: "1234", createdAt: noon });
    return up.id;
  });

const refused = (upstreamId: string, status = 401) => anEvent({ time: noon, kind: "request", keyId: "abcd1234", clientIP: "203.0.113.7", upstreamId, operation: "POST /v1/chat/completions", status });

const disabledUse = (keyId: string, more: Partial<ReturnType<typeof anEvent>> = {}) =>
  anEvent({ time: noon, kind: "blocked", keyId, clientIP: "203.0.113.7", operation: "POST /v1/chat/completions", status: 403, blockedCode: "key_disabled", priority: true, ...more });

async function ready(t: TestContext, options: Parameters<typeof install>[2] = {}) {
  const i = install(t, noon, options);
  await i.start();
  return i;
}

test("an alert reaches a Slack channel with mrkdwn escaping, key, rules, evidence, link and commands", async (t) => {
  const i = await ready(t, { dashboardURL: () => "https://kman.example.com///" });
  i.channel("slack", { minSeverity: "medium" });
  i.notify({
    keyId: "abcd1234", keyName: "a & <b > c", incidentId: 17, rules: ["new_country", "new_client"],
    evidence: [{ label: "Actor", value: "<owner&co>" }], commands: ["run <this>"],
  });
  await i.pass(0);
  const [got] = i.got("slack");
  assert.equal(got.headers["Content-Type"], "application/json");
  assert.equal(got.headers["User-Agent"], "kman");
  assert.equal(got.url, "https://slack.test/hook/TOKEN-slack");
  const { text } = JSON.parse(got.body) as { text: string };
  assert.equal(
    text,
    "*[HIGH] Key ci-bot was disabled*\nKey: a &amp; &lt;b &gt; c (abcd1234)\nRules: new_country, new_client\nActor: &lt;owner&amp;co&gt;\nIncident: https://kman.example.com/ui/incidents/17\n```\nrun &lt;this&gt;\n```",
  );
  assert.deepEqual(i.outbox("slack"), { pending: 0, failed: 0, delivered: 1, lastError: "" });
});

test("a webhook gets version 1 JSON signed with the channel's secret, and no secret or link when unset", async (t) => {
  const i = await ready(t, { dashboardURL: () => "" });
  i.channel("hook", { kind: "webhook", minSeverity: "medium" });
  i.notify({ keyName: "", incidentId: 17, evidence: [], commands: [] });
  await i.pass(0);
  const [got] = i.got("hook");
  assert.equal(verify(got), true);
  assert.equal(got.headers["X-Kman-Timestamp"], String(Math.floor(noon / 1000)));
  assert.ok(got.headers["X-Kman-Delivery"] !== "");
  assert.ok(!got.body.includes("kmwhsec_s3cret") && !got.body.includes("TOKEN-hook") && !got.body.includes("dashboard_url"));
  const body = JSON.parse(got.body) as Record<string, unknown>;
  assert.deepEqual(body, {
    version: 1, id: got.headers["X-Kman-Delivery"], kind: "audit", severity: "high", time: "2026-11-04T12:00:00Z",
    title: "Key ci-bot was disabled", key: { id: "abcd1234" }, incident_id: 17, evidence: [], commands: [],
  });
});

test("a channel takes alerts at its minimum severity and above, and warnings follow lifecycleAlerts", async (t) => {
  const i = await ready(t);
  i.channel("low", { minSeverity: "low" });
  i.channel("high", { minSeverity: "high" });
  i.channel("nowarn", { minSeverity: "low", lifecycleAlerts: false });
  for (const severity of ["low", "medium", "high", "critical"] as const) i.notify({ severity });
  i.notify({ kind: "budget", severity: "critical", warning: true });
  await i.pass(0);
  assert.deepEqual([i.got("low").length, i.got("high").length, i.got("nowarn").length], [5, 3, 4]);
});

test("a failed alert retries with exponential backoff capped at 15 min and honours Retry-After", async (t) => {
  const i = await ready(t);
  i.channel("flaky");
  let tries = 0;
  i.hosts.set("flaky.test", () => {
    tries++;
    if (tries <= 10) return answer(tries === 1 ? 408 : 503);
    if (tries === 11) return answer(429, "1800");
    return answer(200);
  });
  i.notify();
  await i.pass(3 * hour, 5000);
  const times = i.got("flaky").map(({ at }) => at - noon);
  assert.equal(times.length, 12);
  const gaps = times.slice(1).map((at, idx) => at - times[idx]);
  assert.deepEqual(gaps, [5000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 640_000, 900_000, 900_000, 1_800_000]);
  assert.deepEqual(i.outbox("flaky"), { pending: 0, failed: 0, delivered: 1, lastError: "" });
});

test("a 3xx or 4xx refusal fails permanently without retrying, and an alert gives up after 24h", async (t) => {
  const i = await ready(t);
  i.channel("gone");
  i.channel("down");
  i.hosts.set("gone.test", () => answer(404));
  i.hosts.set("down.test", () => answer(503));
  i.notify();
  await i.pass(25 * hour, minute);
  assert.equal(i.got("gone").length, 1);
  assert.equal(i.outbox("gone").failed, 1);
  assert.equal(i.outbox("gone").lastError, "the channel answered 404 Not Found");
  assert.equal(i.outbox("down").failed, 1);
  assert.equal(i.outbox("down").pending, 0);
  assert.match(i.outbox("down").lastError, /^given up after 24h0m0s: the channel answered 503/);
  const attempts = i.got("down").length;
  await i.pass(hour, minute);
  assert.equal(i.got("down").length, attempts);
});

test("a transport error never records the channel's address or secret", async (t) => {
  const i = await ready(t);
  i.channel("broken");
  i.hosts.set("broken.test", () => {
    throw new Error("dial: connect: connection refused");
  });
  i.notify();
  await i.pass(0);
  const { pending, lastError } = i.outbox("broken");
  assert.equal(pending, 1);
  assert.equal(lastError, "could not reach the channel: dial: connect: connection refused");
  assert.ok(!lastError.includes("TOKEN-broken") && !lastError.includes("broken.test") && !lastError.includes("https://"));
});

test("an outbox alert survives a restart and an in-flight alert stays pending on stop", async (t) => {
  const i = install(t);
  i.channel("hooks");
  i.notify();
  assert.equal(i.got("hooks").length, 0); // not started yet
  await i.restart();
  assert.equal(i.got("hooks").length, 1);

  i.hosts.set("hooks.test", hang);
  i.notify();
  await i.pass(0);
  assert.equal(i.got("hooks").length, 2);
  i.alerts.stop();
  assert.deepEqual(i.outbox("hooks"), { pending: 1, failed: 0, delivered: 1, lastError: "" });
});

test("a hung channel delays neither healthy channels nor recovery when it answers again", async (t) => {
  const i = await ready(t);
  i.channel("hung");
  i.channel("ok");
  i.channel("hook", { kind: "webhook" });
  i.hosts.set("hung.test", hang);
  const total = 120;
  i.store.do((tx) => {
    for (let n = 0; n < total; n++) i.alerts.notify(tx, { ...sample, priority: n % 7 === 0 });
  });
  i.alerts.wake();
  await i.pass(0);
  assert.equal(i.got("ok").length, total);
  assert.equal(i.got("hook").length, total);
  assert.equal(i.outbox("hung").pending, total);

  i.hosts.delete("hung.test");
  await i.pass(minute, 5000);
  assert.equal(i.outbox("hung").delivered, total);
  assert.equal(i.outbox("hung").pending, 0);
});

test("a removed channel stops receiving and cancels a hung attempt at once", async (t) => {
  const i = await ready(t);
  i.channel("temp");
  i.hosts.set("temp.test", hang);
  i.notify();
  await i.pass(0);
  assert.equal(i.got("temp").length, 1);
  i.store.do((tx) => tx.run("delete", "UPDATE alert_channels SET deleted_at = ? WHERE id = 'ch_temp'", noon));
  i.alerts.wake();
  i.notify();
  await i.pass(minute, 5000);
  assert.equal(i.got("temp").length, 1);
  i.alerts.stop();
});

test("test and removing bypass the outbox, minSeverity and lifecycleAlerts, and report errors without quoting the address", async (t) => {
  const i = install(t);
  i.channel("quiet", { minSeverity: "critical", lifecycleAlerts: false });
  assert.equal(await i.alerts.test("ch_quiet"), "");
  assert.equal(i.got("quiet").length, 1);
  assert.match(i.bodies("quiet")[0], /kman test alert/);
  assert.deepEqual(i.outbox("quiet"), { pending: 0, failed: 0, delivered: 0, lastError: "" });

  i.hosts.set("quiet.test", () => answer(404));
  const notFound = await i.alerts.test("ch_quiet");
  assert.ok(notFound.includes("404") && !notFound.includes("TOKEN-quiet"));

  i.hosts.set("quiet.test", hang);
  const timeout = i.alerts.test("ch_quiet");
  await i.pass(10_000, 1000);
  assert.equal(await timeout, "no answer within 10s");

  i.hosts.delete("quiet.test");
  assert.equal(await i.alerts.removing("ch_quiet", "owner", "192.0.2.5", 5000), "");
  const farewell = i.bodies("quiet").at(-1)!;
  for (const want of ["This alert channel is being removed", "Actor: owner", "Action: alert_channel.delete", "From: 192.0.2.5"]) {
    assert.ok(farewell.includes(want), `${want}: ${farewell}`);
  }
});

test("audit alerts follow severity table, omit before/after, and include target-specific commands", async (t) => {
  const i = await ready(t);
  i.channel("med", { minSeverity: "medium" });
  i.channel("high", { minSeverity: "high" });
  i.channel("crit", { minSeverity: "critical" });
  i.key("abcd1234", "ci-bot", "{}");
  i.key("cafe0001", "decoy", "{}", { kind: "canary" });
  audited(i, "key.disable", "key", "abcd1234", { actor: "system:detect", clientIP: "203.0.113.9", beforeJSON: `{"note":"before-mark"}`, afterJSON: `{"note":"after-mark"}` });
  audited(i, "canary.reset", "canary", "cafe0001");
  audited(i, "alert_channel.create", "alert_channel", "ch_2");
  audited(i, "alert_channel.delete", "alert_channel", "ch_2");
  audited(i, "settings.set", "settings", "install");
  audited(i, "something.new", "x", "y");
  await i.pass(0);
  assert.equal(i.got("crit").length, 0);
  assert.deepEqual(i.got("high").length, 2);
  const med = i.bodies("med").join("\n");
  for (const want of ["ci-bot", "abcd1234", "system:detect", "203.0.113.9", "/ui/keys/abcd1234", "POST /admin/v1/keys/abcd1234/enable", "/ui/canaries", "GET /admin/v1/canaries/cafe0001", "/ui/alerts", "GET /admin/v1/channels", "/ui/audit"]) {
    assert.ok(med.includes(want), want);
  }
  assert.ok(!med.includes("before-mark") && !med.includes("after-mark") && !med.includes("settings.set") && !med.includes("something.new"));

  const built = i.store.do((tx) => ({
    incident: auditAlert(tx, { id: 1, ts: noon, actor: "owner", action: "incident.resolve", targetKind: "incident", targetId: "9", incidentId: 9, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" }),
    source: auditAlert(tx, { id: 2, ts: noon, actor: "owner", action: "known_source.create", targetKind: "known_source", targetId: "ks_1", incidentId: 0, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" }),
    token: auditAlert(tx, { id: 3, ts: noon, actor: "owner", action: "admin_token.create", targetKind: "admin_token", targetId: "tok", incidentId: 0, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" }),
  }));
  assert.ok(built.incident.commands[0].includes("/ui/incidents/9"));
  assert.ok(built.source.commands[0].includes("/ui/known-sources"));
  assert.ok(built.token.commands[0].includes("/ui/settings/tokens"));
});

test("disabled-key priority alerts scrub hostile fields, omit path, ignore non-disabled non-canary, and throttle 10 min", async (t) => {
  const i = await ready(t);
  i.channel("hooks", { minSeverity: "medium" });
  i.key("abcd1234", "ci-bot", "{}");
  i.key("beef5678", "other", "{}");
  const hostile = disabledUse("abcd1234", { operation: "EVIL /v1/sk-FAKESECRET", country: "bad", asn: 64500, asOrg: `Org\nCmd:${"x".repeat(100)}`, client: "curl/8" });
  i.alerts.urgent([
    disabledUse("", {}),
    disabledUse("abcd1234", { blockedCode: "rate_limited" }),
    disabledUse("abcd1234", { blockedCode: "invalid_key" }),
    hostile,
    ...Array.from({ length: 4 }, () => disabledUse("abcd1234")),
  ]);
  await i.pass(0);
  assert.equal(i.got("hooks").length, 1);
  const first = i.bodies("hooks")[0];
  assert.ok(first.includes("[HIGH] A disabled key was used") && first.includes("ci-bot") && first.includes("AS64500") && first.includes("curl/8"));
  assert.ok(!first.includes("FAKESECRET") && !first.includes("EVIL") && !first.includes("Country:") && !first.includes("\\nCmd:") && first.split("x").length - 1 <= 65);
  await i.pass(11 * minute, minute);
  i.alerts.urgent([disabledUse("abcd1234"), disabledUse("beef5678")]);
  await i.pass(0);
  assert.equal(i.got("hooks").length, 3);
  assert.ok(i.bodies("hooks")[1].includes("4 more uses since the last alert") && i.bodies("hooks")[1].includes("Method: POST"));
  assert.ok(i.bodies("hooks")[2].includes("other"));
});

test("upstream 401 credential warnings respect lifecycleAlerts, ignore non-upstream 401s, and throttle 1 hour", async (t) => {
  const i = await ready(t);
  i.channel("on", { minSeverity: "medium", lifecycleAlerts: true });
  i.channel("off", { minSeverity: "low", lifecycleAlerts: false });
  const openai = withUpstream(i, "openai", "main");
  const anthropic = withUpstream(i, "anthropic", "work");
  i.alerts.refusals([
    refused(openai, 200),
    refused(openai, 429),
    anEvent({ ...refused(openai, 401), kind: "blocked", blockedCode: "invalid_key" }),
    refused("", 401),
    refused("up_gone", 401),
  ]);
  await i.pass(0);
  assert.equal(i.got("on").length, 0);
  i.alerts.refusals([refused(openai), refused(openai), refused(openai), refused(anthropic)]);
  await i.pass(0);
  assert.deepEqual([i.got("on").length, i.got("off").length], [2, 0]);
  assert.ok(i.bodies("on")[0].includes("openai refused kman's credential") && i.bodies("on")[0].includes("PATCH /admin/v1/credentials/main"));
  await i.pass(hour + minute, minute);
  i.alerts.refusals([refused(openai)]);
  await i.pass(0);
  assert.equal(i.got("on").length, 3);
  assert.ok(i.bodies("on")[2].includes("2 more refusals since the last alert"));
});

test("with no channel configured nothing calls send (ADR 0008)", async (t) => {
  let called = 0;
  const i = install(t, noon, {
    send: async () => {
      called++;
      return answer(200);
    },
  });
  await i.start();
  i.key("abcd1234", "ci-bot", `{"daily_cap_micro":1000000}`);
  i.spent("abcd1234", "2026-11-04", 2_000_000);
  const up = withUpstream(i, "openai", "main");
  i.notify();
  i.alerts.urgent([disabledUse("abcd1234")]);
  i.alerts.refusals([refused(up)]);
  await i.pass(2 * minute, minute);
  assert.equal(called, 0);
});

test("corrupt payloads fail permanently, missing/corrupt configs stay pending, and Go outbox JSON parses", async (t) => {
  const goAlert = readAlert(`{"kind":"audit","severity":"high","title":"From Go","time":"2026-11-04T04:00:00.123456789-08:00"}`);
  assert.deepEqual([goAlert.kind, goAlert.severity, goAlert.title, goAlert.time, goAlert.evidence, goAlert.commands], ["audit", "high", "From Go", noon + 123, [], []]);

  const i = await ready(t);
  i.channel("bad");
  i.store.do((tx) => enqueueAlert(tx, { channelId: "ch_bad", kind: "audit", incidentId: 0, priority: false, payload: "{not json", createdAt: noon }));
  await i.pass(0);
  assert.equal(i.outbox("bad").failed, 1);
  assert.equal(i.outbox("bad").lastError, "the alert in the outbox cannot be read");

  i.alerts.open("ch_bad", Buffer.from("{not json"));
  i.notify();
  await i.pass(0);
  assert.equal(i.outbox("bad").pending, 1);
  assert.equal(i.outbox("bad").lastError, "the channel's address is not loaded");

  i.alerts.close("ch_bad");
  assert.equal(await i.alerts.test("ch_bad"), "the channel's address is not loaded");
});

test("reload stops old couriers, wipes old channel configs, opens restored channels, and restarts delivery", async (t) => {
  const i = await ready(t);
  i.channel("old");
  const oldConfig = Buffer.from(JSON.stringify({ url: "https://old.test/hook/OLD" }));
  i.alerts.open("ch_old", oldConfig);
  i.store.do((tx) => tx.run("del", "DELETE FROM alert_channels WHERE id = 'ch_old'"));
  i.channel("restored");
  const restoredConfig = Buffer.from(JSON.stringify({ url: "https://restored.test/hook/RESTORED" }));
  i.alerts.reload([["ch_restored", restoredConfig]]);
  assert.equal(oldConfig.every((b) => b === 0), true, "old config was wiped");
  i.notify();
  await i.pass(0);
  assert.equal(i.got("old").length, 0);
  assert.equal(i.got("restored").length, 1);
});

test("regression F7: a hung channel neither drops nor delays other channels' alerts", async (t) => {
  const i = await ready(t);
  i.channel("hung", { minSeverity: "low" });
  i.channel("ok", { minSeverity: "low" });
  i.channel("hook", { kind: "webhook", minSeverity: "low" });
  i.hosts.set("hung.test", hang);
  const total = 300;
  i.store.do((tx) => {
    for (let n = 0; n < total; n++) i.alerts.notify(tx, { ...sample, priority: n % 7 === 0 });
  });
  i.alerts.wake();
  await i.pass(0);
  assert.equal(i.got("ok").length, total);
  assert.equal(i.got("hook").length, total);
  assert.deepEqual(i.outbox("hung"), { pending: total, failed: 0, delivered: 0, lastError: "" });

  i.hosts.delete("hung.test");
  await i.pass(minute, 5000);
  assert.deepEqual(i.outbox("hung"), { pending: 0, failed: 0, delivered: total, lastError: "" });
});

test("a priority alert preempts an ordinary backlog and disabled-key alerts scrub bidi format characters", async (t) => {
  const i = await ready(t);
  i.channel("slack", { minSeverity: "low" });
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let calls = 0;
  i.hosts.set("slack.test", async () => {
    if (++calls === 1) await firstBlocked;
    return answer(200);
  });
  i.store.do((tx) => {
    for (let n = 0; n < 5; n++) i.alerts.notify(tx, { ...sample, title: `ordinary-${n}`, priority: false });
  });
  i.alerts.wake();
  await i.pass(0);
  assert.equal(i.got("slack").length, 1);
  i.store.do((tx) => {
    i.alerts.notify(tx, { ...sample, title: "canary-urgent", severity: "critical", priority: true });
  });
  i.alerts.wake();
  releaseFirst();
  await i.pass(0);
  const titles = i.bodies("slack").map((b) => (JSON.parse(b) as { text: string }).text.split("\n", 1)[0]);
  assert.equal(titles[0], "*[HIGH] ordinary-0*");
  assert.equal(titles[1], "*[CRITICAL] canary-urgent*");

  i.key("bidi1234", "bidi-key", "{}");
  i.alerts.urgent([disabledUse("bidi1234", { asOrg: "Safe\u202eEvilOrg" })]);
  await i.pass(0);
  const last = i.bodies("slack").at(-1)!;
  assert.ok(!last.includes("\u202e"), `bidi override leaked into alert: ${last}`);
});
