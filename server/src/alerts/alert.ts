import { severities, type Severity } from "../store/alerts.ts";
import { found } from "../store/errors.ts";
import { keyById } from "../store/keys.ts";
import type { Tx } from "../store/tx.ts";
import { writeJSON } from "../token/json.ts";
import { parseTime, timeText } from "../token/time.ts";

export type { Severity };

// One line of evidence: what was seen.
export type Fact = { label: string; value: string };

// What kman tells an operator. It is made of names, ids, counts and addresses, and never holds a secret, nor anything that
// an app sent or received.
export type Alert = {
  kind: string; // what raised it, such as "audit" or "disabled_key"
  severity: Severity;
  warning?: boolean; // of spend or of a lifecycle, which a channel can turn off
  priority?: boolean; // it is sent before the rest of what waits for a channel
  title: string;
  keyId?: string; // the virtual key that it is about
  keyName?: string;
  incidentId?: number;
  rules?: string[];
  evidence: Fact[];
  commands: string[]; // what to do next: pages of the dashboard and paths of the admin API
  time: number;
};

// An alert as the outbox keeps it, which either kman reads.
export const writeAlert = (a: Alert): string =>
  writeJSON({
    kind: a.kind, severity: a.severity, warning: a.warning || undefined, priority: a.priority || undefined, title: a.title, key_id: a.keyId || undefined, key_name: a.keyName || undefined,
    incident_id: a.incidentId || undefined, rules: a.rules?.length ? a.rules : undefined, evidence: a.evidence.length > 0 ? a.evidence : undefined, commands: a.commands.length > 0 ? a.commands : undefined, time: timeText(a.time),
  });

// Throws for what is no alert.
export function readAlert(payload: string): Alert {
  const a = JSON.parse(payload) as Partial<Record<string, unknown>>;
  const time = parseTime(String(a["time"]));
  if (!severities.includes(a["severity"] as Severity) || time === undefined) throw new Error("not an alert");
  return {
    kind: typeof a["kind"] === "string" ? a["kind"] : "", severity: a["severity"] as Severity, warning: a["warning"] === true, priority: a["priority"] === true, title: typeof a["title"] === "string" ? a["title"] : "", keyId: a["key_id"] as string | undefined, keyName: a["key_name"] as string | undefined,
    incidentId: a["incident_id"] as number | undefined, rules: a["rules"] as string[] | undefined, evidence: (a["evidence"] ?? []) as Fact[], commands: (a["commands"] ?? []) as string[], time,
  };
}

// The name of a key, and empty for one that kman does not hold.
export const keyName = (tx: Tx, id: string): string => found(() => keyById(tx, id))?.name ?? "";

export const keyPage = (id: string) => `Dashboard: /ui/keys/${id} (GET /admin/v1/keys/${id})`;
