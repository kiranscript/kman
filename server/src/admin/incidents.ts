// Incidents: the open case for each key whose rules fired, and what a command does about the incident it is done for.
import { auditEntriesForIncident } from "../store/audit.ts";
import {
  incidentById, incidentQuietAfterMs, incidentRules, listDetections, listIncidents as queryIncidents,
  newestDetections, plantedAt, resolveIncident as resolveRow, severityRank, updateIncident,
  type Detection, type Evidence, type Incident as Row,
} from "../store/incidents.ts";
import { keyById } from "../store/keys.ts";
import { knownSourcesFor } from "../store/knownsources.ts";
import { networkOf } from "../store/places.ts";
import type { Tx } from "../store/tx.ts";
import { quote } from "../token/text.ts";
import { AuditEntry } from "./audit.ts";
import { conflict, found, invalid, stored } from "./errors.ts";
import { addKnownSourceInTx, checkSourceLabel, cleanLabel, KnownSource, knownSourceDTO, type ShownKnownSource } from "./knownsources.ts";
import { array, boolean, encode, int, int64, object, string, time, type Infer } from "./schema.ts";
import type { Admin, Caller, Command } from "./service.ts";
import { loadSettings } from "./settings.ts";

const defaultIncidentLimit = 50;
const maxIncidentLimit = 500;
const maxShownDetections = 100;
const recordedFirings = 100; // matches detect.maxDetectionsPerIncident
const maxNewestDetections = 10_000;
const ruleRetiredSecret = "retired_secret";

export const Incident = object("Incident", {
  id: int64.doc("A plain integer, as alerts and commands name it."),
  key_id: string,
  key_name: string.omitempty,
  planted: string.omitempty.doc("For a canary's incident, where the canary was planted, in the operator's words. A canary with no name is shown by it."),
  state: string.doc("open, acknowledged or resolved."),
  quiet: boolean.omitempty.doc("Nothing has fired for an hour. Display only: the incident is still unresolved, and a new firing on a quiet incident alerts again."),
  severity: string.doc("low, medium, high or critical: the highest of its detections."),
  rules: array(string).doc("The rules that have fired, in the order they first did."),
  detection_count: int64.doc("Every detection raised, repeats included. The detail lists at most 100 of them, every escalation included when there are 100 or fewer."),
  opened_at: time,
  last_fired_at: time,
  acknowledged_at: time.optional,
  acknowledged_by: string.omitempty,
  resolved_at: time.optional,
  resolved_by: string.omitempty.doc("An admin token's name, or system:detect when it expired."),
  resolution: string.omitempty.doc("confirmed, false_positive or expired."),
});

export const IncidentQuery = object("IncidentQuery", {
  open: boolean.doc("Only incidents that are not resolved."),
  key: string.doc("Only this key's incidents, by key id."),
  before: int64.doc("Only incidents with an id below this: the cursor for paging."),
  limit: int.doc("The most incidents to return, 1 to 500. Default 50."),
});

export const IncidentList = object("IncidentList", {
  incidents: array(Incident),
  more: boolean.doc("There are older incidents beyond this page: pass the last id as before."),
});

export const IncidentEvidence = object("IncidentEvidence", {
  address: string.omitempty.doc("The client address. Left out unless expose_client_addresses is on."),
  usual: string.omitempty.doc("For a new network, the networks the key normally uses, busiest first. Left out unless expose_client_addresses is on."),
  network: string.omitempty.doc("The network (IPv4 /24, IPv6 /64). Left out unless expose_client_addresses is on."),
  address_withheld: boolean.omitempty.doc("There is an address or network, which is left out because expose_client_addresses is off."),
  country: string.omitempty,
  asn: int64.omitempty,
  as_org: string.omitempty,
  client: string.omitempty.doc("What called: the User-Agent reduced to a product and major version."),
  observed: string.omitempty.doc("What the rule saw, for a rule that compares: a rate, a spend, a place."),
  baseline: string.omitempty.doc("What the key normally does."),
  detail: string.omitempty,
});

export const IncidentDetection = object("IncidentDetection", {
  id: int64,
  time,
  rule: string,
  severity: string,
  evidence: IncidentEvidence,
});

export const KnownSourceCandidate = object("KnownSourceCandidate", {
  kind: string.doc("cidr, country, asn or client."),
  value: string.omitempty.doc("The value to add. Empty for a network while expose_client_addresses is off."),
  label: string.omitempty,
  withheld: boolean.omitempty,
});

