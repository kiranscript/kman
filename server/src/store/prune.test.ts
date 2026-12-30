import assert from "node:assert/strict";
import { test } from "node:test";
import { tempDir } from "../../testing/files.ts";
import { appendAudit } from "./audit.ts";
import { pruneAuditLog } from "./prune.ts";
import { Store } from "./store.ts";

const t0 = Date.UTC(2026, 0, 1);
const entry = (ts: number, action: string) => ({ ts, actor: "owner", action, targetKind: "store", targetId: "install", incidentId: 0, beforeJSON: "", afterJSON: "", clientIP: "", requestId: "" });

test("pruneAuditLog deletes only older entries and closes the append-only guard", (t) => {
  const store = Store.open(tempDir(t), t0);
  t.after(() => store.close());
  store.do((tx) => {
    appendAudit(tx, entry(t0, "old"));
    appendAudit(tx, entry(t0 + 1000, "kept"));
  });
  const deleted = store.do((tx) => pruneAuditLog(tx, t0 + 1000));
  assert.equal(deleted, 1);
  store.do((tx) => {
    assert.deepEqual(tx.all<{ action: string }>("list", "SELECT action FROM audit_log").map(({ action }) => action), ["kept"]);
    assert.equal(tx.one<{ guard: number | null }>("guard", "SELECT audit_prune_before AS guard FROM meta WHERE id = 1").guard, null);
    assert.throws(() => tx.run("bare delete", "DELETE FROM audit_log"), /audit_log is append-only/);
  });
});

test("pruneAuditLog leaves the guard closed and entries intact when the transaction rolls back", (t) => {
  const store = Store.open(tempDir(t), t0);
  t.after(() => store.close());
  store.do((tx) => appendAudit(tx, entry(t0, "old")));
  assert.throws(
    () =>
      store.do((tx) => {
        assert.equal(pruneAuditLog(tx, t0 + 1), 1);
        throw new Error("boom");
      }),
    /boom/,
  );
  store.do((tx) => {
    assert.deepEqual(tx.all<{ action: string }>("list", "SELECT action FROM audit_log").map(({ action }) => action), ["old"]);
    assert.equal(tx.one<{ guard: number | null }>("guard", "SELECT audit_prune_before AS guard FROM meta WHERE id = 1").guard, null);
    assert.throws(() => tx.run("bare delete", "DELETE FROM audit_log"), /audit_log is append-only/);
  });
});
