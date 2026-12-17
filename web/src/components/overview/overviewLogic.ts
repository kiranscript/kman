import type { components } from "../../api/types.ts";

type Incident = components["schemas"]["Incident"];
type Key = components["schemas"]["Key"];
type Upstream = components["schemas"]["Upstream"];
type Canary = components["schemas"]["Canary"];
type Channel = components["schemas"]["Channel"];
type EventItem = components["schemas"]["Event"];
type PriceList = components["schemas"]["PriceList"];
type PriceDataStatus = components["schemas"]["PriceDataStatus"];
type Exposure = components["schemas"]["Exposure"];
type ExposureFinding = components["schemas"]["ExposureFinding"];

const RECENTLY_RESOLVED_LIMIT = 5;
const MAX_LABEL_PLANTED_RUNES = 60;
const NEAR_SPEND_CAP = 0.8;
const EXPIRING_SOON_MS = 7 * 24 * 60 * 60 * 1000;

const SEVERITY_RANK: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

const RULE_WORDS: Record<string, string> = {
  new_country: "new country",
  new_asn: "new network operator",
  new_network: "new network",
  new_client: "new client",
  canary: "canary used",
  retired_secret: "retired secret used",
};

export interface KeyAtRiskSummary {
  key: Key;
  label: string;
  reasons: string[];
  openToAnyAddress: boolean;
}

export interface UnpricedModelSummary {
  model: string;
  upstreamName: string;
  refusedCount: number;
  keys: Array<{ id: string; label: string }>;
  lastAt: string;
}

export interface OverviewSummary {
  openIncidents: Incident[];
  recentlyResolved: Incident[];
  alertsOff: boolean;
  atRiskKeys: KeyAtRiskSummary[];
  /** Every risky key, including those that already have an open incident. */
  allRiskyKeys: Array<KeyAtRiskSummary & { openIncident: boolean }>;
  totalRiskyKeysCount: number;
  exposureFindings: ExposureFinding[];
  unpricedModels: UnpricedModelSummary[];
  priceStatus?: PriceDataStatus;
  activeKeysCount: number;
  activeCanariesCount: number;
  firedCanariesCount: number;
  upstreamsCount: number;
  spentTodayMicro: number;
  meteredAny: boolean;
  calm: boolean;
  firstRun: boolean;
}

export interface OverviewInputs {
  openIncidents: Incident[];
  recentIncidents: Incident[];
  keys: Key[];
  upstreams: Upstream[];
  canaries: Canary[];
  channels: Channel[];
  exposure?: Exposure;
  unpricedEvents?: EventItem[];
  prices?: PriceList;
  now?: Date;
}

export function isZeroTime(ts: string | undefined | null): boolean {
  if (!ts) return true;
  if (ts.startsWith("0001-01-01")) return true;
  const parsed = Date.parse(ts);
  return !Number.isFinite(parsed) || parsed <= -62135596800000;
}

/**
 * Replaces invisible/control/bidi formatting characters with explicit codepoint
 * markers so untrusted operator/client strings cannot spoof surrounding UI text.
 */