export const IncidentDetail = object("IncidentDetail", {
  ...Incident.fields,
  detections: array(IncidentDetection).doc(
    "What fired, oldest first, at most 100: the detections that escalated the incident (the first and the newest, if there are more), then the oldest and the newest of the rest. detection_count says how many there were.",
  ),
  actions: array(AuditEntry).doc(
    "The audit entries that carry the incident's id: its opening and escalations by system:detect, and what operators did about it. With the detections, the timeline.",
  ),
  known_source_candidates: array(KnownSourceCandidate).doc(
    "The places the detections saw, which this was me can add as known sources. None for a canary, and none from a retired_secret detection.",
  ),
  addresses_withheld: boolean.omitempty.doc("A client address or network was left out of the evidence because expose_client_addresses is off."),
});

export const ResolveIncidentRequest = object("ResolveIncidentRequest", {
  as: string.omitempty.doc(
    "confirmed (the default) or false_positive (false-positive is accepted). A false positive lets what the incident held out of the key's baseline back in, so it is the operator's call. expired is only ever set by kman.",
  ),
});

export const CandidateRef = object("CandidateRef", {
  kind: string.doc("cidr, country, asn or client."),
  value: string.doc("The candidate's value."),
});

export const ThisWasMeRequest = object("ThisWasMeRequest", {
  add_known_sources: boolean.omitempty.doc("Also add the places the incident saw as known sources, so they stop counting as new. Never for a canary."),
  install_wide: boolean.omitempty.doc("Add them for every key, not just this one. Needs add_known_sources."),
  kinds: array(string).omitempty.doc("Add only these kinds: country, asn, client, network. Default all. Needs add_known_sources."),
  label: string.omitempty.doc("The label for the known sources. Default says which incident they came from. Needs add_known_sources."),
  expected_candidates: array(CandidateRef).omitempty.doc(
    "Precondition: the non-withheld candidates the operator reviewed when opening confirmation. If the incident has seen any place not in this list, the request fails with conflict without resolving the incident or adding known sources.",
  ),
  selected_candidates: array(CandidateRef).omitempty.doc("Add only these specific candidates (each must be a place the incident saw). Needs add_known_sources."),
});

export const ThisWasMeResult = object("ThisWasMeResult", {
  incident: Incident,
  added: array(KnownSource).doc("The known sources added."),
  already_known: int.omitempty.doc("Places that were already known sources in that scope, so none was added."),
  withheld_networks: int.omitempty.doc("Networks that were not added, because adding one would give it out while expose_client_addresses is off."),
});

const thisWasMeKinds: readonly string[] = ["country", "asn", "client", "network"];

export type IncidentRef = { id: number };
type ShownIncident = Infer<typeof Incident>;

export function shownIncident(tx: Tx, row: Row, now: number): ShownIncident {
  return {
    id: row.id, key_id: row.keyId, key_name: found(() => keyById(tx, row.keyId))?.name ?? "", planted: plantedAt(tx, row.keyId) ?? "",
    state: row.state, quiet: row.state !== "resolved" && now - row.lastFiredAt >= incidentQuietAfterMs, severity: row.severity, rules: incidentRules(row), detection_count: row.detections,
    opened_at: row.openedAt, last_fired_at: row.lastFiredAt, acknowledged_at: row.acknowledgedAt || undefined, acknowledged_by: row.acknowledgedBy,
    resolved_at: row.resolvedAt || undefined, resolved_by: row.resolvedBy, resolution: row.resolution,
  };
}

// Lists incidents newest first with optional filtering and cursor paging.
export function listIncidents(admin: Admin, caller: Caller, req: Infer<typeof IncidentQuery>): Infer<typeof IncidentList> {
  if (req.limit < 0 || req.limit > maxIncidentLimit) throw invalid(`limit must be from 1 to ${maxIncidentLimit}`);
  if (req.before < 0) throw invalid("before must not be negative");
  const limit = req.limit || defaultIncidentLimit;
  return admin.read(caller, (tx) => {
    if (req.key !== "") stored(`key ${req.key}`, () => keyById(tx, req.key));
    const rows = queryIncidents(tx, { keyId: req.key, unresolvedOnly: req.open, before: req.before, limit: limit + 1 });
    const more = rows.length > limit;
    if (more) rows.pop();
    const now = admin.options.now();
    return { incidents: rows.map((row) => shownIncident(tx, row, now)), more };
  });
}

