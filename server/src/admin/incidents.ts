// What a command on a key or a credential does about the incident it is done for.
import { incidentById, plantedAt, resolveIncident, type Incident as Row } from "../store/incidents.ts";
import { keyById } from "../store/keys.ts";
import type { Tx } from "../store/tx.ts";
import { conflict, found, stored } from "./errors.ts";
import { array, boolean, encode, int64, object, string, time, type Infer } from "./schema.ts";
import type { Command } from "./service.ts";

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

const quietAfterMs = 60 * 60 * 1000;

function shownIncident(tx: Tx, row: Row, now: number): Infer<typeof Incident> {
  return {
    id: row.id, key_id: row.keyId, key_name: found(() => keyById(tx, row.keyId))?.name ?? "", planted: plantedAt(tx, row.keyId) ?? "",
    state: row.state, quiet: row.state !== "resolved" && now - row.lastFiredAt >= quietAfterMs, severity: row.severity, rules: rulesOf(row), detection_count: row.detections,
    opened_at: row.openedAt, last_fired_at: row.lastFiredAt, acknowledged_at: row.acknowledgedAt || undefined, acknowledged_by: row.acknowledgedBy,
    resolved_at: row.resolvedAt || undefined, resolved_by: row.resolvedBy, resolution: row.resolution,
  };
}

function rulesOf({ rulesJSON }: Row): string[] {
  try {
    const rules = JSON.parse(rulesJSON) as unknown;
    return Array.isArray(rules) && rules.every((rule) => typeof rule === "string") ? rules : [];
  } catch {
    return [];
  }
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
  if (id === 0) return undefined;
  const incident = stored(`incident ${id}`, () => incidentById(tx, id));
  if (incident.state === "resolved") throw conflict(`incident ${id} is already resolved (${incident.resolution.replaceAll("_", " ")})`);
  return incident;
}

// Resolves an incident as confirmed, as part of the command that answered it.
export function confirmIncident({ tx, now, caller, audit }: Command, incident: Row): void {
  const before = encode(Incident, shownIncident(tx, incident, now));
  const after = encode(Incident, shownIncident(tx, resolveIncident(tx, incident.id, "confirmed", now, caller.actor), now));
  audit({ action: "incident.resolve", kind: "incident", id: String(incident.id), before, after, incidentId: incident.id });
}
