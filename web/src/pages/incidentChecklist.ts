import type { components } from "../api/types.ts";
import { sanitizeUntrustedText, sentence } from "../components/overview/overviewLogic.ts";

type IncidentDetail = components["schemas"]["IncidentDetail"];
type IncidentDetection = components["schemas"]["IncidentDetection"];
type IncidentEvidence = components["schemas"]["IncidentEvidence"];
type AuditEntry = components["schemas"]["AuditEntry"];
type Key = components["schemas"]["Key"];
type Credential = components["schemas"]["Credential"];
type Channel = components["schemas"]["Channel"];
type KnownSourceCandidate = components["schemas"]["KnownSourceCandidate"];

export type ChecklistStepID =
  | "seen"
  | "was-this-you"
  | "contain"
  | "replace"
  | "leaked"
  | "planted"
  | "close";

export type ChecklistOffer =
  | "acknowledge"
  | "this-was-me"
  | "disable"
  | "enable"
  | "rotate"
  | "revoke"
  | "compromise"
  | "resolve";

export type ChecklistStepState = "done" | "current" | "ahead" | "passed" | "skipped";

export interface ChecklistStep {
  id: ChecklistStepID;
  title: string;
  state: ChecklistStepState;
  done: boolean;
  closed: boolean;
  why: string;
  summary: string;
  offers: ChecklistOffer[];
  by?: string;
  at?: string;
  until?: string;
}

export interface BuildChecklistInput {
  incident: IncidentDetail;
  key: Key;
  isCanary: boolean;
  credential: Credential | null;
  canaryPlanted?: string;
  canaryState?: string;
  now?: Date;
}

export interface IncidentSighting {
  rule: string;
  severity: string;
  evidence: IncidentEvidence;
  times: number;
  first: string;
  last: string;
}

const SEVERITY_RANK: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const ACTION_WORDS: Record<string, string> = {
  "incident.open": "Incident opened",
  "incident.escalate": "Incident escalated",
  "incident.acknowledge": "Acknowledged",
  "incident.resolve": "Resolved",
  "incident.this_was_me": "Resolved: it was you",
  "incident.expire": "Expired",
  "key.disable": "Disabled the key",
  "key.enable": "Enabled the key",
  "key.rotate": "Rotated the secret",
  "key.revoke": "Revoked the key",
  "credential.compromise": "Replaced the leaked credential",
  "known_source.create": "Added a known source",
};

export const STEP_TITLES: Record<ChecklistStepID, string> = {
  seen: "Seen it",
  "was-this-you": "Was this you?",
  contain: "Contain it",
  replace: "Replace the secret",
  leaked: "Did the real credential leak?",
  planted: "Find what else leaked",
  close: "Close it",
};

export const OFFER_LABELS: Record<ChecklistOffer, { label: string; danger?: boolean }> = {
  acknowledge: { label: "Acknowledge" },
  "this-was-me": { label: "Yes, this was me" },
  disable: { label: "Disable key", danger: true },
  enable: { label: "Enable key" },
  rotate: { label: "Rotate key" },
  revoke: { label: "Revoke key", danger: true },
  compromise: { label: "Replace leaked credential", danger: true },
  resolve: { label: "Resolve incident" },
};

export function actionLabel(action: string): string {
  return ACTION_WORDS[action] ?? action;
}

export function formatExactTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function latestAction(actions: AuditEntry[], ...names: string[]): AuditEntry | undefined {
  for (let i = actions.length - 1; i >= 0; i -= 1) {
    if (names.includes(actions[i]!.action)) {
      return actions[i];
    }
  }
  return undefined;
}

function oldSecretWorksUntil(actions: AuditEntry[], now: Date): string | undefined {
  const rotation = latestAction(actions, "key.rotate");
  if (!rotation || !rotation.after || typeof rotation.after !== "object") return undefined;
  const raw = (rotation.after as { previous_valid_until?: unknown }).previous_valid_until;
  if (typeof raw !== "string" || !raw) return undefined;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed <= now.getTime()) return undefined;
  return raw;
}