// Returns one incident with its detections, actions timeline and known-source candidates.
export function getIncident(admin: Admin, caller: Caller, { id }: IncidentRef): Infer<typeof IncidentDetail> {
  return admin.read(caller, (tx) => {
    const { expose_client_addresses: expose } = loadSettings(tx, admin.options.settingDefaults);
    const inc = stored(`incident ${id}`, () => incidentById(tx, id));
    const ds = readDetections(tx, inc.id);
    let addresses_withheld = false;
    const detections = shownDetections(ds, maxShownDetections).map((d) => {
      const { evidence, withheld } = evidenceDTO(d.evidenceJSON, expose);
      addresses_withheld ||= withheld;
      return { id: d.id, time: d.at, rule: d.rule, severity: d.severity, evidence };
    });
    const actions = auditEntriesForIncident(tx, inc.id).map((e) => ({
      id: e.id, time: e.ts, actor: e.actor, action: e.action, target_kind: e.targetKind, target_id: e.targetId,
      incident_id: e.incidentId, before: e.beforeJSON, after: e.afterJSON, client_ip: e.clientIP,
    }));
    const key = keyById(tx, inc.keyId);
    const known_source_candidates = key.kind === "canary" ? [] : candidates(ds, expose);
    return { ...shownIncident(tx, inc, admin.options.now()), detections, actions, known_source_candidates, addresses_withheld };
  });
}

// Moves an open incident to acknowledged. Idempotent when already acknowledged; conflict when resolved.
export async function acknowledgeIncident(admin: Admin, caller: Caller, { id }: IncidentRef): Promise<ShownIncident> {
  return admin.command(caller, ({ tx, now, caller: who, audit }) => {
    const inc = requireUnresolved(tx, id);
    const before = shownIncident(tx, inc, now);
    if (inc.state === "acknowledged") return before;
    const updated = stored(`incident ${id}`, () => updateIncident(tx, { ...inc, state: "acknowledged", acknowledgedAt: now, acknowledgedBy: who.actor }));
    const after = shownIncident(tx, updated, now);
    audit({ action: "incident.acknowledge", kind: "incident", id: String(inc.id), before: encode(Incident, before), after: encode(Incident, after), incidentId: inc.id });
    return after;
  });
}

function parseResolution(as: string): "confirmed" | "false_positive" {
  const normalized = as.trim().toLowerCase().replaceAll("-", "_");
  if (normalized === "" || normalized === "confirmed") return "confirmed";
  if (normalized === "false_positive") return "false_positive";
  throw invalid(`an incident is resolved as confirmed or false_positive, not ${quote(as)} (expired is only set by kman)`);
}

// Resolves an incident as confirmed (default) or false_positive. Idempotent for the same resolution; conflict otherwise.
export async function resolveIncident(admin: Admin, caller: Caller, { id }: IncidentRef, req: Infer<typeof ResolveIncidentRequest>): Promise<ShownIncident> {
  const res = parseResolution(req.as);
  return admin.command(caller, ({ tx, now, caller: who, audit }) => {
    const existing = stored(`incident ${id}`, () => incidentById(tx, id));
    if (existing.state === "resolved" && existing.resolution === res) return shownIncident(tx, existing, now);
    const inc = requireUnresolved(tx, id);
    const before = encode(Incident, shownIncident(tx, inc, now));
    const after = shownIncident(tx, stored(`incident ${id}`, () => resolveRow(tx, inc.id, res, now, who.actor)), now);
    audit({ action: "incident.resolve", kind: "incident", id: String(inc.id), before, after: encode(Incident, after), incidentId: inc.id });
    return after;
  });
}

