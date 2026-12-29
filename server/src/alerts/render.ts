// An alert as each kind of channel is sent it.
import { createHmac } from "node:crypto";
import type { ChannelConfig } from "../store/alerts.ts";
import { writeJSON } from "../token/json.ts";
import { timeText } from "../token/time.ts";
import type { Alert } from "./alert.ts";

export type Message = { body: string; headers: Record<string, string> };

// deliveryId tells a receiver that a second request is the same alert again. link is the page of the alert's incident, or
// empty. Returns undefined for a kind that this kman does not know.
export function render(kind: string, alert: Alert, { signing_secret: secret = "" }: ChannelConfig, deliveryId: string, link: string, now: number): Message | undefined {
  const headers = { "Content-Type": "application/json", "User-Agent": "kman" };
  if (kind === "slack") return { body: slackBody(alert, link), headers };
  if (kind !== "webhook") return undefined;
  const body = webhookBody(alert, deliveryId, link);
  const timestamp = String(Math.floor(now / 1000));
  return { body, headers: { ...headers, "X-Kman-Timestamp": timestamp, "X-Kman-Signature": sign(secret, timestamp, body), "X-Kman-Delivery": deliveryId } };
}

// What a receiver computes again. The time is signed too, so that it can refuse a request that someone sends again later.
const sign = (secret: string, timestamp: string, body: string) => `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" }; // of what Slack reads as markup

function slackBody({ severity, title, keyId, keyName, rules = [], evidence, commands }: Alert, link: string): string {
  const lines = [`*[${severity.toUpperCase()}] ${title}*`];
  if (keyId) lines.push(`Key: ${keyName ? `${keyName} (${keyId})` : keyId}`);
  if (rules.length > 0) lines.push(`Rules: ${rules.join(", ")}`);
  for (const { label, value } of evidence) lines.push(`${label}: ${value}`);
  if (link !== "") lines.push(`Incident: ${link}`);
  if (commands.length > 0) lines.push("```", ...commands, "```");
  return writeJSON({ text: lines.join("\n").replace(/[&<>]/g, (c) => escapes[c]).replace(/\n+$/, "") });
}

// Version 1 of the document that docs/operator-guide/alerts.md describes.
const webhookBody = (a: Alert, id: string, link: string): string =>
  writeJSON({
    version: 1, id, kind: a.kind, severity: a.severity, time: timeText(a.time), title: a.title, key: a.keyId ? { id: a.keyId, name: a.keyName || undefined } : undefined,
    incident_id: a.incidentId || undefined, rules: a.rules?.length ? a.rules : undefined, evidence: a.evidence, commands: a.commands, dashboard_url: link || undefined,
  });