export function isOldSecretOnly(incident: IncidentDetail): boolean {
  return incident.rules.length === 1 && incident.rules[0] === "retired_secret";
}

function canaryAlertsSummary(canaryState: string | undefined): string {
  if (canaryState === "revoked") {
    return "The canary is revoked, so it alerts no more.";
  }
  return "Its further uses still alert, at most once every 10 minutes.";
}

function formatByWhom(lead: string, actor: string | undefined, tail: string, at: string | undefined): string {
  const who = actor ? sanitizeUntrustedText(actor) : "operator";
  const parts = [`${lead}${who}`];
  if (tail) parts.push(` ${tail}`);
  if (at) parts.push(`, ${formatExactTimestamp(at)}`);
  return `${parts.join("")}.`;
}

export function buildIncidentChecklist(input: BuildChecklistInput): ChecklistStep[] {
  const now = input.now ?? new Date();
  const { incident, key, isCanary, credential } = input;
  const resolved = incident.state === "resolved";
  const falsePositive = incident.resolution === "false_positive";
  const oldSecretOnly = isOldSecretOnly(incident);

  const seenStep = (): ChecklistStep => {
    if (incident.acknowledged_at) {
      return {
        id: "seen",
        title: STEP_TITLES.seen,
        state: "done",
        done: true,
        closed: false,
        why: "acknowledged",
        summary: formatByWhom(
          "Acknowledged by ",
          incident.acknowledged_by,
          "",
          incident.acknowledged_at,
        ),
        offers: [],
        by: incident.acknowledged_by,
        at: incident.acknowledged_at,
      };
    }
    if (resolved) {
      return {
        id: "seen",
        title: STEP_TITLES.seen,
        state: "skipped",
        done: false,
        closed: true,
        why: "resolved_unacknowledged",
        summary: "Resolved without being acknowledged.",
        offers: [],
      };
    }
    return {
      id: "seen",
      title: STEP_TITLES.seen,
      state: "ahead",
      done: false,
      closed: false,
      why: "open",
      summary: isCanary
        ? `Say you are on it. ${canaryAlertsSummary(input.canaryState)}`
        : "Say you are on it. Repeats stop alerting; a higher severity or a new rule still alerts.",
      offers: ["acknowledge"],
    };
  };

  const wasThisYouStep = (): ChecklistStep => {
    if (falsePositive) {
      return {
        id: "was-this-you",
        title: STEP_TITLES["was-this-you"],
        state: "done",
        done: true,
        closed: false,
        why: "false_positive",
        summary: formatByWhom(
          "Yes: resolved as a false positive by ",
          incident.resolved_by,
          "",
          incident.resolved_at,
        ),
        offers: [],
        by: incident.resolved_by,
        at: incident.resolved_at,
      };
    }
    if (incident.resolution === "confirmed") {
      return {
        id: "was-this-you",
        title: STEP_TITLES["was-this-you"],
        state: "done",
        done: true,
        closed: false,
        why: "confirmed",
        summary: "No: resolved as confirmed.",
        offers: [],
      };
    }
    if (resolved) {
      return {
        id: "was-this-you",
        title: STEP_TITLES["was-this-you"],
        state: "skipped",
        done: false,
        closed: true,
        why: "expired",
        summary: "The incident expired without an answer.",
        offers: [],
      };
    }
    if (oldSecretOnly) {
      return {
        id: "was-this-you",
        title: STEP_TITLES["was-this-you"],
        state: "ahead",
        done: false,
        closed: false,
        why: "old_secret",
        summary:
          "An app or machine of yours that still has the old secret? Give it the new one, and say so. If it is not yours, someone has a copy: find where they could have read it.",
        offers: ["this-was-me"],
      };
    }
    return {
      id: "was-this-you",
      title: STEP_TITLES["was-this-you"],
      state: "ahead",
      done: false,
      closed: false,
      why: "open",
      summary:
        "A new office, server, VPN, or program of yours? If so, say so. If not, contain the key.",
      offers: ["this-was-me"],
    };
  };

  const containStep = (): ChecklistStep => {
    const rotated = Boolean(latestAction(incident.actions, "key.rotate"));
    const graceUntil = oldSecretWorksUntil(incident.actions, now);
    if (key.status === "revoked") {
      return {
        id: "contain",
        title: STEP_TITLES.contain,
        state: "done",
        done: true,
        closed: false,
        why: "revoked",
        summary: "The key is revoked: kman refuses every request with it, for good.",
        offers: [],
      };
    }
    if (key.status === "disabled") {
      return {
        id: "contain",
        title: STEP_TITLES.contain,
        state: "done",
        done: true,
        closed: false,
        why: "disabled",
        summary: "The key is disabled: kman refuses every request with it.",
        offers: ["enable"],
      };
    }
    if (graceUntil) {
      return {
        id: "contain",
        title: STEP_TITLES.contain,
        state: "ahead",
        done: false,
        closed: false,
        why: "grace",
        until: graceUntil,
        summary: `The old secret still works until ${formatExactTimestamp(graceUntil)}, for whoever holds it. Disable the key to stop it now: that stops the new secret too, until you enable the key.`,
        offers: ["disable"],
      };
    }
    if (rotated) {
      return {
        id: "contain",
        title: STEP_TITLES.contain,
        state: "done",
        done: true,
        closed: false,
        why: "rotated",
        summary: "The old secret was replaced, and no longer works.",
        offers: [],
      };
    }
    if (falsePositive) {
      return {
        id: "contain",
        title: STEP_TITLES.contain,
        state: "skipped",
        done: false,
        closed: true,
        why: "false_positive",
        summary: "You said this was you, so there is nothing to do here.",
        offers: [],
      };
    }
    if (oldSecretOnly) {
      return {
        id: "contain",
        title: STEP_TITLES.contain,
        state: "skipped",
        done: false,
        closed: true,
        why: "old_secret",
        summary:
          "Nothing to stop: kman already refuses the old secret. Disable the key only if you think the secret your apps use now leaked too.",
        offers: ["disable"],
      };
    }
    if (resolved) {
      return {
        id: "contain",
        title: STEP_TITLES.contain,
        state: "ahead",
        done: false,
        closed: false,
        why: "resolved",
        summary:
          "The key can still be used. Disable it if it should not be: you can enable it again.",
        offers: ["disable"],
      };
    }
    return {
      id: "contain",
      title: STEP_TITLES.contain,
      state: "ahead",
      done: false,
      closed: false,
      why: "open",
      summary: "Stop the key now. You can enable it again, and the incident stays open.",
      offers: ["disable"],
    };
  };

  const replaceStep = (): ChecklistStep => {
    const revokedAction = latestAction(incident.actions, "key.revoke");
    if (revokedAction) {
      return {
        id: "replace",
        title: STEP_TITLES.replace,
        state: "done",
        done: true,
        closed: false,
        why: "revoked",
        summary: formatByWhom("Revoked by ", revokedAction.actor, "", revokedAction.time),
        offers: [],
        by: revokedAction.actor,
        at: revokedAction.time,
      };
    }
    if (key.status === "revoked") {
      return {
        id: "replace",
        title: STEP_TITLES.replace,
        state: "done",
        done: true,
        closed: false,
        why: "revoked",
        summary: "The key is revoked.",
        offers: [],
      };
    }
    const rotatedAction = latestAction(incident.actions, "key.rotate");
    if (rotatedAction) {
      return {
        id: "replace",
        title: STEP_TITLES.replace,
        state: "done",
        done: true,
        closed: false,
        why: "rotated",
        summary: formatByWhom("Rotated by ", rotatedAction.actor, "", rotatedAction.time),
        offers: [],
        by: rotatedAction.actor,
        at: rotatedAction.time,
      };
    }
    if (falsePositive) {
      return {
        id: "replace",
        title: STEP_TITLES.replace,
        state: "skipped",
        done: false,
        closed: true,
        why: "false_positive",
        summary: "You said this was you, so there is nothing to do here.",
        offers: [],
      };
    }
    if (oldSecretOnly) {
      return {
        id: "replace",
        title: STEP_TITLES.replace,
        state: "skipped",
        done: false,
        closed: true,
        why: "old_secret",
        summary:
          "It has been replaced. Rotating again would end the secret your apps use now: do it only if that one leaked too. Revoke to end the key.",
        offers: ["rotate", "revoke"],
      };
    }
    if (resolved) {
      return {
        id: "replace",
        title: STEP_TITLES.replace,
        state: "ahead",
        done: false,
        closed: false,
        why: "resolved",
        summary:
          "The key can still be used. Rotate it to give your app a new secret and keep the key and its history, or revoke it to end the key.",
        offers: ["rotate", "revoke"],
      };
    }
    return {
      id: "replace",
      title: STEP_TITLES.replace,
      state: "ahead",
      done: false,
      closed: false,
      why: "open",
      summary:
        "Rotate to give your app a new secret and keep the key and its history. Revoke to end the key. Either resolves the incident as confirmed.",
      offers: ["rotate", "revoke"],
    };
  };

  const leakedStep = (): ChecklistStep => {
    if (!credential) {
      return {
        id: "leaked",
        title: STEP_TITLES.leaked,
        state: "skipped",
        done: false,
        closed: true,
        why: "no_credential",
        summary: "The key's credential is no longer in kman.",
        offers: [],
      };
    }
    const compAction = latestAction(incident.actions, "credential.compromise");
    const rotatedAfterOpen =
      Boolean(credential.rotated_at) &&
      Date.parse(credential.rotated_at!) > Date.parse(incident.opened_at);
    if (compAction || rotatedAfterOpen) {
      const whenAt = credential.rotated_at ?? compAction?.time;
      return {
        id: "leaked",
        title: STEP_TITLES.leaked,
        state: "done",
        done: true,
        closed: false,
        why: "replaced",
        summary: `The credential ${sanitizeUntrustedText(credential.name)} was replaced${whenAt ? ` ${formatExactTimestamp(whenAt)}` : ""}.`,
        offers: [],
        at: whenAt,
      };
    }
    if (falsePositive) {
      return {
        id: "leaked",
        title: STEP_TITLES.leaked,
        state: "skipped",
        done: false,
        closed: true,
        why: "false_positive",
        summary: "You said this was you, so there is nothing to do here.",
        offers: [],
      };
    }
    return {
      id: "leaked",
      title: STEP_TITLES.leaked,
      state: "ahead",
      done: false,
      closed: false,
      why: "open",
      summary: `Only if someone could have read the upstream's own credential, not just this virtual key: from kman's host, from your upstream account, or from a log. If so, revoke ${sanitizeUntrustedText(credential.name)} at ${sanitizeUntrustedText(credential.upstream)}, create a new one there, and replace it here.`,
      offers: ["compromise"],
    };
  };

  const plantedStep = (): ChecklistStep => {
    const where = sanitizeUntrustedText(input.canaryPlanted || incident.planted || "where it was planted");
    return {
      id: "planted",
      title: STEP_TITLES.planted,
      state: resolved ? "done" : "ahead",
      done: resolved,
      closed: false,
      why: "open",
      summary: `Whoever used this canary read ${where}. Nothing legitimate uses a canary: check what else lived beside it, and rotate those secrets too.`,
      offers: [],
    };
  };

  const closeStep = (): ChecklistStep => {
    if (resolved) {
      const summary =
        incident.resolution === "expired"
          ? "Expired: nobody acknowledged it, and nothing fired for a week."
          : formatByWhom(
              "Resolved by ",
              incident.resolved_by,
              `as ${(incident.resolution ?? "confirmed").replace(/_/g, " ")}`,
              incident.resolved_at,
            );
      return {
        id: "close",
        title: STEP_TITLES.close,
        state: "done",
        done: true,
        closed: false,
        why: "resolved",
        summary,
        offers: [],
      };
    }
    return {
      id: "close",
      title: STEP_TITLES.close,
      state: "ahead",
      done: false,
      closed: false,
      why: "open",
      summary: "When you have answered it, say how it ended.",
      offers: ["resolve"],
    };
  };

  const steps: ChecklistStep[] = [seenStep()];
  if (isCanary) {
    steps.push(plantedStep());
  } else {
    steps.push(wasThisYouStep(), containStep(), replaceStep(), leakedStep());
  }
  steps.push(closeStep());

  let current = -1;
  if (!resolved) {
    let lastDone = -1;
    for (let i = 0; i < steps.length - 1; i += 1) {
      if (steps[i]!.done) {
        lastDone = i;
      }
    }
    for (let i = lastDone + 1; i < steps.length; i += 1) {
      if (!steps[i]!.done && !steps[i]!.closed) {
        current = i;
        break;
      }
    }
  } else if (!isCanary && !falsePositive) {
    const idx = steps.findIndex((s) => s.id === "leaked");
    if (idx >= 0 && !steps[idx]!.done && !steps[idx]!.closed) {
      current = idx;
    }
  }

  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i]!;
    if (s.done) {
      s.state = "done";
    } else if (i === current) {
      s.state = "current";
    } else if (resolved || s.closed) {
      s.state = "skipped";
    } else if (i < current) {
      s.state = "passed";
    } else {
      s.state = "ahead";
    }
  }

  return steps;
}

