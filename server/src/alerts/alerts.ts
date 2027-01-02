// The alerts: an outbox in the store, and the delivery of what it holds to the channels.
//
// What raises an alert writes it to the outbox once for each channel that takes it, in the transaction of the change that
// it is about, so that both are kept or neither is. A channel's alerts are then sent one after the other, beside every
// other channel's, and are tried again until the channel takes them. What is left when kman ends is sent when it next runs.
// With no channel there is nothing to send, and the network is not touched (ADR 0008).
import http from "node:http";
import type { Event } from "../events/event.ts";
import { channelById, enqueueAlert, listChannels, takes, type AlertChannel, type ChannelConfig, type OutboxAlert } from "../store/alerts.ts";
import type { AuditEntry } from "../store/audit.ts";
import { canaryById, isIgnored, recordCanaryUse, type Canary } from "../store/canaries.ts";
import { found } from "../store/errors.ts";
import type { Detection, Evidence, Incident } from "../store/incidents.ts";
import { listKeys } from "../store/keys.ts";
import { spendSince, type Labels } from "../store/spend.ts";
import type { Store } from "../store/store.ts";
import type { Tx } from "../store/tx.ts";
import { formatAddress, parseAddress, plain } from "../token/address.ts";
import { decodeUTF8 } from "../token/json.ts";
import type { Logger } from "../token/log.ts";
import { errorText, quote } from "../token/text.ts";
import { keyName, readAlert, writeAlert, type Alert } from "./alert.ts";
import { auditAlert, auditPage, channelsPage } from "./audit.ts";
import { KeyWarnings, periodOf, type Limits, type Period } from "./budgets.ts";
import { Courier, rescanMs, type Outcome } from "./courier.ts";
import { incidentAlert } from "./incident.ts";
import { refusedCredentialAlert, refusesCredential } from "./refused-credential.ts";
import { render } from "./render.ts";
import type { Send } from "./send.ts";
import { Throttle } from "./throttle.ts";
import { clean, plantedDetail, usableCountry, usedKeyAlert } from "./used-key.ts";

export type CanaryIncidentHook = (tx: Tx, keyId: string, at: number, evidence: Evidence) => { incidentId: number; news: boolean };

export type AlertsOptions = {
  store: Store;
  now: () => number;
  log: Logger;
  send: Send;
  dashboardURL: () => string; // the origin that the operator set, while the dashboard is served, or empty for no links
  limits: (policy: string) => Limits; // throws for a policy that can't be read
  softBudgets: () => readonly number[]; // the soft_budget_defaults setting
  // Records a canary's use as a detection in the same transaction that records the use and queues its alert.
  // Wired by the composition root from detect (alerts never imports detect).
  canaryIncident?: CanaryIncidentHook;
};

const attemptMs = 10_000; // so that a channel that hangs holds only itself, and only for so long
const checkMs = 60_000; // between looks at spend and expiry
const usedKeyWindowMs = 10 * 60 * 1000; // in which a disabled key's or fired canary's use alerts once
const refusalWindowMs = 60 * 60 * 1000; // in which an upstream's refusal of its credential does
const maxPriorityBatch = 64; // bounds one priority transaction and the latency of its first alert
const maxThrottled = 4096;

type Throttled = { at: number; suppressed: number; incident: number };

export class Alerts {
  readonly #options: AlertsOptions;
  readonly #configs = new Map<string, Uint8Array>(); // of the channels, in the clear
  readonly #couriers = new Map<string, Courier>();
  readonly #now = new Set<AbortController>(); // of what is sent past the outbox
  readonly #priorityHeld = new Map<string, Throttled>();
  readonly #refusals = new Throttle(refusalWindowMs);
  #priorityTxs = 0;
  #started = false;
  #labels: ((at: number) => Labels) | undefined;
  #woken: NodeJS.Immediate | undefined;
  #timers: NodeJS.Timeout[] = [];

  get priorityTransactions(): number {
    return this.#priorityTxs;
  }

  constructor(options: AlertsOptions) {
    this.#options = options;
  }

  // Keeps a channel's opened config, which it can't be sent anything without. The memory is then this class's to wipe.
  open(channelId: string, config: Uint8Array): void {
    this.close(channelId);
    this.#configs.set(channelId, config);
  }

  close(channelId: string): void {
    this.#configs.get(channelId)?.fill(0);
    this.#configs.delete(channelId);
  }

  // Delivers what waits, and looks at spend and expiry now and then every minute. labels names a time's day and month in the
  // spend_timezone.
  start(labels: (at: number) => Labels): void {
    this.#started = true;
    this.#labels = labels;
    const check = () => this.#check(labels(this.#options.now()));
    check();
    this.#timers = [setInterval(check, checkMs), setInterval(() => this.wake(), rescanMs)];
    this.wake();
  }

