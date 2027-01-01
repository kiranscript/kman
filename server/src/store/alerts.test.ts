import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { tempDir } from "../../testing/files.ts";
import {
  alertDelivered,
  alertFailed,
  alertRetry,
  channelById,
  channelByName,
  createChannel,
  deleteChannel,
  dueAlerts,
  enqueueAlert,
  listChannels,
  markWarned,
  nextDue,
  outboxCounts,
  takes,
  unmarkWarned,
  type AlertChannel,
} from "./alerts.ts";
import { createDataKey } from "./datakeys.ts";
import { StoreError } from "./errors.ts";
import { createKey } from "./keys.ts";
import { Store } from "./store.ts";

const now = Date.UTC(2026, 10, 4, 12);
const minute = 60_000;
const hour = 60 * minute;

const problem = (want: string) => (err: unknown) => err instanceof StoreError && err.problem === want;

function withDataKey(t: TestContext): Store {
  const store = Store.open(tempDir(t), now);
  t.after(() => store.close());
  store.do((tx) => createDataKey(tx, { id: "dek_1", wrapped: Buffer.from("w"), nonce: Buffer.from("n"), fingerprint: "mkf_1" }, now));
  return store;
}

const bytes = (text: string) => new Uint8Array(Buffer.from(text));

const channel = (id: string, name: string, more: Partial<AlertChannel> = {}): AlertChannel => ({
  id, name, kind: "slack", ciphertext: bytes("sealed"), nonce: bytes("nonce"), dataKeyId: "dek_1",
  host: "hooks.example.com", minSeverity: "medium", lifecycleAlerts: true, createdAt: now, ...more,
});

test("a channel is stored and read back by id and name, ordered by name", (t) => {
  const store = withDataKey(t);
  store.do((tx) => {
    const created = createChannel(tx, channel("ch_1", "ops"));
    createChannel(tx, channel("ch_2", "audit"));
    assert.deepEqual(created, channel("ch_1", "ops"));
    assert.deepEqual(channelById(tx, "ch_1"), created);
    assert.deepEqual(channelByName(tx, "ops"), created);
    assert.deepEqual(
      listChannels(tx).map(({ id, name }) => [id, name]),
      [
        ["ch_2", "audit"],
        ["ch_1", "ops"],
      ],
    );
    const generation = tx.one<{ generation: number }>("gen", "SELECT generation FROM alert_channels WHERE id = 'ch_1'").generation;
    assert.ok(generation > 0);
  });
});

test("an unknown channel severity or minimum counts as medium", () => {
  assert.equal(takes({ minSeverity: "medium" }, "low"), false);
  assert.equal(takes({ minSeverity: "medium" }, "medium"), true);
  assert.equal(takes({ minSeverity: "medium" }, "high"), true);
  assert.equal(takes({ minSeverity: "bogus" }, "low"), false);
  assert.equal(takes({ minSeverity: "bogus" }, "medium"), true);
  assert.equal(takes({ minSeverity: "high" }, "bogus"), false);
  assert.equal(takes({ minSeverity: "low" }, "bogus"), true);
});

test("a channel name is unique among live channels and freed by deleting, which wipes secrets and gives up pending alerts", (t) => {
  const store = withDataKey(t);
  store.do((tx) => {
    createChannel(tx, channel("ch_1", "ops"));
    enqueueAlert(tx, { channelId: "ch_1", kind: "audit", incidentId: 0, priority: false, payload: "{}", createdAt: now });
  });
  assert.throws(() => store.do((tx) => createChannel(tx, channel("ch_2", "ops"))), problem("conflict"));
  store.do((tx) => deleteChannel(tx, "ch_1", now + minute));
  store.do((tx) => {
    assert.throws(() => channelById(tx, "ch_1"), problem("not_found"));
    assert.throws(() => channelByName(tx, "ops"), problem("not_found"));
    const wiped = tx.one<{ c: Uint8Array; n: Uint8Array }>("wiped", "SELECT config_ciphertext AS c, nonce AS n FROM alert_channels WHERE id = 'ch_1'");
    assert.deepEqual([wiped.c.byteLength, wiped.n.byteLength], [0, 0]);
    assert.deepEqual(outboxCounts(tx).get("ch_1"), { pending: 0, failed: 1, delivered: 0, lastError: "the channel was removed" });
    createChannel(tx, channel("ch_2", "ops"));
    assert.deepEqual(
      listChannels(tx).map(({ id }) => id),
      ["ch_2"],
    );
  });
});

