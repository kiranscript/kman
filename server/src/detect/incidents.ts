// The incident state machine (SPEC §10, ADR 0014): one unresolved incident per key, opened and escalated by detections,
// and expired when nobody looks. It is the one writer of incidents besides the admin commands, writing as system:detect.
//
// Seam for #315: new-location and retired-secret rules live alongside this file in detect/, call raiseGroup/raise with
// matchKnownPlace, and wire their EventPipeline observer via markWakePending/afterCommit.
import { appendAudit } from "../store/audit.ts";
import {
  addDetection, countDetections, createIncident, expirableIncidents, incidentExpireAfterMs, incidentQuietAfterMs,
  incidentRules, severityRank, unresolvedIncident, updateIncident,
  type Detection, type Evidence, type Incident, type Severity,
} from "../store/incidents.ts";
import { encodeEvidence } from "../store/incidents.ts";
import { found, StoreError } from "../store/errors.ts";
import { keyById } from "../store/keys.ts";
import { names, type KnownSource } from "../store/knownsources.ts";
import type { NewPlace, PlaceKind } from "../store/places.ts";
import type { Store } from "../store/store.ts";
import type { Tx } from "../store/tx.ts";
import { formatAddress, parseAddress, plain } from "../token/address.ts";
import { writeJSON } from "../token/json.ts";
import { noLog, type Logger } from "../token/log.ts";
import {
  maxDetectionGroupsPerBatch as defaultMaxDetectionGroupsPerBatch, maxDetectionGroupsPerKeyPerBatch,
  maxDetectionsPerIncident, observePlacesIn, ruleNewASN, ruleNewClient, ruleNewCountry, ruleNewNetwork, type ObservedEvent,
} from "./location.ts";
import { maxRetiredPerKeyPerBatch } from "./retired.ts";

export {
  maxDetectionGroupsPerKeyPerBatch, maxDetectionsPerIncident, maxRetiredPerKeyPerBatch,
  ruleNewASN, ruleNewClient, ruleNewCountry, ruleNewNetwork, type ObservedEvent,
};
export const maxDetectionGroupsPerBatch = defaultMaxDetectionGroupsPerBatch;

// Who kman records as having made a change it decided on itself.
export const actor = "system:detect";
export const canaryRule = "canary";
export const ruleRetiredSecret = "retired_secret";

// Fixed timings (SPEC §10).
export const defaultQuietAfterMs = incidentQuietAfterMs;
export const defaultExpireAfterMs = incidentExpireAfterMs;
export const defaultSweepEveryMs = 15 * 60 * 1000;

const sweepBatch = 200;

export type Change = "opened" | "escalated" | "repeated";

export type DetectionInput = {
  keyId: string;
  rule: string;
  severity: Severity;
  at?: number; // 0 or omitted uses options.now()
  evidence: Evidence;
  // The caller alerts for this detection itself (a canary's alert has its own throttle, ADR 0013).
  silent?: boolean;
};

export type Outcome = {
  incident: Incident;
  change: Change;
  detection?: Detection; // undefined when a repeat past maxDetectionsPerIncident was only counted
  silent: boolean;
};

// Queues the alert for an incident that opened or escalated, in the caller's transaction so both commit together. alerts
// implements it, and the composition root wires them (detect never imports alerts, nor alerts detect).
export type IncidentAlerter = {
  alertIncident(tx: Tx, change: "opened" | "escalated", incident: Incident, detection: Detection): void;
  wake(): void;
};

export type EngineOptions = {
  store: Store;
  now: () => number;
  alerts?: IncidentAlerter;
  quietAfterMs?: number;
  expireAfterMs?: number;
  sweepEveryMs?: number;
  maxDetectionGroupsPerBatch?: number;
  log?: Logger;
  // Display name of a key for the log line (admin.keyLabel, which detect does not import).
  keyLabel?: (tx: Tx, keyId: string) => string;
};

// Where a request came from, as the location rules know it: what a known source is matched against.
export type Origin = {
  address: string; // empty for none
  country: string;
  asn: number;
  client: string;
};

// Whether an unresolved incident has gone without a firing for afterMs, as of now.
export function isQuiet(incident: Pick<Incident, "state" | "lastFiredAt">, now: number, afterMs = defaultQuietAfterMs): boolean {
  return incident.state !== "resolved" && now - incident.lastFiredAt >= afterMs;
}

// Returns the known source that silences a new place of this kind for a request from origin, or undefined.
// A CIDR silences every kind of place for that request; country, asn and client silence only their own kind.
// A canary is never matched (ADR 0013).
export function matchKnownPlace<S extends Pick<KnownSource, "scope" | "kind" | "value">>(
  sources: readonly S[],
  keyId: string,
  canary: boolean,
  kind: PlaceKind,
  origin: Origin,
): S | undefined {
  if (canary) return undefined;
  const parsed = origin.address === "" ? undefined : parseAddress(origin.address);
  const address = parsed && parsed.zone === "" ? formatAddress(plain(parsed)) : "";
  for (const s of sources) {
    if (s.scope !== "" && s.scope !== keyId) continue;
    if (s.kind === "cidr") {
      if (address !== "" && names(s, "network", address)) return s;
      continue;
    }
    if (kind === "country" && names(s, kind, origin.country)) return s;
    if (kind === "asn" && origin.asn !== 0 && names(s, kind, String(origin.asn))) return s;
    if (kind === "client" && names(s, kind, origin.client)) return s;
  }
  return undefined;
}

