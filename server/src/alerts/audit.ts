import type { Severity } from "../store/alerts.ts";
import type { AuditEntry } from "../store/audit.ts";
import type { Tx } from "../store/tx.ts";
import { keyName, keyPage, type Alert } from "./alert.ts";

// How much each action of the audit log matters. An action that this kman does not know is low, which a channel does not
// take unless it is told to, so that a new one is a deliberate choice here.
const actions = new Map<string, [Severity, string]>([
  ["admin_token.create", ["high", "Admin token created"]],
  ["admin_token.rotate", ["high", "Admin token rotated"]],
  ["admin_token.revoke", ["high", "Admin token revoked"]],
  ["credential.compromise", ["high", "Credential replaced as compromised"]],
  ["credential.create", ["medium", "Credential added"]],
  ["credential.update", ["medium", "Credential changed"]],
  ["credential.delete", ["medium", "Credential removed"]],
  ["key.revoke", ["high", "Key revoked"]],
  ["key.disable", ["medium", "Key disabled"]],
  ["key.enable", ["medium", "Key enabled"]],
  ["key.rotate", ["medium", "Key rotated"]],
  ["key.create", ["low", "Key created"]],
  ["key.update", ["low", "Key changed"]],
  ["canary.create", ["low", "Canary made"]],
  ["canary.update", ["low", "Canary changed"]],
  ["canary.reset", ["medium", "Canary armed again"]],
  ["incident.acknowledge", ["low", "Incident acknowledged"]],
  ["incident.resolve", ["medium", "Incident resolved"]],
  ["incident.this_was_me", ["medium", "Incident resolved as this was me"]],
  ["incident.open", ["medium", "Incident opened"]],
  ["incident.escalate", ["medium", "Incident escalated"]],
  ["incident.expire", ["low", "Incident expired"]],
  ["known_source.create", ["medium", "Known source added"]],
  ["known_source.delete", ["low", "Known source removed"]],
  ["data.prune", ["medium", "Data pruned"]],
  ["backup.create", ["medium", "Backup taken"]],
  ["alert_channel.create", ["high", "Alert channel added"]],
  ["alert_channel.delete", ["high", "Alert channel removed"]],
  ["upstream.create", ["low", "Upstream added"]],
  ["upstream.update", ["low", "Upstream changed"]],
  ["upstream.sync", ["low", "Upstream synced"]],
  ["upstream.delete", ["low", "Upstream removed"]],
  ["settings.set", ["low", "Settings changed"]],
  ["price_override.set", ["low", "Price override set"]],
  ["price_override.delete", ["low", "Price override removed"]],
]);

// Where an operator looks at what the entry is about.
function pages({ targetKind, targetId: id, action }: AuditEntry): string[] {
  switch (targetKind) {
    case "key":
      return action === "key.disable" ? [keyPage(id), `Enable key: POST /admin/v1/keys/${id}/enable`] : [keyPage(id)];
    case "canary":
      return [`Dashboard: /ui/canaries (GET /admin/v1/canaries/${id})`];
    case "incident":
      return [`Dashboard: /ui/incidents/${id} (GET /admin/v1/incidents/${id})`];
    case "alert_channel":
      return [channelsPage];
    case "known_source":
      return ["Dashboard: /ui/known-sources (GET /admin/v1/known-sources)"];
    case "admin_token":
      return ["Dashboard: /ui/settings/tokens (GET /admin/v1/admin-tokens)"];
    default:
      return [];
  }
}

export const channelsPage = "Dashboard: /ui/alerts (GET /admin/v1/channels)";
export const auditPage = "Audit log: /ui/audit (GET /admin/v1/audit?limit=20)";

// Says who did what to which target, and never what the entry recorded of the change.
export function auditAlert(tx: Tx, entry: AuditEntry): Alert {
  const { action, actor, targetKind, targetId, clientIP } = entry;
  const [severity, title] = actions.get(action) ?? ["low", action];
  const ofKey = targetKind === "key" || targetKind === "canary";
  return {
    kind: "audit", severity, title, time: entry.ts, incidentId: entry.incidentId,
    ...(ofKey && { keyId: targetId, keyName: keyName(tx, targetId) }),
    evidence: [
      { label: "Actor", value: actor }, { label: "Action", value: action }, { label: "Target", value: `${targetKind} ${targetId}` },
      ...(clientIP === "" ? [] : [{ label: "From", value: clientIP }]),
      { label: "Audit entry", value: String(entry.id) },
    ],
    commands: [...pages(entry), auditPage],
  };
}
