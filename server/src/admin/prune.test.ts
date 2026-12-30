import assert from "node:assert/strict";
import { test } from "node:test";
import { bench } from "../../testing/admin.ts";
import { appendAudit } from "../store/audit.ts";
import { dayMs, hourMs } from "../store/events.ts";
import { pruneData } from "./prune.ts";

const owner = { actor: "owner", clientIP: "127.0.0.1" };

test("pruneData deletes old events, hourly usage, delivered alerts, and optionally audit log entries", async (t) => {
  const b = await bench(t);
  const before = b.clock.now - dayMs;
  const old = before - hourMs;
  b.store.do((tx) => {
    tx.run("event", "INSERT INTO events (ts, kind, operation, status) VALUES (?, 'request', 'GET /v1/models', 200)", old);
    tx.run("event", "INSERT INTO events (ts, kind, operation, status) VALUES (?, 'request', 'GET /v1/models', 200)", before);
    tx.run("usage", "INSERT INTO usage_hourly (key_id, hour, requests) VALUES ('k', ?, 1)", Math.floor((old - hourMs) / hourMs) * hourMs);
    tx.run("usage", "INSERT INTO usage_hourly (key_id, hour, requests) VALUES ('k', ?, 1)", Math.floor(before / hourMs) * hourMs);
    appendAudit(tx, { ts: old, actor: "old", action: "old.op", targetKind: "store", targetId: "install", incidentId: 0, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" });
    appendAudit(tx, { ts: before, actor: "kept", action: "kept.op", targetKind: "store", targetId: "install", incidentId: 0, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" });
  });
  const first = await pruneData(b.admin, owner, { before, audit_log: false });
  assert.deepEqual(first, { before, events: 1, hourly_usage: 1, delivered_alerts: 0, audit_entries: 0 });
  assert.equal(b.audit().length, 3);
  const second = await pruneData(b.admin, owner, { before, audit_log: true });
  assert.deepEqual(second, { before, events: 0, hourly_usage: 0, delivered_alerts: 0, audit_entries: 1 });
  assert.deepEqual(b.audit().map((e) => e.action), ["kept.op", "data.prune", "data.prune"]);
  const after = JSON.parse(b.audit()[2].afterJSON) as Record<string, unknown>;
  assert.equal(after["audit_log"], true);
  assert.equal(after["audit_entries"], 1);
  assert.equal(b.store.do((tx) => tx.one<{ n: number }>("events", "SELECT count(*) AS n FROM events").n), 1);
});

test("pruneData refuses missing, zero, and future dates", async (t) => {
  const b = await bench(t);
  await assert.rejects(pruneData(b.admin, owner, { audit_log: false }), /before is required/);
  await assert.rejects(pruneData(b.admin, owner, { before: Date.parse("0001-01-01T00:00:00Z"), audit_log: false }), /before is required/);
  await assert.rejects(pruneData(b.admin, owner, { before: b.clock.now + 1000, audit_log: false }), /in the future/);
  assert.equal(b.audit().length, 0);
});