  // Ends at once. What is not delivered waits in the outbox for the next run.
  stop(): void {
    this.#started = false;
    this.#labels = undefined;
    clearImmediate(this.#woken);
    this.#woken = undefined;
    for (const timer of this.#timers.splice(0)) clearInterval(timer);
    for (const courier of this.#couriers.values()) courier.stop();
    this.#couriers.clear();
    for (const attempt of this.#now) attempt.abort();
    for (const id of this.#configs.keys()) this.close(id);
  }

  // Stops active couriers, wipes old channel configs, loads the restored ones, and restarts delivery if it was running.
  reload(channels: readonly [id: string, config: Uint8Array][]): void {
    const labels = this.#started ? this.#labels : undefined;
    this.stop();
    this.#priorityHeld.clear();
    for (const [id, config] of channels) this.open(id, config);
    if (labels) this.start(labels);
  }

  // Has the outbox and the channels looked at again: call it after the commit of what may have changed either. It returns
  // before that happens.
  wake(): void {
    if (!this.#started) return;
    for (const courier of this.#couriers.values()) courier.preempt();
    this.#woken ??= setImmediate(() => this.#deliver());
  }

  #deliver(): void {
    this.#woken = undefined;
    const { store, now, log } = this.#options;
    let channels: AlertChannel[];
    try {
      channels = store.do(listChannels);
    } catch (err) {
      return log.error("alerts: could not list the channels", { err: err as Error });
    }
    const live = new Set(channels.map(({ id }) => id));
    for (const [id, courier] of this.#couriers) {
      if (live.has(id)) continue;
      courier.stop();
      this.#couriers.delete(id);
    }
    for (const channel of channels) {
      if (!this.#couriers.has(channel.id)) this.#couriers.set(channel.id, new Courier(channel, { store, now, log, attempt: this.#attempt }));
      this.#couriers.get(channel.id)!.wake();
    }
  }

  // Queues an alert for each channel that takes it, in the caller's transaction, and returns for how many. The caller wakes
  // the delivery once it has committed.
  readonly notify = (tx: Tx, alert: Alert): number => {
    const channels = listChannels(tx).filter((channel) => takes(channel, alert.severity) && (!alert.warning || channel.lifecycleAlerts));
    const [payload, createdAt] = [writeAlert(alert), this.#options.now()];
    for (const { id } of channels) enqueueAlert(tx, { channelId: id, kind: alert.kind, incidentId: alert.incidentId ?? 0, priority: alert.priority ?? false, payload, createdAt });
    return channels.length;
  };

  // The alert for an entry of the audit log, in the transaction that appends it.
  alertAudit(tx: Tx, entry: AuditEntry): void {
    this.notify(tx, auditAlert(tx, entry));
  }

  // The alert for an incident that opened or escalated, in the transaction that changed it.
  alertIncident(tx: Tx, change: "opened" | "escalated", incident: Incident, detection: Detection): void {
    this.notify(tx, incidentAlert(tx, change, incident, detection));
  }

  // Alerts on the priority lane: disabled-key uses and canary uses go straight to the outbox without waiting for the
  // periodic event writer. Events are handled in bounded batches (at most maxPriorityBatch per transaction); if a batch
  // fails, each event is retried alone so one failing event costs no other its alert.
  readonly urgent = (events: readonly Event[]): void => {
    for (let i = 0; i < events.length; i += maxPriorityBatch) {
      this.#priorityBatch(events.slice(i, i + maxPriorityBatch));
    }
  };

  #priorityBatch(batch: readonly Event[]): void {
    const { store, log } = this.#options;
    const now = this.#options.now();
    const work: Event[] = [];
    for (const e of batch) {
      if (e.keyId === "" || !(e.canary || e.blockedCode === "key_disabled")) continue;
      const held = this.#priorityHeld.get(throttleID(e));
      if (held && now - held.at < usedKeyWindowMs && !e.canary) {
        // Count in memory so a hammered disabled key never waits on the store behind the writer or crowds out a canary.
        held.suppressed++;
        continue;
      }
      work.push(e);
    }
    if (work.length === 0) return;

    const pending = new Map<string, Throttled>();
    let queued = false;
    this.#priorityTxs++;
    try {
      store.do((tx) => {
        pending.clear();
        queued = false;
        for (const e of work) {
          if (this.#priorityUse(tx, pending, now, e)) queued = true;
        }
      });
    } catch (err) {
      if (work.length > 1) {
        log.warn("alerts: a batch of priority events failed; handling each alone", { events: work.length, err: err as Error });
        for (const e of work) this.#priorityBatch([e]);
        return;
      }
      return log.error("alerts: could not queue an alert for a priority event", { key: work[0].keyId, err: err as Error });
    }
    for (const [id, entry] of pending) {
      if (!this.#priorityHeld.has(id) && this.#priorityHeld.size >= maxThrottled) {
        for (const [key, value] of this.#priorityHeld) {
          if (now - value.at >= usedKeyWindowMs) this.#priorityHeld.delete(key);
        }
      }
      this.#priorityHeld.set(id, entry);
    }
    if (queued) this.wake();
  }

  #priorityUse(tx: Tx, pending: Map<string, Throttled>, now: number, e: Event): boolean {
    const id = throttleID(e);
    const t = pending.get(id) ?? this.#priorityHeld.get(id);
    const inWindow = t !== undefined && now - t.at < usedKeyWindowMs;
    let canary: Canary | undefined;
    let incidentId = 0;
    let firedNow = false;
    let news = false;
    if (e.canary) {
      const existing = found(() => canaryById(tx, e.keyId));
      if (existing) {
        if (isIgnored(existing, e.clientIP)) return false;
        const recorded = recordCanaryUse(tx, e.keyId, e.time, {
          address: e.clientIP, country: usableCountry(e.country), asn: e.asn, asOrg: clean(e.asOrg), client: clean(e.client),
        });
        firedNow = recorded.first;
        canary = recorded.canary;
        if (this.#options.canaryIncident) {
          const outcome = this.#options.canaryIncident(tx, e.keyId, e.time, {
            address: addressOf(e.clientIP), country: usableCountry(e.country), asn: e.asn, as_org: clean(e.asOrg), client: clean(e.client),
            detail: plantedDetail(canary),
          });
          incidentId = outcome.incidentId;
          news = outcome.news;
        }
      }
    }
    // Inside the window, only the first firing after creation/reset or a new/escalated incident alerts.
    if (inWindow && !firedNow && !news) {
      pending.set(id, { at: t.at, suppressed: t.suppressed + 1, incident: t.incident });
      return false;
    }
    const held = { uses: t?.suppressed ?? 0, incident: t && t.incident !== incidentId ? t.incident : 0 };
    const alert = usedKeyAlert(e, keyName(tx, e.keyId), canary, held, incidentId);
    this.notify(tx, alert);
    pending.set(id, { at: now, suppressed: 0, incident: incidentId });
    return true;
  }

  // Alerts when an upstream refuses kman's credential, which every request on it then meets: once in an hour.
  readonly refusals = (events: readonly Event[]): void => {
    for (const [upstream, [first, ...more]] of Map.groupBy(events.filter(refusesCredential), ({ upstreamId }) => upstreamId)) {
      this.#once(this.#refusals, upstream, more.length, "alerts: could not queue a credential warning", { upstream }, (tx, now, held) => refusedCredentialAlert(tx, first, now, held));
    }
  };

  // Queues what make returns, unless the subject has alerted within its window. When it can't be queued, or there is nothing
  // to say, the next event tries again. more is how many events of the subject came with this one.
  #once(throttle: Throttle, subject: string, more: number, problem: string, about: Record<string, string>, make: (tx: Tx, now: number, held: number) => Alert | undefined): void {
    const { store, log } = this.#options;
    const now = this.#options.now();
    if (throttle.holds(subject, now, more + 1)) return;
    let alert: Alert | undefined;
    try {
      store.do((tx) => {
        alert = make(tx, now, throttle.held(subject));
        if (alert) this.notify(tx, alert);
      });
    } catch (err) {
      return log.error(problem, { ...about, err: err as Error });
    }
    if (!alert) return;
    throttle.alerted(subject, now, more);
    this.wake();
  }

  // Raises the warnings that spend and expiry call for. The spend is what has been saved, a few seconds old at most.
  #check(labels: Labels): void {
    const { store, log } = this.#options;
    try {
      store.do((tx) => {
        if (listChannels(tx).length > 0) this.#warn(tx, periodOf(labels)); // with none, every warning would be left owed
      });
    } catch (err) {
      return log.error("alerts: could not check spend and expiry", { err: err as Error });
    }
    this.wake();
  }

  #warn(tx: Tx, period: Period): void {
    const { now, log, limits, softBudgets } = this.#options;
    const spend = Map.groupBy(spendSince(tx, period.from), ({ keyId }) => keyId);
    for (const key of listKeys(tx)) {
      if (key.status !== "active" || key.kind !== "standard") continue;
      const warnings = new KeyWarnings(tx, key, now(), this.notify);
      warnings.expiry();
      const spent = spend.get(key.id);
      if (!spent) continue;
      let limit: Limits;
      try {
        limit = limits(key.policyJSON);
      } catch (err) {
        log.warn("alerts: a key's policy could not be read, so it has no spend warnings", { key: key.id, err: err as Error });
        continue;
      }
      warnings.spend(limit, softBudgets(), period, new Map(spent.map(({ day, costMicro }) => [day, costMicro])));
    }
  }

  // Sends one test alert to a channel at once, whatever its minimum severity, and returns why it did not arrive, or "". It
  // is not in the outbox, and is not tried again.
  test(channelId: string): Promise<string> {
    return this.#sendNow(channelId, "test", attemptMs, (channel) => ({
      kind: "test", severity: "low", title: "kman test alert", time: this.#options.now(), evidence: [{ label: "Channel", value: channel.name }], commands: [channelsPage],
    }));
  }

  // Tells a channel in the same way that it is being removed, by whom and from which address: once it is gone, its own alert
  // of that can't reach it.
  removing(channelId: string, actor: string, clientIP: string, withinMs: number): Promise<string> {
    return this.#sendNow(channelId, `removal-${channelId}`, withinMs, (channel) => ({
      kind: "audit", severity: "high", title: "This alert channel is being removed", time: this.#options.now(), commands: [channelsPage, auditPage],
      evidence: [{ label: "Channel", value: channel.name }, { label: "Actor", value: actor }, { label: "Action", value: "alert_channel.delete" }, ...(clientIP === "" ? [] : [{ label: "From", value: clientIP }])],
    }));
  }

  async #sendNow(channelId: string, deliveryId: string, withinMs: number, make: (channel: AlertChannel) => Alert): Promise<string> {
    const channel = this.#options.store.do((tx) => channelById(tx, channelId));
    const stop = new AbortController();
    this.#now.add(stop);
    const outcome = await this.#send(channel, make(channel), deliveryId, stop, withinMs);
    this.#now.delete(stop);
    return outcome.ok ? "" : outcome.reason;
  }

  readonly #attempt = async (channel: AlertChannel, { id, payload }: OutboxAlert, stop: AbortController): Promise<Outcome> => {
    let alert: Alert;
    try {
      alert = readAlert(payload);
    } catch {
      return { ok: false, permanent: true, reason: "the alert in the outbox cannot be read" };
    }
    return this.#send(channel, alert, String(id), stop, attemptMs);
  };

  async #send(channel: AlertChannel, alert: Alert, deliveryId: string, stop: AbortController, withinMs: number): Promise<Outcome> {
    const config = this.#configs.get(channel.id);
    if (!config) return { ok: false, reason: "the channel's address is not loaded" };
    let parsed: ChannelConfig;
    try {
      parsed = JSON.parse(decodeUTF8(Buffer.from(config))) as ChannelConfig;
    } catch {
      return { ok: false, reason: "the channel's address is not loaded" };
    }
    if (!parsed || typeof parsed.url !== "string" || parsed.url === "") return { ok: false, reason: "the channel's address is not loaded" };
    const message = render(channel.kind, alert, parsed, deliveryId, this.#link(alert), this.#options.now());
    if (!message) return { ok: false, permanent: true, reason: `unknown channel kind ${quote(channel.kind)}` };
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), withinMs);
    try {
      return classify(await this.#options.send(parsed.url, message, AbortSignal.any([stop.signal, late.signal])));
    } catch (err) {
      return { ok: false, reason: late.signal.aborted ? `no answer within ${withinMs / 1000}s` : `could not reach the channel: ${errorText(err)}` };
    } finally {
      clearTimeout(timer);
    }
  }

  // The page of an alert's incident, only when the operator has said where the dashboard is.
  #link({ incidentId = 0 }: Alert): string {
    const origin = incidentId === 0 ? "" : this.#options.dashboardURL().replace(/\/+$/, "");
    return origin === "" ? "" : `${origin}/ui/incidents/${incidentId}`;
  }
}