export class Engine {
  readonly #store: Store;
  readonly #now: () => number;
  readonly #alerts: IncidentAlerter | undefined;
  readonly #quietAfterMs: number;
  readonly #expireAfterMs: number;
  readonly #sweepEveryMs: number;
  readonly #maxDetectionGroupsPerBatch: number;
  readonly #log: Logger;
  readonly #keyLabel: ((tx: Tx, keyId: string) => string) | undefined;
  #wakePending = false;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: EngineOptions) {
    this.#store = options.store;
    this.#now = options.now;
    this.#alerts = options.alerts;
    this.#quietAfterMs = options.quietAfterMs && options.quietAfterMs > 0 ? options.quietAfterMs : defaultQuietAfterMs;
    this.#expireAfterMs = options.expireAfterMs && options.expireAfterMs > 0 ? options.expireAfterMs : defaultExpireAfterMs;
    this.#sweepEveryMs = options.sweepEveryMs && options.sweepEveryMs > 0 ? options.sweepEveryMs : defaultSweepEveryMs;
    this.#maxDetectionGroupsPerBatch =
      options.maxDetectionGroupsPerBatch && options.maxDetectionGroupsPerBatch > 0 ? options.maxDetectionGroupsPerBatch : defaultMaxDetectionGroupsPerBatch;
    this.#log = options.log ?? noLog;
    this.#keyLabel = options.keyLabel;
  }

  // EventPipeline observer: raises retired_secret and new-location detections in the transaction that records the batch.
  observePlaces(tx: Tx, rows: readonly ObservedEvent[], fresh: readonly NewPlace[]): void {
    observePlacesIn(
      {
        quietAfterMs: this.#quietAfterMs,
        maxDetectionGroupsPerBatch: this.#maxDetectionGroupsPerBatch,
        log: this.#log,
        hasAlerts: this.#alerts !== undefined,
        raiseGroup: (t, ds) => this.raiseGroup(t, ds),
        markWakePending: () => this.markWakePending(),
      },
      tx,
      rows,
      fresh,
    );
  }

  // Runs raise in its own transaction and wakes the alert dispatcher once committed.
  raiseNow(d: DetectionInput): Outcome {
    const out = this.#store.do((tx) => this.raise(tx, d));
    this.wake(out);
    return out;
  }

  wake(out: Outcome): void {
    if (this.#alerts && out.change !== "repeated" && !out.silent) this.#alerts.wake();
  }

  wakeGroup(outs: readonly Outcome[]): void {
    if (this.#alerts && outs.some((out) => out.change !== "repeated" && !out.silent)) this.#alerts.wake();
  }

  // Seam for #315's EventPipeline observer: mark during tx when an alert was queued, then call afterCommit() once committed.
  markWakePending(): void {
    this.#wakePending = true;
  }

  afterCommit(): void {
    if (!this.#wakePending) return;
    this.#wakePending = false;
    this.#alerts?.wake();
  }

  // Records a detection in the caller's transaction and moves the key's incident.
  raise(tx: Tx, d: DetectionInput): Outcome {
    return this.#raise(tx, d, false);
  }

  // Records detections for one key and one cause. Each moves the incident as raise does, and the group alerts once for
  // the highest-severity non-repeated non-silent detection using the incident's final state.
  raiseGroup(tx: Tx, ds: readonly DetectionInput[]): Outcome[] {
    if (ds.length === 0) return [];
    const outs: Outcome[] = [];
    let best = -1;
    let worst = -1;
    for (let i = 0; i < ds.length; i++) {
      const d = ds[i];
      if (d.keyId !== ds[0].keyId) throw new Error("detect: a group of detections is about one key");
      const out = this.#raise(tx, d, true);
      outs.push(out);
      if (out.change !== "repeated" && !d.silent && (best < 0 || severityRank(d.severity) > severityRank(ds[best].severity))) best = i;
      if (out.change !== "repeated" && (worst < 0 || severityRank(d.severity) > severityRank(ds[worst].severity))) worst = i;
    }
    const latest = outs[outs.length - 1].incident;
    if (worst >= 0) this.#logAfterCommit(tx, outs[worst].change, latest, ds[worst].rule);
    if (best >= 0 && this.#alerts && outs[best].detection) {
      this.#alerts.alertIncident(tx, outs[best].change as "opened" | "escalated", latest, outs[best].detection!);
    }
    return outs;
  }

  #raise(tx: Tx, d: DetectionInput, grouped: boolean): Outcome {
    if (d.keyId === "") throw new Error("detect: a detection needs a key");
    if (d.rule === "") throw new Error("detect: a detection needs a rule");
    if (severityRank(d.severity) === 0) throw new Error(`detect: severity ${JSON.stringify(d.severity)} is not low, medium, high or critical`);
    const at = d.at || this.#now();
    const evidenceJSON = encodeEvidence(d.evidence);
    const silent = d.silent === true;

    let inc: Incident;
    let change: Change;
    let existing: Incident | undefined;
    try {
      existing = unresolvedIncident(tx, d.keyId);
    } catch (err) {
      if (!(err instanceof StoreError && err.problem === "not_found")) throw err;
    }

    if (!existing) {
      inc = createIncident(tx, { keyId: d.keyId, severity: d.severity, rulesJSON: writeJSON([d.rule]), detections: 1, openedAt: at, lastFiredAt: at });
      change = "opened";
    } else {
      const rules = incidentRules(existing);
      const newRule = !rules.includes(d.rule);
      const higher = severityRank(d.severity) > severityRank(existing.severity);
      change = newRule || higher || isQuiet(existing, at, this.#quietAfterMs) ? "escalated" : "repeated";
      if (newRule) rules.push(d.rule);
      inc = {
        ...existing,
        rulesJSON: writeJSON(rules),
        severity: higher ? d.severity : existing.severity,
        detections: existing.detections + 1,
        lastFiredAt: Math.max(existing.lastFiredAt, at),
      };
    }

    if (change === "repeated" && inc.detections > maxDetectionsPerIncident && countDetections(tx, inc.id, maxDetectionsPerIncident) >= maxDetectionsPerIncident) {
      return { incident: updateIncident(tx, inc), change, silent };
    }

    const row = addDetection(tx, { incidentId: inc.id, keyId: d.keyId, at, rule: d.rule, severity: d.severity, evidenceJSON });
    if (change !== "repeated" && !silent && this.#alerts) inc.alertedSeverity = inc.severity;
    inc = updateIncident(tx, inc);
    const out: Outcome = { incident: inc, change, detection: row, silent };
    if (change === "repeated") return out;

    this.#audit(tx, at, change === "opened" ? "incident.open" : "incident.escalate", inc, d.rule);
    if (!grouped) this.#logAfterCommit(tx, change, inc, d.rule);
    if (!silent && !grouped && this.#alerts) this.#alerts.alertIncident(tx, change, inc, row);
    return out;
  }

  // Logs once the transaction commits so rollbacks say nothing. Never logs a client address (ADR 0010).
  #logAfterCommit(tx: Tx, change: Change, inc: Incident, rule: string): void {
    const label = this.#label(tx, inc.keyId);
    const level = inc.severity === "critical" ? "error" : "warn";
    tx.afterCommit(() => {
      this.#log[level](`incident ${change}`, { id: inc.id, severity: inc.severity, rule, key: label, dashboard: `/ui/incidents/${inc.id}` });
    });
  }

  #label(tx: Tx, keyId: string): string {
    if (this.#keyLabel) return this.#keyLabel(tx, keyId);
    const key = found(() => keyById(tx, keyId));
    return key?.name || keyId;
  }

  #audit(tx: Tx, at: number, action: string, inc: Incident, rule: string): void {
    const afterJSON = writeJSON({
      state: inc.state,
      severity: inc.severity,
      rules: incidentRules(inc),
      rule: rule || undefined,
      resolution: inc.resolution || undefined,
    });
    appendAudit(tx, {
      ts: at, actor, action, targetKind: "incident", targetId: String(inc.id), incidentId: inc.id,
      beforeJSON: "", afterJSON, clientIP: "", requestId: "",
    });
  }

  // Expires open, non-critical incidents quiet for expireAfterMs as resolved/expired by system:detect (no alert).
  sweep(): number {
    const now = this.#now();
    return this.#store.do((tx) => {
      const stale = expirableIncidents(tx, now - this.#expireAfterMs, sweepBatch);
      for (const inc of stale) {
        const expired = updateIncident(tx, { ...inc, state: "resolved", resolution: "expired", resolvedAt: now, resolvedBy: actor });
        this.#audit(tx, now, "incident.expire", expired, "");
      }
      return stale.length;
    });
  }

  // Sweeps immediately, then every sweepEveryMs until stopSweep().
  startSweep(): void {
    this.stopSweep();
    const run = () => {
      try {
        const count = this.sweep();
        if (count > 0) this.#log.info("detect: expired incidents nobody acknowledged", { count });
      } catch (err) {
        this.#log.error("detect: could not expire quiet incidents", { err: err as Error });
      }
    };
    run();
    this.#timer = setInterval(run, this.#sweepEveryMs);
  }

  stopSweep(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  // Temporarily stops the expiry sweep and clears any pending wake, returning a callback that restarts it if it was running.
  pause(): () => void {
    const was = this.#timer !== undefined;
    this.stopSweep();
    this.#wakePending = false;
    return () => {
      if (was) this.startSweep();
    };
  }
}