export function sanitizeUntrustedText(input: string): string {
  if (!input) return "";
  let out = "";
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    const isBidiOrFiller =
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x115f ||
      code === 0x1160 ||
      code === 0x3164 ||
      code === 0xffa0 ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff;
    if (isControl || isBidiOrFiller) {
      out += `⟨U+${code.toString(16).toUpperCase().padStart(4, "0")}⟩`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function keyLabel(name: string | undefined, planted: string | undefined, id: string): string {
  if (name) return sanitizeUntrustedText(name);
  if (!planted) return id;
  const runes = [...planted];
  if (runes.length > MAX_LABEL_PLANTED_RUNES) {
    return sanitizeUntrustedText(`${runes.slice(0, MAX_LABEL_PLANTED_RUNES).join("")}…`);
  }
  return sanitizeUntrustedText(planted);
}

export function sentence(s: string): string {
  if (!s) return s;
  return s.slice(0, 1).toUpperCase() + s.slice(1);
}

export function ruleText(rule: string): string {
  return RULE_WORDS[rule] ?? rule.replace(/_/g, " ");
}

export function rulesText(rules: string[]): string {
  return sentence(rules.map(ruleText).join(", "));
}

export function formatMoneyMicro(micro: number): string {
  if (micro > 0 && micro < 10_000) {
    return "under $0.01";
  }
  const cents = Math.round(micro / 10_000);
  const absCents = Math.abs(cents);
  const wholeDollars = Math.floor(absCents / 100);
  const remCents = String(absCents % 100).padStart(2, "0");
  const formattedDollars = wholeDollars.toLocaleString("en-US");
  return `${cents < 0 ? "-" : ""}$${formattedDollars}.${remCents}`;
}

export function formatRelativeTime(isoOrDate: string | Date, now: Date = new Date()): string {
  const target = typeof isoOrDate === "string" ? new Date(isoOrDate) : isoOrDate;
  const diffMs = target.getTime() - now.getTime();
  if (!Number.isFinite(diffMs)) return "";

  const absSec = Math.round(Math.abs(diffMs) / 1000);
  const past = diffMs <= 0;

  let phrase: string;
  if (absSec < 45) {
    return past ? "just now" : "in moments";
  } else if (absSec < 3600) {
    const mins = Math.max(1, Math.round(absSec / 60));
    phrase = `${mins} min`;
  } else if (absSec < 86_400) {
    const hrs = Math.max(1, Math.round(absSec / 3600));
    phrase = `${hrs} hr`;
  } else {
    const days = Math.max(1, Math.round(absSec / 86_400));
    phrase = `${days} ${days === 1 ? "day" : "days"}`;
  }
  return past ? `${phrase} ago` : `in ${phrase}`;
}

export function sortIncidentsByUrgency(incidents: Incident[]): Incident[] {
  return [...incidents].sort((a, b) => {
    const rankDiff = (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0);
    if (rankDiff !== 0) return rankDiff;
    const firedDiff = Date.parse(b.last_fired_at) - Date.parse(a.last_fired_at);
    if (Number.isFinite(firedDiff) && firedDiff !== 0) return firedDiff;
    return b.id - a.id;
  });
}

export function selectRecentlyResolved(incidents: Incident[], limit = RECENTLY_RESOLVED_LIMIT): Incident[] {
  return incidents
    .filter((i) => i.state === "resolved" && Boolean(i.resolved_at))
    .sort((a, b) => Date.parse(b.resolved_at!) - Date.parse(a.resolved_at!))
    .slice(0, limit);
}

function isKeyWorkable(key: Key, now: Date): boolean {
  if (key.status !== "active" || key.kind === "canary" || key.expired) return false;
  if (!isZeroTime(key.expires_at) && Date.parse(key.expires_at) <= now.getTime()) return false;
  return true;
}

function isOpenToEveryAddress(policyRaw: unknown): boolean {
  if (!policyRaw || typeof policyRaw !== "object") return true;
  const p = policyRaw as { allowed_cidrs?: unknown; allowed_countries?: unknown };
  const cidrs = Array.isArray(p.allowed_cidrs) ? p.allowed_cidrs : [];
  const countries = Array.isArray(p.allowed_countries) ? p.allowed_countries : [];
  return cidrs.length === 0 && countries.length === 0;
}

export function computeKeysAtRisk(
  keys: Key[],
  upstreams: Upstream[],
  now: Date = new Date(),
): KeyAtRiskSummary[] {
  const meteredByUpstream = new Map<string, boolean>();
  for (const u of upstreams) {
    meteredByUpstream.set(u.id, u.profile !== "generic");
  }

  const results: KeyAtRiskSummary[] = [];
  for (const key of keys) {
    if (!isKeyWorkable(key, now)) continue;
    const reasons: string[] = [];
    const openToAny = isOpenToEveryAddress(key.policy);
    if (openToAny) {
      reasons.push("Open to any address");
    }
    const metered = key.upstream_id ? Boolean(meteredByUpstream.get(key.upstream_id)) : false;
    if (metered && key.spend) {
      const todayCap = key.spend.today.cap_micro ?? 0;
      const monthCap = key.spend.month.cap_micro ?? 0;
      if (todayCap === 0 && monthCap === 0) {
        reasons.push("No spend cap");
      } else {
        let tighterPeriod = "";
        let tighterUsed = 0;
        for (const [period, sp] of [
          ["daily", key.spend.today],
          ["monthly", key.spend.month],
        ] as const) {
          const cap = sp.cap_micro ?? 0;
          if (cap <= 0) continue;
          const used = (sp.cost_micro + sp.reserved_micro) / cap;
          if (!tighterPeriod || used > tighterUsed) {
            tighterPeriod = period;
            tighterUsed = used;
          }
        }
        if (tighterPeriod && tighterUsed >= NEAR_SPEND_CAP) {
          if (tighterUsed >= 1) {
            reasons.push(`At its ${tighterPeriod} cap`);
          } else {
            reasons.push(`${Math.floor(tighterUsed * 100)}% of its ${tighterPeriod} cap`);
          }
        }
      }
    }
    if (!isZeroTime(key.expires_at)) {
      const remaining = Date.parse(key.expires_at) - now.getTime();
      if (remaining < EXPIRING_SOON_MS) {
        reasons.push(`Expires ${formatRelativeTime(key.expires_at, now)}`);
      }
    }
    if (reasons.length > 0) {
      results.push({
        key,
        label: keyLabel(key.name, "", key.id),
        reasons,
        openToAnyAddress: openToAny,
      });
    }
  }

  results.sort((a, b) => {
    const openDiff = (a.openToAnyAddress ? 0 : 1) - (b.openToAnyAddress ? 0 : 1);
    if (openDiff !== 0) return openDiff;
    const countDiff = b.reasons.length - a.reasons.length;
    if (countDiff !== 0) return countDiff;
    return a.label.localeCompare(b.label);
  });

  return results;
}

function isModelPriced(model: string, upstream: Upstream, prices: PriceList | undefined): boolean {
  if (!model || !prices) return false;
  const hasOverride = prices.overrides.some(
    (o) => o.model === model && (!o.upstream || o.upstream === upstream.name),
  );
  if (hasOverride) return true;
  return prices.models.some(
    (m) => m.model === model && (!m.preset || m.preset === upstream.preset),
  );
}

export function computeUnpricedModels(
  events: EventItem[],
  keys: Key[],
  upstreams: Upstream[],
  prices: PriceList | undefined,
): UnpricedModelSummary[] {
  if (events.length === 0) return [];
  const upstreamByID = new Map(upstreams.map((u) => [u.id, u]));
  const keyInfo = new Map<string, { upstream: Upstream; label: string }>();
  for (const k of keys) {
    if (!k.upstream_id) continue;
    const u = upstreamByID.get(k.upstream_id);
    if (u) {
      keyInfo.set(k.id, { upstream: u, label: keyLabel(k.name, "", k.id) });
    }
  }

  const grouped = new Map<string, UnpricedModelSummary>();
  const pricedCache = new Map<string, boolean>();

  for (const ev of events) {
    if (ev.refusal_code !== "unknown_model_price" || !ev.key_id) continue;
    const info = keyInfo.get(ev.key_id);
    if (!info) continue;
    const model = ev.model ?? "";
    const cacheKey = `${info.upstream.id}::${model}`;
    let priced = pricedCache.get(cacheKey);
    if (priced === undefined) {
      priced = isModelPriced(model, info.upstream, prices);
      pricedCache.set(cacheKey, priced);
    }
    if (priced) continue;

    let entry = grouped.get(cacheKey);
    if (!entry) {
      entry = {
        model,
        upstreamName: info.upstream.name,
        refusedCount: 0,
        keys: [],
        lastAt: ev.time,
      };
      grouped.set(cacheKey, entry);
    }
    entry.refusedCount += 1;
    if (Date.parse(ev.time) > Date.parse(entry.lastAt)) {
      entry.lastAt = ev.time;
    }
    if (!entry.keys.some((k) => k.id === ev.key_id)) {
      entry.keys.push({ id: ev.key_id, label: info.label });
    }
  }

  return [...grouped.values()].sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt));
}

