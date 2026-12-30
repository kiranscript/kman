// Exposure findings (#85): active non-canary keys that are open to every address, never expire, or have been unused for 30 days.
import { dayMs, firstUsageHour, hourMs, lastUsed } from "../store/events.ts";
import { listKeys, type VirtualKey } from "../store/keys.ts";
import { otherPlaces, placesOf } from "../store/places.ts";
import type { Tx } from "../store/tx.ts";
import { foldName, readJSON, writeJSON, type Value } from "../token/json.ts";
import { object, array, int, string, time, type Infer } from "./schema.ts";
import type { Admin, Caller } from "./service.ts";
import { loadSettings, type Settings } from "./settings.ts";

export const exposureOpenToEveryAddress = "open_to_every_address";
export const exposureNeverExpires = "never_expires";
export const exposureUnused = "unused";

const unusedAfterMs = 30 * dayMs;
const maxNamedNetworks = 16;

export const ExposureFinding = object("ExposureFinding", {
  key_id: string,
  name: string.omitempty,
  rule: string.doc("open_to_every_address, never_expires or unused."),
  message: string,
  last_used_at: time.optional.doc("For unused: the start of the last hour in which the key forwarded a request. Absent if it never has."),
  fix: string.doc("Recommended remediation in the dashboard or via the Admin API. An open key's names the networks the key was used from when expose_client_addresses is on, and otherwise uses a placeholder."),
});

export const Exposure = object("Exposure", {
  findings: array(ExposureFinding),
  keys_checked: int.doc("How many keys were looked at: the keys that work now. A disabled, revoked or expired key cannot be abused, and a canary is meant to be left alone."),
});

type Finding = Infer<typeof ExposureFinding>;

export function getExposure(admin: Admin, caller: Caller): Infer<typeof Exposure> {
  const now = admin.options.now();
  return admin.read(caller, (tx) => {
    const rows = listKeys(tx);
    const used = lastUsed(tx);
    const recordedSince = firstUsageHour(tx);
    const recordedWindow = recordedSince !== undefined && now - recordedSince >= unusedAfterMs;
    const settings = loadSettings(tx, admin.options.settingDefaults);
    const findings: Finding[] = [];
    let keys_checked = 0;

    for (const k of rows) {
      if (k.status !== "active" || k.kind === "canary" || (k.expiresAt !== 0 && now >= k.expiresAt)) continue;
      keys_checked++;
      const ref = k.name || k.id;
      const base = (rule: string, message: string, fix: string): Finding => ({ key_id: k.id, name: k.name, rule, message, fix });

      if (openToEveryAddress(k.policyJSON)) {
        const networks = settings.expose_client_addresses ? usedFrom(tx, k.id) : [];
        const advice =
          networks.length > 0
            ? "The fix locks it to the networks kman has forwarded its requests from: check that each is yours before you run it, since a thief's would be among them."
            : "Replace <network/bits> with the network it is used from.";
        const fix = lockFix(ref, k.policyJSON, networks);
        findings.push(
          base(
            exposureOpenToEveryAddress,
            `Its policy has no allowed_cidrs and no allowed_countries, so anyone who holds it can use it from anywhere. ${advice}`,
            fix,
          ),
        );
      }

      if (k.expiresAt === 0) {
        const { message, fix } = neverExpiresFix(ref, k, settings, now);
        findings.push(base(exposureNeverExpires, message, fix));
      }

      const last = used.get(k.id);
      const idleSince = last ?? k.createdAt;
      const idle = now - idleSince;
      if (idle >= unusedAfterMs && (last !== undefined || recordedWindow)) {
        const days = Math.floor(idle / dayMs);
        const prefix =
          last === undefined
            ? `It has never been used, and it was created ${days} days ago.`
            : `It was last used ${new Date(last).toISOString().slice(0, 10)}, ${days} days ago.`;
        findings.push({
          ...base(
            exposureUnused,
            `${prefix} Disable it, and enable it again if something needs it.`,
            `Disable key ${ref} in the dashboard or via POST /admin/v1/keys/${ref}/disable`,
          ),
          ...(last !== undefined && { last_used_at: last }),
        });
      }
    }
    return { findings, keys_checked };
  });
}

function openToEveryAddress(policyJSON: string): boolean {
  const { value } = readJSON(policyJSON);
  if (value.type !== "object") throw new Error("policy is not a JSON object");
  let hasCIDRs = false;
  let hasCountries = false;
  for (const [written, member] of value.members) {
    const key = foldName(written);
    if (key === "allowed_cidrs") hasCIDRs = member.type === "array" && member.items.length > 0;
    else if (key === "allowed_countries") hasCountries = member.type === "array" && member.items.length > 0;
  }
  return !hasCIDRs && !hasCountries;
}

function usedFrom(tx: Tx, keyId: string): string[] {
  const out = placesOf(tx, keyId, "network")
    .filter((p) => p.count > 0 && p.value !== otherPlaces)
    .map((p) => p.value);
  if (out.length > maxNamedNetworks) return [];
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// Reproduces Go's json.Encoder with SetEscapeHTML(false) over map[string]json.RawMessage: ASCII-sorted keys, unescaped
// <, > and &, and exact integer literals preserved via readJSON.
function lockFix(ref: string, policyJSON: string, networks: readonly string[]): string {
  const { value } = readJSON(policyJSON);
  if (value.type !== "object") throw new Error("policy is not a JSON object");
  const fields = new Map<string, string>();
  for (const [k, v] of value.members) fields.set(k, unescapedJSON(v));
  const cidrs = networks.length === 0 ? ["<network/bits>"] : networks;
  fields.set("allowed_cidrs", `[${cidrs.map(unescapedString).join(",")}]`);
  const sorted = [...fields.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const raw = `{${sorted.map(([k, v]) => `${unescapedString(k)}:${v}`).join(",")}}`;
  return `Update key ${ref} policy in the dashboard or via PATCH /admin/v1/keys/${ref} with policy ${raw}`;
}

function unescapedString(text: string): string {
  return writeJSON(text).replaceAll("\\u003c", "<").replaceAll("\\u003e", ">").replaceAll("\\u0026", "&");
}

function unescapedJSON(value: Value): string {
  switch (value.type) {
    case "object":
      return `{${value.members.map(([k, v]) => `${unescapedString(k)}:${unescapedJSON(v)}`).join(",")}}`;
    case "array":
      return `[${value.items.map(unescapedJSON).join(",")}]`;
    case "string":
      return unescapedString(value.text);
    case "number":
      return value.text;
    case "boolean":
      return String(value.value);
    case "null":
      return "null";
  }
}

function neverExpiresFix(ref: string, k: VirtualKey, settings: Settings, now: number): { message: string; fix: string } {
  const ttlMs = Math.min(settings.default_key_ttl_seconds * 1000, k.createdAt + settings.max_key_lifetime_seconds * 1000 - now);
  if (ttlMs < hourMs) {
    return {
      message: "It never expires, and it is older than the maximum key lifetime, so it cannot be given an expiry. Revoke it and create a replacement in the dashboard or via /admin/v1/keys.",
      fix: `Revoke key ${ref} in the dashboard or via POST /admin/v1/keys/${ref}/revoke and create a replacement`,
    };
  }
  const hours = Math.floor(ttlMs / hourMs);
  const text = hours % 24 === 0 ? `${hours / 24}d` : `${hours}h`;
  return {
    message: "It never expires. Give it an expiry.",
    fix: `Set an expiry (${text}) for key ${ref} in the dashboard or via PATCH /admin/v1/keys/${ref}`,
  };
}