function asText(asn: number | undefined, org: string | undefined): string {
  if (!asn) return "";
  return `AS${asn}${org ? ` ${sanitizeUntrustedText(org)}` : ""}`.trim();
}

function evidenceKey(rule: string, ev: IncidentEvidence): string {
  return JSON.stringify([
    rule,
    ev.address ?? "",
    ev.usual ?? "",
    ev.network ?? "",
    Boolean(ev.address_withheld),
    ev.country ?? "",
    ev.asn ?? 0,
    ev.as_org ?? "",
    ev.client ?? "",
    ev.observed ?? "",
    ev.baseline ?? "",
    ev.detail ?? "",
  ]);
}

export function groupSightings(detections: IncidentDetection[]): IncidentSighting[] {
  const byKey = new Map<string, IncidentSighting>();
  const out: IncidentSighting[] = [];
  for (const d of detections) {
    const key = evidenceKey(d.rule, d.evidence);
    let existing = byKey.get(key);
    if (!existing) {
      existing = {
        rule: d.rule,
        severity: d.severity,
        evidence: d.evidence,
        times: 0,
        first: d.time,
        last: d.time,
      };
      byKey.set(key, existing);
      out.push(existing);
    }
    existing.times += 1;
    existing.last = d.time;
  }

  out.sort((a, b) => {
    const sevDiff = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
    if (sevDiff !== 0) return sevDiff;
    return Date.parse(a.first) - Date.parse(b.first);
  });

  return out;
}

