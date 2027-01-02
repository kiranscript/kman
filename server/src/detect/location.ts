// New-location rules (SPEC §10, #89): after a key's learning period, its first use from a country, ASN, network or
// client it has never been used from raises a detection. A place is new exactly once, in the transaction that records it.
import { parsePolicy, ruleEnabled, learningPeriodOf, type Policy } from "../policy/policy.ts";
import { found } from "../store/errors.ts";
import { severityRank, unresolvedIncident, updateIncident, type Evidence, type Severity } from "../store/incidents.ts";
import { keyById } from "../store/keys.ts";
import { knownSourcesFor } from "../store/knownsources.ts";
import { learningStart, networkOf, usualPlaces, type NewPlace, type Place, type PlaceKind } from "../store/places.ts";
import { defaultLearningPeriodMs, learningPeriod } from "../store/settings.ts";
import type { Tx } from "../store/tx.ts";
import type { Logger } from "../token/log.ts";
import { matchKnownPlace, type DetectionInput, type Outcome } from "./incidents.ts";
import { observeRetired } from "./retired.ts";

export const ruleNewCountry = "new_country";
export const ruleNewASN = "new_asn";
export const ruleNewNetwork = "new_network";
export const ruleNewClient = "new_client";

// Bounds the detection rows kept under one incident (SPEC §10) and the location detection groups one batch raises per key
// and across all keys so a flood cannot stall the writer.
export const maxDetectionsPerIncident = 100;
export const maxDetectionGroupsPerKeyPerBatch = maxDetectionsPerIncident;
export const maxDetectionGroupsPerBatch = 1000;

const usualShown = 3;
const maxText = 64;
const nsPerMs = 1_000_000n;

// Structural view of an event row so detect never imports events (ADR 0006).
export type ObservedEvent = {
  time: number;
  kind: "request" | "blocked" | "session";
  keyId: string;
  unproven: boolean;
  rotatedAt: number;
  clientIP: string;
  country: string;
  asn: number;
  asOrg: string;
  client: string;
  blockedCode: string;
};

export type ObserveContext = {
  quietAfterMs: number;
  maxDetectionGroupsPerBatch: number;
  log: Logger;
  hasAlerts: boolean;
  raiseGroup: (tx: Tx, ds: readonly DetectionInput[]) => Outcome[];
  markWakePending: () => void;
};

type LocationRule = { kind: PlaceKind; rule: string; severity: Severity };

const locationRules: readonly LocationRule[] = [
  { kind: "country", rule: ruleNewCountry, severity: "high" },
  { kind: "asn", rule: ruleNewASN, severity: "medium" },
  { kind: "network", rule: ruleNewNetwork, severity: "low" },
  { kind: "client", rule: ruleNewClient, severity: "medium" },
];

const ruleOf = (kind: PlaceKind): LocationRule | undefined => locationRules.find((r) => r.kind === kind);

type UsualCache = { places: Place[]; total: number };

const emptyPolicy: Policy = {
  allowedPaths: [],
  allowedModels: [],
  allowedCIDRs: [],
  allowedCountries: [],
  rpmLimit: 0,
  dailyCapMicro: 0n,
  monthlyCapMicro: 0n,
  dailyBudgetMicro: 0n,
  monthlyBudgetMicro: 0n,
  softBudgetPercents: [],
  learningPeriod: "",
  rulesOff: [],
};

// Reads a key's policy JSON, falling back to the default (all rules on, no override) on unreadable JSON.
export function readPolicyOrDefault(raw: string, log: Logger, keyId: string, message: string): Policy {
  try {
    return parsePolicy(raw);
  } catch (err) {
    log.error(message, { key: keyId, err: err as Error });
    return emptyPolicy;
  }
}

// Makes text from a database file or header safe to display: control and bidi format chars to spaces, whitespace runs collapsed, capped at 64 runes.
export function cleanText(s: string): string {
  const cleaned = s.replace(/[\p{Cc}\p{Cf}]/gu, " ").split(/\p{White_Space}+/u).filter((word) => word !== "").join(" ");
  const runes = Array.from(cleaned);
  return runes.length > maxText ? `${runes.slice(0, maxText).join("")}…` : cleaned;
}

