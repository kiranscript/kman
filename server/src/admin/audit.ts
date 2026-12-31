import { auditNames, listAudit } from "../store/audit.ts";
import { invalid } from "./errors.ts";
import type { Infer } from "./schema.ts";
import { AuditEntry, AuditNames, AuditPage, AuditQuery } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";

export { AuditEntry, AuditNames, AuditPage, AuditQuery };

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