export function buildSightingSentences(sighting: IncidentSighting): string[] {
  const e = sighting.evidence;
  const out: string[] = [];
  const was = (lead: string, what: string | undefined) => {
    if (!what) {
      out.push(`${lead}.`);
    } else {
      out.push(`${lead}: ${sanitizeUntrustedText(what)}.`);
    }
  };

  let location = true;
  switch (sighting.rule) {
    case "new_country":
      was("This key was used from a country it had never been used from", e.country);
      break;
    case "new_asn":
      was("This key was used from a network operator it had never been used from", asText(e.asn, e.as_org));
      break;
    case "new_network":
      if (!e.network && e.address_withheld) {
        out.push("This key was used from a network it had never been used from. The network is not shown.");
      } else {
        was("This key was used from a network it had never been used from", e.network);
      }
      break;
    case "new_client":
      was("This key was used by a program it had never been used by", e.client);
      break;
    case "canary":
      location = false;
      out.push("Someone used this canary. Nothing legitimate does.");
      break;
    case "retired_secret":
      location = false;
      was("Someone used an old secret of this key", e.observed);
      break;
    default:
      location = false;
      out.push(`The rule ${sanitizeUntrustedText(sighting.rule)} fired.`);
  }

  const fromParts: string[] = [];
  if (e.address) fromParts.push(sanitizeUntrustedText(e.address));
  if (e.country) fromParts.push(sanitizeUntrustedText(e.country));
  if (e.asn) fromParts.push(asText(e.asn, e.as_org));
  const programPrefix = fromParts.length > 0 ? "from a program" : "a program";
  if (e.client === "none") {
    fromParts.push(`${programPrefix} that did not name itself`);
  } else if (e.client) {
    fromParts.push(`${programPrefix} calling itself ${sanitizeUntrustedText(e.client)}`);
  }
  if (fromParts.length > 0) {
    out.push(`The request came from ${fromParts.join(", ")}.`);
  }

  if (sighting.rule === "canary") {
    out.push("kman refused it, as it refuses every use of a canary.");
  } else if (location && !e.detail) {
    out.push("kman forwarded it.");
  } else if (e.detail) {
    out.push(`${sentence(sanitizeUntrustedText(e.detail))}.`);
  }

  return out;
}

