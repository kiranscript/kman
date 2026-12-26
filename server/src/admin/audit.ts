import { auditNames, listAudit } from "../store/audit.ts";
import { invalid } from "./errors.ts";
import { array, boolean, int, int64, json, object, string, time, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";

export const AuditEntry = object("AuditEntry", {
  id: int64.doc("Rising with each entry; the cursor for paging."),
  time,
  actor: string.doc("Who made the change: an admin token's name, or system:<what> for kman itself."),
  action: string.doc("Such as admin_token.create or settings.set."),
  target_kind: string,
  target_id: string,
  incident_id: int64.omitempty,
  before: json.omitempty.doc("The target before the change, where the action records it. Never a secret."),
  after: json.omitempty.doc("The target after the change, where the action records it. Never a secret."),
  client_ip: string.omitempty,
});

export const AuditQuery = object("AuditQuery", {
  after: int64.doc("Return the entries after this id, from the start of the log when 0."),
  limit: int.doc("The most entries to return, 1 to 1000. Default 100."),
  latest: boolean.doc("Return the newest entries instead. after must then be 0."),
  before: int64.doc("Return the newest entries older than the one with this id: the first of the page before. after must then be 0."),
  actor: string.doc("Only entries by this actor, matched whole: an admin token's name, or system:<what>."),
  action: string.doc("Only entries of this action, matched whole, such as key.rotate."),
});

export const AuditPage = object("AuditPage", {
  entries: array(AuditEntry),
  more: boolean.doc("Whether the log holds more entries that match beyond this page: after it, or before it with latest or before."),
});

export const AuditNames = object("AuditNames", {
  actors: array(string).doc("Every actor with an entry, in order."),
  actions: array(string).doc("Every action with an entry, in order."),
});

const defaultLimit = 100;
const maxLimit = 1000;

// One page of the log, oldest entry first.
export function readAudit(admin: Admin, caller: Caller, { after, limit, latest, before, actor, action }: Infer<typeof AuditQuery>): Infer<typeof AuditPage> {
  if (limit < 0 || limit > maxLimit) throw invalid(`limit must be from 1 to ${maxLimit}`);
  if (after < 0) throw invalid("after must not be negative");
  if (before < 0) throw invalid("before must not be negative");
  if (latest && after !== 0) throw invalid("latest pages back from the newest entry, so it takes no after");
  if (before !== 0 && after !== 0) throw invalid("before pages back from an entry, so it takes no after");
  const size = limit || defaultLimit;
  const newest = latest || before !== 0;
  const found = admin.read(caller, (tx) => listAudit(tx, { afterId: after, beforeId: before, actor, action, newest }, size + 1)); // one more tells whether there is more
  const page = newest ? found.slice(-size) : found.slice(0, size);
  return {
    entries: page.map((e) => ({
      id: e.id, time: e.ts, actor: e.actor, action: e.action, target_kind: e.targetKind, target_id: e.targetId, incident_id: e.incidentId,
      before: e.beforeJSON, after: e.afterJSON, client_ip: e.clientIP,
    })),
    more: found.length > size,
  };
}

export const listAuditNames = (admin: Admin, caller: Caller): Infer<typeof AuditNames> => admin.read(caller, auditNames);
