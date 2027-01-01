import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { bench, owner, start, type Bench } from "../../testing/admin.ts";
import { anEvent } from "../../testing/events.ts";
import { channelById, enqueueAlert, alertFailed, type ChannelConfig } from "../store/alerts.ts";
import type { AuditEntry } from "../store/audit.ts";
import { addEvents, dayMs } from "../store/events.ts";
import type { Tx } from "../store/tx.ts";
import { textLogger } from "../token/log.ts";
import { addChannel, listChannels, removeChannel, testChannel, type AddChannelRequest } from "./channels.ts";
import { AdminError } from "./errors.ts";
import { Secret, type Infer } from "./schema.ts";
import type { Alerter } from "./service.ts";
import type { Settings } from "./settings.ts";

const slackURL = "https://hooks.slack.test/services/T000/B000/XXXXsecrettoken";

type FakeAlerts = Alerter & {
  audited: AuditEntry[];
  inTx: boolean[];
  wakes: number;
  opened: Map<string, Buffer>;
  closed: string[];
  tested: string[];
  removed: string[];
  testResult: string;
  failAudit: Error | undefined;
};

function fakeAlerts(): FakeAlerts {
  const f: FakeAlerts = {
    audited: [],
    inTx: [],
    wakes: 0,
    opened: new Map(),
    closed: [],
    tested: [],
    removed: [],
    testResult: "",
    failAudit: undefined,
    alertAudit: (tx: Tx, entry: AuditEntry) => {
      f.inTx.push(tx.one<{ n: number }>("count", "SELECT count(*) AS n FROM audit_log WHERE id = ?", entry.id).n === 1);
      f.audited.push(entry);
      if (f.failAudit) throw f.failAudit;
    },
    wake: () => {
      f.wakes++;
    },
    open: (id, config) => void f.opened.set(id, Buffer.from(config)),
    close: (id) => void f.closed.push(id),
    test: async (id) => {
      f.tested.push(id);
      return f.testResult;
    },
    removing: async (id, actor, clientIP) => {
      f.removed.push(`${actor} ${clientIP} ${id}`);
      return f.testResult;
    },
  };
  return f;
}

const withAlerts = async (t: TestContext): Promise<Bench & { alerts: FakeAlerts }> => {
  const alerts = fakeAlerts();
  return { ...(await bench(t, { alerts })), alerts };
};

const req = ({ url = slackURL, ...more }: Partial<Omit<Infer<typeof AddChannelRequest>, "url">> & { url?: string } = {}): Infer<typeof AddChannelRequest> => ({
  name: "ops", kind: "slack", url: new Secret(url), min_severity: "", ...more,
});

const code = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return "";
  } catch (err) {
    assert.ok(err instanceof AdminError, String(err));
    return err.code;
  }
};

test("a Slack channel is sealed and opened, and shows only its host", async (t) => {
  const b = await withAlerts(t);
  const { channel, signing_secret } = await addChannel(b.admin, owner, req());
  assert.match(channel.id, /^ch_[0-9A-Za-z]{12}$/);
  assert.deepEqual(channel, {
    id: channel.id, name: "ops", kind: "slack", host: "hooks.slack.test", min_severity: "medium", lifecycle_alerts: true, created_at: start,
    pending: 0, failed: 0, delivered: 0, last_error: "",
  });
  assert.equal(signing_secret, "");
  const opened = JSON.parse(b.alerts.opened.get(channel.id)!.toString()) as ChannelConfig;
  assert.deepEqual(opened, { url: slackURL });
  const row = b.store.do((tx) => channelById(tx, channel.id));
  assert.ok(row.ciphertext.byteLength > 0 && !Buffer.from(row.ciphertext).toString().includes("XXXXsecrettoken"));
  assert.equal(row.host, "hooks.slack.test");
  const openedFromVault = JSON.parse(Buffer.from(b.vault.open(row.id, row)).toString()) as ChannelConfig;
  assert.deepEqual(openedFromVault, { url: slackURL });
});

