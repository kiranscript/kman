import assert from "node:assert/strict";
import { test } from "node:test";
import { bench, owner, start } from "../../testing/admin.ts";
import { AuditEntry, AuditQuery, listAuditNames, readAudit } from "./audit.ts";
import { encode, type Infer } from "./schema.ts";
import { createAdminToken, rotateAdminToken } from "./tokens.ts";

test("the log is read a page at a time, from either end, by actor and by action", async (t) => {
  const { admin } = await bench(t);
  const query = (change: Partial<Infer<typeof AuditQuery>>) => {
    const { entries, more } = readAudit(admin, owner, { ...AuditQuery.codec.zero(), ...change });
    return [entries.map(({ id }) => id), more];
  };
  assert.deepEqual(query({}), [[], false]);
  for (const name of ["a", "b", "c"]) await createAdminToken(admin, owner, { name }); // 1 to 3
  await rotateAdminToken(admin, { actor: "a", clientIP: "" }, { name: "b" });
  assert.deepEqual(query({}), [[1, 2, 3, 4], false]);
  assert.deepEqual(query({ limit: 2 }), [[1, 2], true]);
  assert.deepEqual(query({ limit: 2, after: 2 }), [[3, 4], false]);
  assert.deepEqual(query({ limit: 2, latest: true }), [[3, 4], true]);
  assert.deepEqual(query({ limit: 2, before: 3 }), [[1, 2], false]);
  assert.deepEqual(query({ limit: 1, before: 3 }), [[2], true]);
  assert.deepEqual(query({ actor: "a" }), [[4], false]);
  assert.deepEqual(query({ action: "admin_token.create", latest: true, limit: 1 }), [[3], true]);
  assert.deepEqual(query({ actor: "nobody" }), [[], false]);
  assert.deepEqual(listAuditNames(admin, owner), { actors: ["a", "owner"], actions: ["admin_token.create", "admin_token.rotate"] });
});

test("an entry shows what it records, and leaves out what it does not", async (t) => {
  const { admin } = await bench(t);
  await createAdminToken(admin, { actor: "owner", clientIP: "" }, { name: "a" });
  const [entry] = readAudit(admin, owner, AuditQuery.codec.zero()).entries;
  assert.equal(entry.time, start);
  assert.equal(
    encode(AuditEntry, entry),
    `{"id":1,"time":"2026-11-24T09:30:00Z","actor":"owner","action":"admin_token.create","target_kind":"admin_token","target_id":"a","after":{"name":"a","created_at":"2026-11-24T09:30:00Z"}}`,
  );
});

test("a page that can't be is refused", async (t) => {
  const { admin } = await bench(t);
  const cases: [Partial<Infer<typeof AuditQuery>>, string][] = [
    [{ limit: 1001 }, "limit must be from 1 to 1000"],
    [{ limit: -1 }, "limit must be from 1 to 1000"],
    [{ after: -1 }, "after must not be negative"],
    [{ before: -1 }, "before must not be negative"],
    [{ after: 1, latest: true }, "latest pages back from the newest entry, so it takes no after"],
    [{ after: 1, before: 1 }, "before pages back from an entry, so it takes no after"],
  ];
  for (const [change, message] of cases) assert.throws(() => readAudit(admin, owner, { ...AuditQuery.codec.zero(), ...change }), { code: "invalid", message });
});
