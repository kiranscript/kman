// Retired-secret detection (#220): raised whenever a secret replaced by rotation is used while kman keeps its hash.
// High by default, critical when the rotation answered an incident. Known sources never silence it.
import { ruleEnabled } from "../policy/policy.ts";
import { auditEntriesOf } from "../store/audit.ts";
import { found } from "../store/errors.ts";
import { unresolvedIncident, updateIncident, type Evidence } from "../store/incidents.ts";
import { keyById } from "../store/keys.ts";
import { networkOf } from "../store/places.ts";
import type { Tx } from "../store/tx.ts";
import { ruleRetiredSecret, type DetectionInput } from "./incidents.ts";
import { cleanText, readPolicyOrDefault, type ObserveContext, type ObservedEvent } from "./location.ts";

// Bounds retired_secret detection rows per key per batch; excess uses still bump the incident counter.
export const maxRetiredPerKeyPerBatch = 10;

export function observeRetired(ctx: ObserveContext, tx: Tx, rows: readonly ObservedEvent[]): void {
  const keys: string[] = [];
  const byKey = new Map<string, ObservedEvent[]>();
  for (const r of rows) {
    if (r.keyId === "" || r.rotatedAt === 0) continue;
    let uses = byKey.get(r.keyId);
    if (!uses) {
      keys.push(r.keyId);
      byKey.set(r.keyId, (uses = []));
    }
    uses.push(r);
  }
  for (const id of keys) {
    raiseRetired(ctx, tx, id, byKey.get(id)!);
  }
}

function raiseRetired(ctx: ObserveContext, tx: Tx, id: string, uses: readonly ObservedEvent[]): void {
  const key = found(() => keyById(tx, id));
  if (!key) return;
  const pol = readPolicyOrDefault(key.policyJSON, ctx.log, id, "detect: a key's policy cannot be read; its rules use the defaults");
  if (!ruleEnabled(pol, ruleRetiredSecret)) return;

  const answered = answeredRotations(tx, id);
  const incidentOf = (r: ObservedEvent) => answered.get(r.rotatedAt) ?? 0;

  // Critical (incident-answering) uses first so the per-batch bound never drops one, then earliest timestamp first.
  const ordered = [...uses].sort((a, b) => {
    const ac = incidentOf(a) !== 0;
    const bc = incidentOf(b) !== 0;
    if (ac !== bc) return ac ? -1 : 1;
    return a.time - b.time;
  });

  const seen = new Set<string>();
  const ds: DetectionInput[] = [];
  let counted = 0;
  let last = 0;
  for (const r of ordered) {
    const from = `${r.clientIP}\0${r.client}\0${r.rotatedAt}`;
    if (seen.has(from) || ds.length >= maxRetiredPerKeyPerBatch) {
      counted++;
      if (r.time > last) last = r.time;
      continue;
    }
    seen.add(from);
    ds.push(retiredDetection(r, incidentOf(r)));
  }

  const outs = ctx.raiseGroup(tx, ds);
  if (ctx.hasAlerts && outs.some((out) => out.change !== "repeated")) tx.afterCommit(ctx.markWakePending);
  if (counted === 0) return;

  const inc = unresolvedIncident(tx, id);
  updateIncident(tx, { ...inc, detections: inc.detections + counted, lastFiredAt: Math.max(inc.lastFiredAt, last) });
}

function answeredRotations(tx: Tx, id: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const a of auditEntriesOf(tx, "key", id, "key.rotate")) {
    if (a.incidentId !== 0) out.set(a.ts, a.incidentId);
  }
  return out;
}

function retiredDetection(r: ObservedEvent, incident: number): DetectionInput {
  const code = cleanText(r.blockedCode);
  const ev: Evidence = {
    address: cleanText(r.clientIP),
    network: networkOf(r.clientIP),
    country: cleanText(r.country),
    asn: r.asn,
    as_org: cleanText(r.asOrg),
    client: cleanText(r.client),
    observed: `a secret rotated out on ${new Date(r.rotatedAt).toISOString().slice(0, 10)}`,
    detail: code !== "" ? `the request was refused (${code})` : "the request was refused",
  };
  let severity: DetectionInput["severity"] = "high";
  if (incident !== 0) {
    severity = "critical";
    ev.observed += `, by the rotation that answered incident ${incident}`;
  }
  return { keyId: r.keyId, rule: ruleRetiredSecret, severity, at: r.time, evidence: ev };
}