test("a webhook channel gets a signing secret shown once, never in list or audit", async (t) => {
  const b = await withAlerts(t);
  const { channel, signing_secret } = await addChannel(b.admin, owner, req({ name: "pager", kind: "webhook", url: "https://pager.example.test/in?token=secret", min_severity: "high" }));
  assert.match(signing_secret, /^kmwhsec_[0-9a-f]{64}$/);
  const opened = JSON.parse(b.alerts.opened.get(channel.id)!.toString()) as ChannelConfig;
  assert.deepEqual(opened, { url: "https://pager.example.test/in?token=secret", signing_secret });
  const listed = JSON.stringify(listChannels(b.admin, owner));
  assert.ok(!listed.includes(signing_secret) && !listed.includes("/in") && !listed.includes("secret"));
  const audits = JSON.stringify(b.audit());
  assert.ok(!audits.includes(signing_secret) && !audits.includes("/in") && !audits.includes("secret"));
  const last = b.audit().at(-1)!;
  assert.deepEqual([last.actor, last.action, last.targetKind, last.targetId], ["owner", "alert_channel.create", "alert_channel", channel.id]);
});

test("a channel request that breaks a rule is refused without auditing", async (t) => {
  const b = await withAlerts(t);
  await addChannel(b.admin, owner, req());
  const cases: [string, Infer<typeof AddChannelRequest>, string][] = [
    ["bad name", req({ name: "Ops Team" }), "invalid"],
    ["discord kind", req({ name: "x", kind: "discord" }), "invalid"],
    ["ntfy kind", req({ name: "x", kind: "ntfy" }), "invalid"],
    ["empty url", req({ name: "x", url: "" }), "invalid"],
    ["too long url", req({ name: "x", url: `https://hooks.example.test/${"a".repeat(2050)}` }), "invalid"],
    ["not a url", req({ name: "x", url: "hooks.slack.test/x" }), "invalid"],
    ["url with login", req({ name: "x", url: "https://user:pw@pager.example.test/in" }), "invalid"],
    ["plain http remote", req({ name: "x", kind: "webhook", url: "http://pager.example.test/in" }), "invalid"],
    ["ftp scheme", req({ name: "x", kind: "webhook", url: "ftp://pager.example.test/in" }), "invalid"],
    ["unknown severity", req({ name: "x", min_severity: "urgent" }), "invalid"],
    ["duplicate name", req({ name: "ops" }), "conflict"],
  ];
  for (const [label, body, want] of cases) assert.equal(await code(addChannel(b.admin, owner, body)), want, label);
  // Plain http is allowed to loopback addresses.
  for (const url of ["http://127.0.0.1:9000/in", "http://localhost:9000/in", "http://[::1]:9000/in"]) {
    const name = `local${url.replace(/[^a-z0-9]/gi, "").toLowerCase()}`;
    const added = await addChannel(b.admin, owner, req({ name, kind: "webhook", url }));
    assert.equal(added.channel.kind, "webhook");
  }
  const quiet = await addChannel(b.admin, owner, req({ name: "quiet", min_severity: "critical", lifecycle_alerts: false }));
  assert.deepEqual([quiet.channel.min_severity, quiet.channel.lifecycle_alerts], ["critical", false]);
  const loud = await addChannel(b.admin, owner, req({ name: "loud", lifecycle_alerts: true }));
  assert.equal(loud.channel.lifecycle_alerts, true);
  assert.ok(b.audit().every(({ afterJSON }) => !afterJSON.includes("Ops Team")));
});

test("listing channels shows each one's outbox counts and last error", async (t) => {
  const b = await withAlerts(t);
  const ops = (await addChannel(b.admin, owner, req({ name: "ops" }))).channel;
  await addChannel(b.admin, owner, req({ name: "audit" }));
  b.store.do((tx) => {
    const first = enqueueAlert(tx, { channelId: ops.id, kind: "audit", incidentId: 0, priority: false, payload: "{}", createdAt: start });
    enqueueAlert(tx, { channelId: ops.id, kind: "audit", incidentId: 0, priority: false, payload: "{}", createdAt: start });
    alertFailed(tx, first.id, start, "the channel answered 404 Not Found");
  });
  const { channels } = listChannels(b.admin, owner);
  assert.deepEqual(channels.map(({ name }) => name), ["audit", "ops"]);
  assert.deepEqual([channels[1].pending, channels[1].failed, channels[1].last_error], [1, 1, "the channel answered 404 Not Found"]);
});