// Observes one batch of events and its newly recorded places inside the transaction that stored them.
export function observePlacesIn(ctx: ObserveContext, tx: Tx, rows: readonly ObservedEvent[], fresh: readonly NewPlace[]): void {
  observeRetired(ctx, tx, rows);
  const keys: string[] = [];
  const byKey = new Map<string, NewPlace[]>();
  const freshOf = new Map<string, NewPlace[]>();
  for (const p of fresh) {
    let all = freshOf.get(p.keyId);
    if (!all) freshOf.set(p.keyId, (all = []));
    all.push(p);
    if (!ruleOf(p.kind)) continue;
    let list = byKey.get(p.keyId);
    if (!list) {
      keys.push(p.keyId);
      byKey.set(p.keyId, (list = []));
    }
    list.push(p);
  }
  if (keys.length === 0) return;

  let installMs = defaultLearningPeriodMs;
  try {
    installMs = learningPeriod(tx);
  } catch (err) {
    ctx.log.error("detect: could not read the learning_period setting; using the default", { err: err as Error });
  }
  const batchGroups = { count: 0 };
  for (const id of keys) {
    observeKey(ctx, tx, id, rows, byKey.get(id)!, freshOf.get(id)!, installMs, batchGroups);
  }
}

function observeKey(
  ctx: ObserveContext,
  tx: Tx,
  id: string,
  rows: readonly ObservedEvent[],
  cands: readonly NewPlace[],
  fresh: readonly NewPlace[],
  installMs: number,
  batchGroups: { count: number },
): void {
  const key = found(() => keyById(tx, id));
  if (!key || key.kind === "canary") return;
  const pol = readPolicyOrDefault(key.policyJSON, ctx.log, id, "detect: a key's policy cannot be read; its location rules use the defaults");
  const start = learningStart(tx, id);
  if (start === undefined) return;

  // policy.learningPeriodOf returns nanoseconds (bigint); store times and learningPeriod(tx) are milliseconds.
  const periodNs = learningPeriodOf(pol) ?? BigInt(installMs) * nsPerMs;
  const startNs = BigInt(start) * nsPerMs;
  const learnedNs = startNs + periodNs;
  const learnedMs = Number(learnedNs / nsPerMs);

  const order: number[] = [];
  const byEvent = new Map<number, NewPlace[]>();
  for (const p of cands) {
    const r = ruleOf(p.kind)!;
    const at = Math.trunc(p.at);
    const atNs = BigInt(at) * nsPerMs;
    if (!ruleEnabled(pol, r.rule) || atNs <= startNs || atNs < learnedNs) continue;
    let group = byEvent.get(p.event);
    if (!group) {
      order.push(p.event);
      byEvent.set(p.event, (group = []));
    }
    group.push(p);
  }
  if (order.length === 0) return;

  const sources = knownSourcesFor(tx, id);
  const usual = new Map<PlaceKind, UsualCache>();
  const raised = new Set<string>();
  let groups = 0;
  let dropped = 0;
  let unraised = 0;
  let lastUnraised = 0;
  let lastFired = 0;

  for (const i of order) {
    const row = rows[i];
    const origin = { address: row.clientIP, country: row.country, asn: row.asn, client: row.client };
    const ds: DetectionInput[] = [];
    let capped = false;
    for (const p of byEvent.get(i)!) {
      if (matchKnownPlace(sources, id, false, p.kind, origin)) continue;
      const full = groups >= maxDetectionGroupsPerKeyPerBatch || batchGroups.count >= ctx.maxDetectionGroupsPerBatch;
      const at = Math.trunc(p.at);
      const r = ruleOf(p.kind)!;
      if (full && raised.has(r.rule) && lastFired !== 0 && at - lastFired < ctx.quietAfterMs) {
        capped = true;
        unraised++;
        if (at > lastUnraised) lastUnraised = at;
        if (at > lastFired) lastFired = at;
        continue;
      }
      ds.push(locationDetection(tx, row, p, fresh, learnedMs, usual));
    }
    if (ds.length === 0) {
      if (capped) dropped++;
      continue;
    }
    groups++;
    batchGroups.count++;
    ds.sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
    const outs = ctx.raiseGroup(tx, ds);
    const inc = outs[outs.length - 1].incident;
    if (inc.lastFiredAt > lastFired) lastFired = inc.lastFiredAt;
    let shouldWake = false;
    for (let j = 0; j < outs.length; j++) {
      raised.add(ds[j].rule);
      if (outs[j].change !== "repeated" && !ds[j].silent && ctx.hasAlerts) shouldWake = true;
    }
    if (shouldWake) tx.afterCommit(ctx.markWakePending);
  }

  if (unraised > 0) {
    const inc = found(() => unresolvedIncident(tx, id));
    if (inc) {
      updateIncident(tx, { ...inc, detections: inc.detections + unraised, lastFiredAt: Math.max(inc.lastFiredAt, lastUnraised) });
    }
  }
  if (dropped > 0) {
    ctx.log.warn("detect: a batch held more new places than detections are raised for; the rest were counted on the key's incident and not raised", {
      key: id,
      requests: dropped,
    });
  }
}

