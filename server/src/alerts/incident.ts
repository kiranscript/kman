import { incidentRules, severityRank, type Detection, type Evidence, type Incident } from "../store/incidents.ts";
import type { Tx } from "../store/tx.ts";
import { keyName, type Alert, type Fact } from "./alert.ts";
import { clean, cleanTo, usableCountry } from "./used-key.ts";

const ruleRetiredSecret = "retired_secret";
const maxLong = 300;

// The incident engine's producer (SPEC §9, §10): detect calls Alerts.alertIncident in the transaction that opens or
// escalates an incident so the alert and incident commit together. High and critical incidents take the priority lane.
export function incidentAlert(tx: Tx, change: "opened" | "escalated", inc: Incident, det: Detection): Alert {
  const severity = severityRank(inc.severity) > 0 ? inc.severity : "medium";
  const rules = incidentRules(inc);
  const id = String(inc.id);
  const evidence = parseFacts(det.rule, det.evidenceJSON);
  evidence.push({ label: "Detections", value: `${inc.detections} so far` });
  const commands =
    rules.length === 1 && rules[0] === ruleRetiredSecret
      ? [
          `Dashboard: /ui/incidents/${id} (GET /admin/v1/incidents/${id})`,
          `Acknowledge: POST /admin/v1/incidents/${id}/acknowledge`,
          `Key rotations: GET /admin/v1/keys/${inc.keyId}/rotations`,
        ]
      : [
          `Dashboard: /ui/incidents/${id} (GET /admin/v1/incidents/${id})`,
          `Acknowledge: POST /admin/v1/incidents/${id}/acknowledge`,
          `Disable key: POST /admin/v1/keys/${inc.keyId}/disable`,
          `Rotate key: POST /admin/v1/keys/${inc.keyId}/rotate`,
          `False positive: POST /admin/v1/incidents/${id}/this-was-me`,
        ];
  return {
    kind: "incident",
    severity,
    priority: severityRank(severity) >= severityRank("high"),
    title: change === "escalated" ? "Incident escalated" : "Incident opened",
    keyId: inc.keyId,
    keyName: keyName(tx, inc.keyId),
    incidentId: inc.id,
    rules,
    evidence,
    commands,
    time: det.at,
  };
}

function parseFacts(rule: string, raw: string): Fact[] {
  let ev: Evidence;
  try {
    const parsed = JSON.parse(raw) as Evidence | null;
    if (!parsed || typeof parsed !== "object") return [];
    ev = parsed;
  } catch {
    return [];
  }
  if (rule.startsWith("new_")) return locationFacts(ev);
  if (rule === ruleRetiredSecret) return retiredFacts(ev);
  return evidenceFacts(ev);
}

function retiredFacts(ev: Evidence): Fact[] {
  return [...longFact("Old secret", ev.observed), ...evidenceFacts({ ...ev, observed: undefined })];
}

function locationFacts(ev: Evidence): Fact[] {
  const out: Fact[] = [];
  const observed = clean(ev.observed ?? "");
  if (observed !== "") out.push({ label: "New place", value: observed });
  out.push(...longFact("Usually used from", ev.baseline));
  out.push(...longFact("Usual networks", ev.usual));
  return [...out, ...evidenceFacts({ ...ev, observed: undefined, baseline: undefined, usual: undefined })];
}

function longFact(label: string, value: string | undefined): Fact[] {
  const cleaned = cleanTo(value ?? "", maxLong);
  return cleaned === "" ? [] : [{ label, value: cleaned }];
}

function evidenceFacts(ev: Evidence): Fact[] {
  const out: Fact[] = [];
  const add = (label: string, value: string | undefined) => {
    const cleaned = clean(value ?? "");
    if (cleaned !== "") out.push({ label, value: cleaned });
  };
  add("From", ev.address);
  add("Network", ev.network);
  add("Country", usableCountry(ev.country ?? ""));
  if (ev.asn) add("ASN", `AS${ev.asn} ${clean(ev.as_org ?? "")}`.trimEnd());
  add("Client", ev.client);
  add("Observed", ev.observed);
  add("Baseline", ev.baseline);
  add("Detail", ev.detail);
  return out;
}