test("removing a channel warns it first, wipes it, audits it and frees its name", async (t) => {
  const b = await withAlerts(t);
  const added = (await addChannel(b.admin, owner, req())).channel;
  b.alerts.testResult = "it does not answer"; // does not block removal
  const removed = await removeChannel(b.admin, owner, { ref: "ops" });
  assert.equal(removed.id, added.id);
  assert.deepEqual(b.alerts.removed, [`owner 192.0.2.10 ${added.id}`]);
  assert.deepEqual(b.alerts.closed, [added.id]);
  assert.deepEqual(listChannels(b.admin, owner).channels, []);
  const last = b.audit().at(-1)!;
  assert.deepEqual([last.actor, last.action, last.targetKind, last.targetId], ["owner", "alert_channel.delete", "alert_channel", added.id]);
  assert.equal(await code(removeChannel(b.admin, owner, { ref: added.id })), "not_found");
  assert.equal((await addChannel(b.admin, owner, req())).channel.name, "ops");
});

test("testing a channel reports ok or error without auditing, and requires a caller", async (t) => {
  const b = await withAlerts(t);
  const added = (await addChannel(b.admin, owner, req())).channel;
  const before = b.audit().length;
  assert.deepEqual(await testChannel(b.admin, owner, { ref: "ops" }), { channel: "ops", ok: true, error: "" });
  assert.deepEqual(b.alerts.tested, [added.id]);
  b.alerts.testResult = "the channel answered 404 Not Found";
  assert.deepEqual(await testChannel(b.admin, owner, { ref: added.id }), { channel: "ops", ok: false, error: "the channel answered 404 Not Found" });
  assert.equal(b.audit().length, before);
  assert.equal(await code(testChannel(b.admin, owner, { ref: "missing" })), "not_found");

  const nobody = { actor: "", clientIP: "" };
  assert.equal(await code(addChannel(b.admin, nobody, req({ name: "x" }))), "unauthorized");
  assert.throws(() => listChannels(b.admin, nobody), (err) => err instanceof AdminError && err.code === "unauthorized");
  assert.equal(await code(testChannel(b.admin, nobody, { ref: "ops" })), "unauthorized");
  assert.equal(await code(removeChannel(b.admin, nobody, { ref: "ops" })), "unauthorized");
});

test("every audit entry reaches alerts inside its transaction, and a failure rolls back without waking", async (t) => {
  const b = await withAlerts(t);
  const added = (await addChannel(b.admin, owner, req())).channel;
  await removeChannel(b.admin, owner, { ref: added.id });
  assert.deepEqual(b.alerts.audited.map(({ action }) => action), ["alert_channel.create", "alert_channel.delete"]);
  assert.deepEqual(b.alerts.inTx, [true, true]);
  assert.equal(b.alerts.wakes, 2);

  b.alerts.failAudit = new Error("the outbox is locked");
  await assert.rejects(addChannel(b.admin, owner, req({ name: "rolled-back" })), /the outbox is locked/);
  assert.deepEqual(listChannels(b.admin, owner).channels, []);
  assert.equal(b.alerts.wakes, 2);
});

test("a retention pass that deletes rows hands its audit entry to alerts and wakes them; an empty pass does not", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const b = await withAlerts(t);
  t.after(() => b.admin.retention.stop());
  const log = textLogger(() => {}, () => 0);
  b.store.do((tx) => addEvents(tx, [anEvent({ time: start - 31 * dayMs })]));
  b.admin.retention.follow({ retention: "default" } as Settings);
  b.admin.retention.start(log);
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.deepEqual(b.alerts.audited.map(({ action, actor }) => [action, actor]), [["data.prune", "system:retention"]]);
  assert.deepEqual(b.alerts.inTx, [true]);
  assert.equal(b.alerts.wakes, 1);

  mock.timers.tick(dayMs);
  for (let i = 0; i < 20; i++) await new Promise(setImmediate);
  assert.equal(b.alerts.audited.length, 1);
  assert.equal(b.alerts.wakes, 1);
});