test("an alert is due when its time comes, priority goes first, and limit applies", (t) => {
  const store = withDataKey(t);
  store.do((tx) => {
    createChannel(tx, channel("ch_1", "ch_1"));
    createChannel(tx, channel("ch_2", "ch_2"));
    assert.equal(nextDue(tx, "ch_1"), undefined);
    const first = enqueueAlert(tx, { channelId: "ch_1", kind: "audit", incidentId: 0, priority: false, payload: `{"n":1}`, createdAt: now });
    enqueueAlert(tx, { channelId: "ch_1", kind: "audit", incidentId: 0, priority: false, payload: `{"n":2}`, createdAt: now, nextAttemptAt: now + hour });
    const third = enqueueAlert(tx, { channelId: "ch_1", kind: "canary", incidentId: 7, priority: true, payload: `{"n":3}`, createdAt: now });
    enqueueAlert(tx, { channelId: "ch_2", kind: "audit", incidentId: 0, priority: false, payload: `{"n":4}`, createdAt: now });
    assert.equal(first.attempts, 0);
    assert.deepEqual([third.priority, third.incidentId, third.payload], [true, 7, `{"n":3}`]);
    assert.ok(third.id > first.id);

    assert.deepEqual(
      dueAlerts(tx, "ch_1", now, 10).map(({ payload }) => payload),
      [`{"n":3}`, `{"n":1}`],
    );
    assert.deepEqual(
      dueAlerts(tx, "ch_1", now, 1).map(({ payload }) => payload),
      [`{"n":3}`],
    );
    assert.equal(nextDue(tx, "ch_1"), now);
    assert.equal(dueAlerts(tx, "ch_1", now + hour, 10).length, 3);
  });
});

test("an alert is marked delivered, retried or failed, and unknown ids report not_found", (t) => {
  const store = withDataKey(t);
  const [a, b, c] = store.do((tx) => {
    createChannel(tx, channel("ch_1", "ops"));
    return [
      enqueueAlert(tx, { channelId: "ch_1", kind: "audit", incidentId: 0, priority: false, payload: "{}", createdAt: now }),
      enqueueAlert(tx, { channelId: "ch_1", kind: "audit", incidentId: 0, priority: false, payload: "{}", createdAt: now }),
      enqueueAlert(tx, { channelId: "ch_1", kind: "audit", incidentId: 0, priority: false, payload: "{}", createdAt: now }),
    ];
  });
  assert.ok(a.id > 0 && a.id !== b.id && b.id !== c.id);
  store.do((tx) => {
    alertDelivered(tx, a.id, now + 1000);
    alertRetry(tx, b.id, now + 30_000, "slack answered 503");
    alertFailed(tx, c.id, now + 2000, "slack answered 404");
  });
  store.do((tx) => {
    assert.deepEqual(dueAlerts(tx, "ch_1", now + minute, 10), [{ ...b, attempts: 1 }]);
    assert.equal(nextDue(tx, "ch_1"), now + 30_000);
    assert.deepEqual(outboxCounts(tx).get("ch_1"), { pending: 1, failed: 1, delivered: 1, lastError: "slack answered 404" });
    assert.throws(() => alertDelivered(tx, 99999, now), problem("not_found"));
    assert.throws(() => alertRetry(tx, 99999, now, "x"), problem("not_found"));
    assert.throws(() => alertFailed(tx, 99999, now, "x"), problem("not_found"));
  });
});

test("budget warnings mark once per period until unmarked", (t) => {
  const store = withDataKey(t);
  store.do((tx) => {
    createKey(tx, { id: "k1", name: "app", credentialId: "", kind: "standard", note: "", tagsJSON: "[]", policyJSON: "{}", policyVersion: 1, expiresAt: 0, createdAt: now }, Buffer.from("hash"));
    assert.equal(markWarned(tx, "k1", "2026-11-04", 80, now), true);
    assert.equal(markWarned(tx, "k1", "2026-11-04", 80, now + minute), false);
    assert.equal(markWarned(tx, "k1", "2026-11-04", 100, now), true);
    unmarkWarned(tx, "k1", "2026-11-04", 80);
    assert.equal(markWarned(tx, "k1", "2026-11-04", 80, now + minute), true);
  });
});
