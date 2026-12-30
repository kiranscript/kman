// Deleting old data on operator request (SPEC §14), and shared chunked deletion/reclaim helpers for Retention.
import { beginPrune, pruneAuditLog, pruneEvents } from "../store/prune.ts";
import type { Store } from "../store/store.ts";
import { invalid } from "./errors.ts";
import { boolean, encode, int64, object, time, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";

export const eventsAtOnce = 1000; // so that nothing waits long for the database
const pagesAtOnce = 500;
const zeroTime = Date.parse("0001-01-01T00:00:00Z");

export const PruneRequest = object("PruneRequest", {
  before: time.expected.doc("Delete what is older than this: events, hourly usage, and alerts delivered before it. Not in the future."),
  audit_log: boolean.omitempty.doc(
    "Also delete the audit log's entries older than before. The one thing that ever deletes from the audit log. The prune is recorded in the log, and that record stays.",
  ),
});

export const PruneResult = object("PruneResult", {
  before: time,
  events: int64.doc("Events deleted."),
  hourly_usage: int64.doc("Hourly usage rows deleted: those whose hour ended before the date."),
  delivered_alerts: int64.doc("Alerts deleted that were delivered before the date. Pending and failed alerts are kept."),
  audit_entries: int64.doc("Audit log entries deleted. 0 unless audit_log was set."),
});

const PruneAudit = object("PruneAudit", {
  before: time,
  events: int64,
  hourly_usage: int64,
  delivered_alerts: int64,
  audit_entries: int64,
  audit_log: boolean,
});

// Deletes the remaining events older than before in small quiet batches, yielding between each and stopping if the store
// changed epoch (replaced or closed) or mayGoOn returns false.
export async function deleteEventsInChunks(store: Store, before: number, remaining: number, epoch: number, mayGoOn: () => boolean): Promise<void> {
  const next = () => new Promise<boolean>((resolve) => setImmediate(() => resolve(mayGoOn() && store.epoch === epoch)));
  for (let left = remaining; left > 0 && (await next()); left -= eventsAtOnce) {
    store.do((tx) => tx.quietly(() => pruneEvents(tx, before, eventsAtOnce)));
  }
}

// Returns freed pages to the filesystem in small steps, stopping on epoch change or error (disk space is reclaimed later).
export async function reclaimInChunks(store: Store, epoch: number, mayGoOn: () => boolean): Promise<void> {
  const next = () => new Promise<boolean>((resolve) => setImmediate(() => resolve(mayGoOn() && store.epoch === epoch)));
  try {
    while ((await next()) && store.reclaim(pagesAtOnce));
  } catch {}
}

export async function pruneData(admin: Admin, caller: Caller, req: Infer<typeof PruneRequest>): Promise<Infer<typeof PruneResult>> {
  const { before } = req;
  if (before === undefined || before === zeroTime) {
    throw invalid("before is required: the date to prune up to, such as 2026-01-01");
  }
  const now = admin.options.now();
  if (before > now) {
    const shown = new Date(before).toISOString().replace(/\.\d{3}Z$/, "Z");
    throw invalid(`before ${shown} is in the future: a prune deletes what is older than a date that has passed`);
  }
  const { store } = admin.options;
  const epoch = store.epoch;
  const result = await admin.command(caller, ({ tx, audit }) => {
    const counts = beginPrune(tx, { events: before, hourlyUsage: before, deliveredAlerts: before });
    const auditEntries = req.audit_log ? pruneAuditLog(tx, before) : 0;
    const out: Infer<typeof PruneResult> = {
      before,
      events: counts.events,
      hourly_usage: counts.hourlyUsage,
      delivered_alerts: counts.deliveredAlerts,
      audit_entries: auditEntries,
    };
    audit({ action: "data.prune", kind: "store", id: "install", after: encode(PruneAudit, { ...out, audit_log: req.audit_log }) });
    pruneEvents(tx, before, eventsAtOnce);
    return out;
  });
  await deleteEventsInChunks(store, before, result.events - eventsAtOnce, epoch, () => true);
  await reclaimInChunks(store, epoch, () => true);
  return result;
}
