import { appendAudit } from "../store/audit.ts";
import { dayMs } from "../store/events.ts";
import { beginPrune, pruneEvents, type Cutoffs, type Pruned } from "../store/prune.ts";
import type { Logger } from "../token/log.ts";
import { deleteEventsInChunks, eventsAtOnce, reclaimInChunks } from "./prune.ts";
import { encode, int, int64, object, time, type Infer } from "./schema.ts";
import type { Admin } from "./service.ts";
import type { Settings } from "./settings.ts";

// How many days an install keeps what is pruned by age, unless its retention setting keeps everything. Daily spend,
// incidents and the audit log are kept for good.
const keptDays: Cutoffs = { events: 30, hourlyUsage: 400, deliveredAlerts: 30 };

const everyMs = dayMs;
const retryMs = 60 * 60 * 1000;

const Retained = object("Retained", {
  retention_days: object("RetentionDays", { events: int, hourly_usage: int, delivered_alerts: int }),
  before: time, // of a prune that an operator asked for
  events: int64,
  hourly_usage: int64,
  delivered_alerts: int64,
  audit_entries: int64,
});

const shown = ({ events, hourlyUsage, deliveredAlerts }: Cutoffs | Pruned) => ({ events, hourly_usage: hourlyUsage, delivered_alerts: deliveredAlerts });

// Prunes when kman starts and then every day, for as long as the retention setting says to. It is housekeeping and no
// command: it has no caller, and records in the audit log what it deletes.
export class Retention {
  readonly #admin: Admin;
  #log: Logger | undefined; // once it is started
  #on = false;
  #timer: NodeJS.Timeout | undefined;
  #pass = 0; // which one may go on

  constructor(admin: Admin) {
    this.#admin = admin;
  }

  start(log: Logger): void {
    this.#log = log;
    if (this.#on) void this.#prune();
  }

  // Follows the setting: turned on it prunes now, and turned off it deletes nothing more, not even the rest of what it had
  // begun with.
  follow({ retention }: Settings): void {
    const on = retention !== "keep_everything";
    if (on === this.#on) return;
    this.#on = on;
    if (!on) this.#cancel();
    else if (this.#log) void this.#prune();
  }

  stop(): void {
    this.#log = undefined;
    this.#cancel();
  }

  // Temporarily stops retention and returns a callback that resumes it if it was running (used across a restore swap).
  pause(): () => void {
    const log = this.#log;
    this.stop();
    return () => {
      if (log) this.start(log);
    };
  }

  #cancel(): void {
    this.#pass++;
    clearTimeout(this.#timer);
  }

  async #prune(): Promise<void> {
    const pass = ++this.#pass;
    const mayGoOn = () => pass === this.#pass;
    let wait = everyMs;
    try {
      const pruned = await this.#pruneOnce(mayGoOn);
      if (pruned && mayGoOn()) this.#log?.info("retention pruned", shown(pruned));
    } catch (err) {
      wait = retryMs;
      this.#log?.error("retention could not prune; it tries again in an hour", { err: err as Error });
    }
    if (mayGoOn()) this.#timer = setTimeout(() => void this.#prune(), wait);
  }

  // Returns what it deleted, or undefined when that is nothing. The events go in steps, of which open pages hear only the first,
  // and what is waiting runs between them. An end halfway leaves events that the next prune deletes.
  async #pruneOnce(mayGoOn: () => boolean): Promise<Pruned | undefined> {
    const { store, now, alerts } = this.#admin.options;
    const at = now();
    const epoch = store.epoch;
    const before: Cutoffs = { events: at - keptDays.events * dayMs, hourlyUsage: at - keptDays.hourlyUsage * dayMs, deliveredAlerts: at - keptDays.deliveredAlerts * dayMs };
    const pruned = store.do((tx) => {
      const pruned = beginPrune(tx, before);
      if (pruned.events + pruned.hourlyUsage + pruned.deliveredAlerts === 0) return undefined;
      const after: Infer<typeof Retained> = { retention_days: shown(keptDays), before: 0, ...shown(pruned), audit_entries: 0 };
      const entry = { ts: at, actor: "system:retention", action: "data.prune", targetKind: "store", targetId: "install", incidentId: 0, beforeJSON: "", afterJSON: encode(Retained, after), clientIP: "", requestId: "" };
      const appended = appendAudit(tx, entry);
      alerts?.alertAudit(tx, appended);
      pruneEvents(tx, before.events, eventsAtOnce);
      return pruned;
    });
    if (!pruned) return undefined;
    alerts?.wake();
    await deleteEventsInChunks(store, before.events, pruned.events - eventsAtOnce, epoch, mayGoOn);
    await reclaimInChunks(store, epoch, mayGoOn);
    return pruned;
  }
}