export function buildOverviewSummary(inputs: OverviewInputs): OverviewSummary {
  const now = inputs.now ?? new Date();
  const openIncidents = sortIncidentsByUrgency(inputs.openIncidents);
  const recentlyResolved = selectRecentlyResolved(inputs.recentIncidents);
  const openKeyIDs = new Set(openIncidents.map((i) => i.key_id));

  const allRisky = computeKeysAtRisk(inputs.keys, inputs.upstreams, now);
  const atRiskKeys = allRisky.filter((r) => !openKeyIDs.has(r.key.id));

  let activeKeysCount = 0;
  let spentTodayMicro = 0;
  let meteredAny = false;
  for (const k of inputs.keys) {
    if (k.status === "active" && !k.expired && (isZeroTime(k.expires_at) || Date.parse(k.expires_at) > now.getTime())) {
      activeKeysCount += 1;
    }
    if (k.spend) {
      spentTodayMicro += k.spend.today.cost_micro;
      meteredAny = true;
    }
  }

  let activeCanariesCount = 0;
  let firedCanariesCount = 0;
  for (const c of inputs.canaries) {
    if (c.state !== "revoked") {
      activeCanariesCount += 1;
      if (c.state === "fired") firedCanariesCount += 1;
    }
  }

  const alertsOff = inputs.channels.length === 0;
  const unpricedModels = computeUnpricedModels(
    inputs.unpricedEvents ?? [],
    inputs.keys,
    inputs.upstreams,
    inputs.prices,
  );
  const exposureFindings = inputs.exposure?.findings ?? [];

  return {
    openIncidents,
    recentlyResolved,
    alertsOff,
    atRiskKeys,
    allRiskyKeys: allRisky.map((r) => ({ ...r, openIncident: openKeyIDs.has(r.key.id) })),
    totalRiskyKeysCount: allRisky.length,
    exposureFindings,
    unpricedModels,
    priceStatus: inputs.prices?.status,
    activeKeysCount,
    activeCanariesCount,
    firedCanariesCount,
    upstreamsCount: inputs.upstreams.length,
    spentTodayMicro,
    meteredAny,
    calm: atRiskKeys.length === 0 && unpricedModels.length === 0 && !alertsOff,
    firstRun: inputs.upstreams.length === 0 && openIncidents.length === 0,
  };
}