// Resolves an incident as a false positive and optionally saves the places it saw as known sources (never for a canary).
export async function thisWasMe(
  admin: Admin,
  caller: Caller,
  { id }: IncidentRef,
  req: Infer<typeof ThisWasMeRequest>,
): Promise<Infer<typeof ThisWasMeResult>> {
  if (!req.add_known_sources && (req.install_wide || req.kinds.length > 0 || req.label !== "" || req.selected_candidates.length > 0)) {
    throw invalid("install_wide, kinds, selected_candidates and label belong to add_known_sources");
  }
  for (const kind of req.kinds) {
    if (!thisWasMeKinds.includes(kind)) throw invalid(`kind ${quote(kind)} is not one of country, asn, client or network`);
  }
  const label = req.label === "" ? `this was me: incident ${id}` : req.label;
  if (req.label !== "") checkSourceLabel(req.label);

  return admin.command(caller, ({ tx, now, caller: who, audit }) => {
    const inc = stored(`incident ${id}`, () => incidentById(tx, id));
    const key = keyById(tx, inc.keyId);
    if (req.add_known_sources && key.kind === "canary") {
      throw conflict(`incident ${id} is about a canary: a known source never silences a canary, so none is added`);
    }
    if (inc.state === "resolved" && inc.resolution !== "false_positive") {
      throw conflict(`incident ${id} is already resolved (${inc.resolution.replaceAll("_", " ")})`);
    }
    let currentCands: Infer<typeof KnownSourceCandidate>[] = [];
    if (req.expected_candidates.length > 0 || req.add_known_sources) {
      const { expose_client_addresses: expose } = loadSettings(tx, admin.options.settingDefaults);
      currentCands = candidates(readDetections(tx, inc.id), expose);
    }
    if (req.expected_candidates.length > 0) {
      for (const cand of currentCands) {
        if (cand.withheld) continue;
        if (!req.expected_candidates.some((e) => e.kind === cand.kind && e.value === cand.value)) {
          throw conflict(`incident ${id} saw new places after you opened this confirmation; refresh and review them before confirming`);
        }
      }
    }
    let incident: ShownIncident;
    if (inc.state !== "resolved") {
      const before = encode(Incident, shownIncident(tx, inc, now));
      incident = shownIncident(tx, stored(`incident ${id}`, () => resolveRow(tx, inc.id, "false_positive", now, who.actor)), now);
      audit({ action: "incident.this_was_me", kind: "incident", id: String(inc.id), before, after: encode(Incident, incident), incidentId: inc.id });
    } else {
      incident = shownIncident(tx, inc, now);
    }
    const added: ShownKnownSource[] = [];
    let already_known = 0;
    let withheld_networks = 0;
    if (!req.add_known_sources) return { incident, added, already_known, withheld_networks };

    const scope = req.install_wide ? "" : inc.keyId;
    const have = knownSourcesFor(tx, inc.keyId);
    for (const cand of currentCands) {
      const kind = cand.kind === "cidr" ? "network" : cand.kind;
      if (req.kinds.length > 0 && !req.kinds.includes(kind)) continue;
      if (cand.withheld) {
        withheld_networks++;
        continue;
      }
      if (req.selected_candidates.length > 0 && !req.selected_candidates.some((sel) => sel.kind === cand.kind && sel.value === cand.value)) {
        continue;
      }
      if (have.some((h) => h.kind === cand.kind && h.value === cand.value && (h.scope === "" || h.scope === scope))) {
        already_known++;
        continue;
      }
      const lbl = req.label === "" && cand.label !== "" ? cleanLabel(`${label} (${cand.label})`) : label;
      const created = addKnownSourceInTx(tx, { scope, kind: cand.kind as "cidr" | "country" | "asn" | "client", value: cand.value, label: lbl, createdBy: who.actor, createdAt: now }, inc.id, audit);
      have.push(created.row);
      added.push(knownSourceDTO(tx, created.row));
    }
    return { incident, added, already_known, withheld_networks };
  });
}

// Reads an incident's first recordedFirings detections plus the newest maxNewestDetections escalations after them.
// Exported for #315's thisWasMe.
export function readDetections(tx: Tx, incidentId: number): Detection[] {
  const ds = listDetections(tx, incidentId, recordedFirings);
  if (ds.length < recordedFirings) return ds;
  const last = ds[ds.length - 1].id;
  for (const d of newestDetections(tx, incidentId, maxNewestDetections)) {
    if (d.id > last) ds.push(d);
  }
  return ds;
}

// Picks at most limit detections, oldest first: every escalation, then the oldest and newest of the rest.
export function shownDetections(ds: readonly Detection[], limit: number): Detection[] {
  if (ds.length <= limit) return [...ds];
  const keep = Array.from({ length: ds.length }, () => false);
  let escalations: number[] = [];
  const rules = new Set<string>();
  let top = "";
  let latest = 0;
  for (let i = 0; i < ds.length; i++) {
    const d = ds[i];
    if (i === 0 || i >= recordedFirings || !rules.has(d.rule) || severityRank(d.severity) > severityRank(top) || d.at - latest >= incidentQuietAfterMs) {
      escalations.push(i);
    }
    rules.add(d.rule);
    if (severityRank(d.severity) > severityRank(top)) top = d.severity;
    if (d.at > latest) latest = d.at;
  }
  if (escalations.length > limit) escalations = [escalations[0], ...escalations.slice(-(limit - 1))];
  for (const i of escalations) keep[i] = true;
  const rest: number[] = [];
  for (let i = 0; i < ds.length; i++) if (!keep[i]) rest.push(i);
  const room = Math.min(limit - escalations.length, rest.length);
  const oldest = Math.floor((room + 1) / 2);
  for (const i of rest.slice(0, oldest)) keep[i] = true;
  if (room - oldest > 0) for (const i of rest.slice(-(room - oldest))) keep[i] = true;
  return ds.filter((_d, i) => keep[i]);
}