function locationDetection(
  tx: Tx,
  row: ObservedEvent,
  p: NewPlace,
  fresh: readonly NewPlace[],
  learnedMs: number,
  cache: Map<PlaceKind, UsualCache>,
): DetectionInput {
  const r = ruleOf(p.kind)!;
  const ev: Evidence = {
    address: cleanText(row.clientIP),
    network: networkOf(row.clientIP),
    country: cleanText(row.country),
    asn: row.asn,
    as_org: cleanText(row.asOrg),
    client: cleanText(row.client),
  };
  if (row.kind === "blocked") {
    const code = cleanText(row.blockedCode);
    ev.detail = code !== "" ? `the request was refused (${code})` : "the request was refused";
  }
  let up = cache.get(p.kind);
  if (!up) {
    const except = fresh.filter((f) => f.keyId === p.keyId && f.kind === p.kind).map((f) => f.value);
    up = usualPlaces(tx, p.keyId, p.kind, except, learnedMs, usualShown);
    if (up.total === 0) up = usualPlaces(tx, p.keyId, p.kind, except, 0, usualShown);
    cache.set(p.kind, up);
  }
  if (p.kind === "country") {
    ev.observed = `new country ${cleanText(p.value)}`;
  } else if (p.kind === "asn") {
    ev.observed = `new ASN AS${cleanText(p.value)}`;
    const org = cleanText(p.label);
    if (org !== "") {
      ev.observed += ` (${org})`;
      ev.as_org = org;
    }
  } else if (p.kind === "network") {
    ev.observed = "new network";
  } else {
    ev.observed = `new client ${cleanText(p.value)}`;
  }
  if (up.total === 0) {
    ev.baseline = "no usual places recorded";
  } else if (p.kind === "network") {
    ev.baseline = `${up.total} usual ${plural(up.total, "network", "networks")}`;
    ev.usual = usualText(p.kind, up.places, up.total);
  } else {
    ev.baseline = usualText(p.kind, up.places, up.total);
  }
  return { keyId: p.keyId, rule: r.rule, severity: r.severity, at: row.time, evidence: ev };
}

function usualText(kind: PlaceKind, places: readonly Place[], total: number): string {
  const parts = places.map((p) => {
    let name = cleanText(p.value);
    if (kind === "asn") {
      name = `AS${name}`;
      const org = cleanText(p.label);
      if (org !== "") name += ` ${org}`;
    }
    return `${name} (${p.count} ${plural(p.count, "request", "requests")})`;
  });
  const more = total - places.length;
  if (more > 0) parts.push(`and ${more} more`);
  return parts.join(", ");
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