const throttleID = (e: Event): string => (e.canary ? `canary/${e.keyId}` : `${e.blockedCode}/${e.keyId}`);

function addressOf(ip: string): string {
  if (ip === "") return "";
  const parsed = parseAddress(ip);
  return parsed && parsed.zone === "" ? formatAddress(plain(parsed)) : "";
}

// Where Node has other words for a status than Go.
const statusWords: Record<number, string> = { 413: "Request Entity Too Large", 414: "Request URI Too Long", 416: "Requested Range Not Satisfiable", 418: "I'm a teapot", 509: "" };
const longestWaitS = 9_000_000_000; // past any that means something

// A channel that is busy or broken is tried again. One that refuses an alert is not, since it would refuse it again.
function classify({ status, retryAfter = "" }: { status: number; retryAfter?: string }): Outcome {
  if (status >= 200 && status < 300) return { ok: true };
  const reason = `the channel answered ${status} ${statusWords[status] ?? http.STATUS_CODES[status] ?? ""}`;
  if (status !== 429 && status !== 408 && status < 500) return { ok: false, permanent: true, reason };
  const seconds = /^\+?\d+$/.test(retryAfter) ? Number(retryAfter) : 0;
  return { ok: false, reason, retryAfterMs: seconds <= longestWaitS ? seconds * 1000 : 0 };
}