// Withholds address, network and usual unless expose is set.
export function evidenceDTO(raw: string, expose: boolean): { evidence: Infer<typeof IncidentEvidence>; withheld: boolean } {
  let ev: Evidence;
  try {
    const parsed = JSON.parse(raw) as Evidence | null;
    if (!parsed || typeof parsed !== "object") return { evidence: { address: "", usual: "", network: "", address_withheld: false, country: "", asn: 0, as_org: "", client: "", observed: "", baseline: "", detail: "" }, withheld: false };
    ev = parsed;
  } catch {
    return { evidence: { address: "", usual: "", network: "", address_withheld: false, country: "", asn: 0, as_org: "", client: "", observed: "", baseline: "", detail: "" }, withheld: false };
  }
  const base = {
    address: "", usual: "", network: "", address_withheld: false,
    country: ev.country ?? "", asn: ev.asn ?? 0, as_org: ev.as_org ?? "", client: ev.client ?? "",
    observed: ev.observed ?? "", baseline: ev.baseline ?? "", detail: ev.detail ?? "",
  };
  if (!ev.address && !ev.network && !ev.usual) return { evidence: base, withheld: false };
  if (!expose) return { evidence: { ...base, address_withheld: true }, withheld: true };
  return { evidence: { ...base, address: ev.address ?? "", network: ev.network ?? "", usual: ev.usual ?? "" }, withheld: false };
}

// Distinct places seen by non-retired-secret detections, in order first seen. Exported for #315's thisWasMe.
export function candidates(ds: readonly Detection[], expose: boolean): Infer<typeof KnownSourceCandidate>[] {
  const out: Infer<typeof KnownSourceCandidate>[] = [];
  const seen = new Set<string>();
  const add = (c: Infer<typeof KnownSourceCandidate>) => {
    const key = `${c.kind}/${c.value}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };
  for (const d of ds) {
    if (d.rule === ruleRetiredSecret) continue;
    let ev: Evidence;
    try {
      const parsed = JSON.parse(d.evidenceJSON) as Evidence | null;
      if (!parsed || typeof parsed !== "object") continue;
      ev = parsed;
    } catch {
      continue;
    }
    if (ev.country) add({ kind: "country", value: ev.country, label: "", withheld: false });
    if (ev.asn) add({ kind: "asn", value: String(ev.asn), label: ev.as_org ?? "", withheld: false });
    if (ev.client && ev.client !== "none" && ev.client !== "unknown") add({ kind: "client", value: ev.client, label: "", withheld: false });
    const net = ev.network || (ev.address ? networkOf(ev.address) : "");
    if (net !== "") {
      if (expose) add({ kind: "cidr", value: net, label: "", withheld: false });
      else add({ kind: "cidr", value: "", label: "", withheld: true });
    }
  }
  return out;
}

// The incident that a command on a key names, which must be about that key and not be resolved. 0 names none.
export function incidentForKey(tx: Tx, id: number, keyId: string): Row | undefined {
  const incident = unresolved(tx, id);
  if (incident && incident.keyId !== keyId) throw conflict(`incident ${id} is about key ${incident.keyId}, not key ${keyId}`);
  return incident;
}

// The same for a command on a credential: the incident must be about a key that is on it.
export function incidentForCredential(tx: Tx, id: number, credentialId: string): Row | undefined {
  const incident = unresolved(tx, id);
  if (incident && keyById(tx, incident.keyId).credentialId !== credentialId) throw conflict(`incident ${id} is about key ${incident.keyId}, which is not on this credential`);
  return incident;
}

function unresolved(tx: Tx, id: number): Row | undefined {
  return id === 0 ? undefined : requireUnresolved(tx, id);
}

function requireUnresolved(tx: Tx, id: number): Row {
  const incident = stored(`incident ${id}`, () => incidentById(tx, id));
  if (incident.state === "resolved") throw conflict(`incident ${id} is already resolved (${incident.resolution.replaceAll("_", " ")})`);
  return incident;
}

// Resolves an incident as confirmed, as part of the command that answered it.
export function confirmIncident({ tx, now, caller, audit }: Command, incident: Row): void {
  const before = encode(Incident, shownIncident(tx, incident, now));
  const after = encode(Incident, shownIncident(tx, resolveRow(tx, incident.id, "confirmed", now, caller.actor), now));
  audit({ action: "incident.resolve", kind: "incident", id: String(incident.id), before, after, incidentId: incident.id });
}