export function buildSightingRawRows(sighting: IncidentSighting): Array<[string, string]> {
  const e = sighting.evidence;
  const pairs: Array<[string, string | undefined]> = [
    ["Rule", sighting.rule],
    ["Observed", e.observed],
    ["Usual", e.baseline],
    ["Country", e.country],
    ["Network operator", asText(e.asn, e.as_org)],
    ["Client", e.client],
    ["Address", e.address],
    ["Network", e.network],
    ["Usual networks", e.usual],
    ["Detail", e.detail],
  ];
  return pairs
    .filter(([, value]) => Boolean(value))
    .map(([label, value]) => [label, sanitizeUntrustedText(value!)]);
}

export function whoHeardChannels(
  channels: Channel[],
  incidentSeverity: string,
  lastFiredAt: string,
): { heard: boolean; addedSince: boolean } {
  const incRank = SEVERITY_RANK[incidentSeverity] ?? 0;
  const lastFiredMs = Date.parse(lastFiredAt);
  let addedSince = false;

  for (const ch of channels) {
    const minRank = SEVERITY_RANK[ch.min_severity] ?? 0;
    if (incRank < minRank) continue;
    if (Date.parse(ch.created_at) > lastFiredMs) {
      addedSince = true;
    } else {
      return { heard: true, addedSince: false };
    }
  }
  return { heard: false, addedSince };
}

export function candidateDisplayLabel(c: KnownSourceCandidate): string {
  if (c.withheld) return "Network (withheld while client addresses are off)";
  switch (c.kind) {
    case "country":
      return `Country ${sanitizeUntrustedText(c.value ?? "")}`;
    case "asn":
      return `Network operator AS${sanitizeUntrustedText(c.value ?? "")}${c.label ? ` (${sanitizeUntrustedText(c.label)})` : ""}`;
    case "client":
      return `Program ${sanitizeUntrustedText(c.value ?? "")}`;
    case "cidr":
      return `Network ${sanitizeUntrustedText(c.value ?? "")}`;
    default:
      return `${sentence(c.kind)} ${sanitizeUntrustedText(c.value ?? "")}`;
  }
}

export function candidateRequestKind(kind: string): "country" | "asn" | "client" | "network" | null {
  if (kind === "cidr") return "network";
  if (kind === "country" || kind === "asn" || kind === "client" || kind === "network") {
    return kind;
  }
  return null;
}
