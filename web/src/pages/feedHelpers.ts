import type { components } from "../api/types.ts";

export type ApiEvent = components["schemas"]["Event"];
export type Incident = components["schemas"]["Incident"];
export type IncidentDetail = components["schemas"]["IncidentDetail"];
export type IncidentDetection = components["schemas"]["IncidentDetection"];

export const DEFAULT_MAX_FEED_ROWS = 500;

export const REFUSAL_DESCRIPTIONS: Record<string, string> = {
  invalid_key: "Not a valid kman key",
  key_expired: "The key has expired",
  key_revoked: "The key is revoked",
  key_disabled: "The key is disabled",
  path_not_allowed: "The key may not use this method and path",
  model_not_allowed: "The key may not use this model",
  address_not_allowed: "The key may not be used from this address",
  unmetered_request: "kman cannot meter this request, and the key allows no other kind",
  unknown_model_price: "kman has no price for this model",
  spend_cap_reached: "The request would take the key over its spend cap",
  request_too_large: "The request is over the size limit",
  rate_limited: "The key is over its rate limit",
  upstream_unavailable: "The upstream did not answer",
  store_unavailable: "kman could not record the spend",
};

export const REFUSAL_CODES = Object.keys(REFUSAL_DESCRIPTIONS);

export const RULE_LABELS: Record<string, string> = {
  new_country: "new country",
  new_asn: "new network operator",
  new_network: "new network",
  new_client: "new client",
  canary: "canary key",
  retired_secret: "retired secret",
};

export function refusalDescription(code?: string): string {
  if (!code) return "";
  return REFUSAL_DESCRIPTIONS[code] ?? code;
}

export interface FeedStreamFilter {
  keyId?: string;
  kind?: string;
  code?: string;
}

export function buildFeedStreamURL(filter: FeedStreamFilter): string {
  const sp = new URLSearchParams({ feed: "1" });
  if (filter.keyId) sp.set("key_id", filter.keyId);
  if (filter.kind) sp.set("kind", filter.kind);
  if (filter.code) sp.set("code", filter.code);
  return `/ui/api/stream?${sp.toString()}`;
}

export interface FeedRow {
  rowKey: string;
  event: ApiEvent;
  isNew?: boolean;
}

export interface FeedBufferState {
  maxRows: number;
  rows: FeedRow[];
  buffered: FeedRow[];
  manualPaused: boolean;
  hovered: boolean;
  focusedWithin: boolean;
  scrolledDown: boolean;
  selectedRowKey: string | null;
  droppedCount: number;
  more: boolean;
  nextBefore?: number;
  trimmed: boolean;
  nextSeq: number;
  catchupCounts: Record<string, number> | null;
}

export type FeedAction =
  | {
      type: "seed_stored";
      events: ApiEvent[];
      more: boolean;
      nextBefore?: number;
    }
  | {
      type: "append_older";
      events: ApiEvent[];
      more: boolean;
      nextBefore?: number;
    }
  | { type: "receive_live"; event: ApiEvent }
  | { type: "set_manual_paused"; paused: boolean }
  | { type: "set_hovered"; hovered: boolean }
  | { type: "set_focused_within"; focused: boolean }
  | { type: "set_scrolled_down"; scrolledDown: boolean }
  | { type: "select_row"; rowKey: string | null }
  | { type: "flush_buffered" }
  | { type: "set_dropped"; missed: number }
  | { type: "hide_client_addresses" }
  | { type: "end_catchup" }
  | { type: "reset" };

export function createInitialFeedState(opts?: { maxRows?: number }): FeedBufferState {
  return {
    maxRows: opts?.maxRows ?? DEFAULT_MAX_FEED_ROWS,
    rows: [],
    buffered: [],
    manualPaused: false,
    hovered: false,
    focusedWithin: false,
    scrolledDown: false,
    selectedRowKey: null,
    droppedCount: 0,
    more: false,
    nextBefore: undefined,
    trimmed: false,
    nextSeq: 1,
    catchupCounts: null,
  };
}

export function isFeedEngaged(state: FeedBufferState): boolean {
  return (
    state.hovered ||
    state.focusedWithin ||
    state.scrolledDown ||
    state.selectedRowKey !== null
  );
}

export function eventFingerprint(ev: ApiEvent): string {
  const ts = Number.isFinite(Date.parse(ev.time)) ? Date.parse(ev.time) : ev.time;
  return [
    String(ts),
    ev.kind,
    ev.key_id ?? "",
    ev.operation ?? "",
    ev.model ?? "",
    String(ev.status ?? 0),
    ev.refusal_code ?? "",
    ev.client ?? "",
  ].join("|");
}

function stripAddressFromRow(row: FeedRow): FeedRow {
  if (!row.event.client_address && row.event.client_address_withheld) {
    return row;
  }
  const { client_address: _removed, ...rest } = row.event;
  return {
    ...row,
    event: {
      ...rest,
      client_address_withheld: row.event.client_address
        ? true
        : row.event.client_address_withheld,
    },
  };
}

function mergeBufferedIntoRows(state: FeedBufferState): FeedBufferState {
  if (state.buffered.length === 0) {
    return state;
  }
  const combined = [...state.buffered, ...state.rows];
  const trimmed = state.trimmed || combined.length > state.maxRows;
  const rows = combined.slice(0, state.maxRows);
  const selectedStillPresent =
    state.selectedRowKey !== null && rows.some((r) => r.rowKey === state.selectedRowKey);
  return {
    ...state,
    rows,
    buffered: [],
    trimmed,
    selectedRowKey: selectedStillPresent ? state.selectedRowKey : null,
  };
}

function maybeFlush(state: FeedBufferState): FeedBufferState {
  if (state.manualPaused || isFeedEngaged(state)) {
    return state;
  }
  return mergeBufferedIntoRows(state);
}

export function feedReducer(state: FeedBufferState, action: FeedAction): FeedBufferState {
  switch (action.type) {
    case "reset":
      return createInitialFeedState({ maxRows: state.maxRows });

    case "seed_stored": {
      let seq = state.nextSeq;
      const counts: Record<string, number> = {};
      const rows: FeedRow[] = action.events.slice(0, state.maxRows).map((event) => {
        const fp = eventFingerprint(event);
        counts[fp] = (counts[fp] ?? 0) + 1;
        const rowKey = event.id ? `stored-${event.id}` : `stored-seq-${seq++}`;
        return { rowKey, event };
      });
      return {
        ...state,
        rows,
        buffered: [],
        droppedCount: 0,
        more: action.more,
        nextBefore: action.nextBefore,
        trimmed: action.events.length > state.maxRows,
        selectedRowKey: null,
        nextSeq: seq,
        catchupCounts: counts,
      };
    }

    case "append_older": {
      const existingIds = new Set(
        state.rows.map((r) => r.event.id).filter((id): id is number => id !== undefined),
      );
      let seq = state.nextSeq;
      const appended: FeedRow[] = [];
      for (const event of action.events) {
        if (event.id !== undefined && existingIds.has(event.id)) {
          continue;
        }
        const rowKey = event.id ? `stored-${event.id}` : `stored-seq-${seq++}`;
        appended.push({ rowKey, event });
      }
      return {
        ...state,
        rows: [...state.rows, ...appended],
        more: action.more,
        nextBefore: action.nextBefore,
        nextSeq: seq,
      };
    }

    case "receive_live": {
      let nextState = state;
      if (action.event.client_address_withheld) {
        nextState = {
          ...nextState,
          rows: nextState.rows.map(stripAddressFromRow),
          buffered: nextState.buffered.map(stripAddressFromRow),
        };
      }
      if (nextState.catchupCounts) {
        const fp = eventFingerprint(action.event);
        const remaining = nextState.catchupCounts[fp] ?? 0;
        if (remaining > 0) {
          const updatedCounts = { ...nextState.catchupCounts, [fp]: remaining - 1 };
          return { ...nextState, catchupCounts: updatedCounts };
        }
      }

      const row: FeedRow = {
        rowKey: `live-${nextState.nextSeq}`,
        event: action.event,
        isNew: true,
      };

      if (nextState.manualPaused || isFeedEngaged(nextState)) {
        const buffered = [row, ...nextState.buffered].slice(0, nextState.maxRows);
        return {
          ...nextState,
          buffered,
          nextSeq: nextState.nextSeq + 1,
        };
      }

      const combined = [row, ...nextState.rows];
      const trimmed = nextState.trimmed || combined.length > nextState.maxRows;
      return {
        ...nextState,
        rows: combined.slice(0, nextState.maxRows),
        trimmed,
        nextSeq: nextState.nextSeq + 1,
      };
    }

    case "set_manual_paused": {
      const next = { ...state, manualPaused: action.paused };
      return action.paused ? next : maybeFlush(next);
    }

    case "set_hovered":
      return maybeFlush({ ...state, hovered: action.hovered });

    case "set_focused_within":
      return maybeFlush({ ...state, focusedWithin: action.focused });

    case "set_scrolled_down":
      return maybeFlush({ ...state, scrolledDown: action.scrolledDown });

    case "select_row": {
      const next = { ...state, selectedRowKey: action.rowKey };
      return action.rowKey === null ? maybeFlush(next) : next;
    }

    case "flush_buffered":
      return mergeBufferedIntoRows({
        ...state,
        manualPaused: false,
        selectedRowKey: null,
        focusedWithin: false,
        scrolledDown: false,
      });

    case "set_dropped":
      return { ...state, droppedCount: Math.max(state.droppedCount, action.missed) };

    case "hide_client_addresses":
      return {
        ...state,
        rows: state.rows.map(stripAddressFromRow),
        buffered: state.buffered.map(stripAddressFromRow),
      };

    case "end_catchup":
      return { ...state, catchupCounts: null };

    default:
      return state;
  }
}

// --- IPv4 / IPv6 CIDR matching (mirrors netip.Prefix.Contains + Unmap) -------

function parseIPv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let val = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    val = (val << 8n) | BigInt(n);
  }
  return val;
}

interface ParsedAddr {
  family: 4 | 6;
  bits: bigint;
}

function parseIPv6ToBigInt(raw: string): bigint | null {
  const zoneIdx = raw.indexOf("%");
  const addr = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw;
  const halves = addr.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIPv4ToBigInt(tok);
        if (v4 === null) return null;
        groups.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0]!);
  if (left === null) return null;

  let fullGroups: number[];
  if (halves.length === 2) {
    const right = parseSide(halves[1]!);
    if (right === null) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    fullGroups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    fullGroups = left;
  }

  let val = 0n;
  for (const g of fullGroups) {
    val = (val << 16n) | BigInt(g);
  }
  return val;
}

function parseIPAddress(raw: string): ParsedAddr | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const zoneIdx = trimmed.indexOf("%");
  const addrOnly = zoneIdx >= 0 ? trimmed.slice(0, zoneIdx) : trimmed;

  const v4 = parseIPv4ToBigInt(addrOnly);
  if (v4 !== null) {
    return { family: 4, bits: v4 };
  }
  const v6 = parseIPv6ToBigInt(addrOnly);
  if (v6 === null) return null;

  // Unmap IPv4-mapped IPv6 (::ffff:0:0/96) just like Go netip.Addr.Unmap().
  const v4MappedPrefix = 0xffffn << 32n;
  if (v6 >> 32n === 0xffffn) {
    return { family: 4, bits: v6 - v4MappedPrefix };
  }
  return { family: 6, bits: v6 };
}

export function inNetwork(address?: string, network?: string): boolean {
  if (!address || !network) return false;
  const slash = network.indexOf("/");
  if (slash <= 0) return false;
  const netStr = network.slice(0, slash);
  const prefixStr = network.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixStr)) return false;

  const addr = parseIPAddress(address);
  const net = parseIPAddress(netStr);
  if (!addr || !net || addr.family !== net.family) return false;

  const width = addr.family === 4 ? 32 : 128;
  const prefixLen = Number(prefixStr);
  if (prefixLen < 0 || prefixLen > width) return false;

  if (prefixLen === 0) return true;
  const shift = BigInt(width - prefixLen);
  return addr.bits >> shift === net.bits >> shift;
}

// --- Canary, open-incident & refusal badge evaluation ----------------------

export interface EventMark {
  kind: "canary" | "incident" | "unidentified" | "refused";
  tone: "danger" | "warn";
  label: string;
  detail?: string;
  code?: string;
  incidentId?: number;
  to?: string;
}

export interface EventMarkContext {
  canaryIds: ReadonlySet<string>;
  openIncidentsByKey: ReadonlyMap<string, Incident>;
  incidentDetailsById: ReadonlyMap<number, IncidentDetail>;
}

function looksLikeDetection(ev: ApiEvent, det: IncidentDetection): boolean {
  const seen = det.evidence;
  if (seen.country && seen.country !== (ev.country ?? "")) return false;
  if (seen.asn && seen.asn !== (ev.asn ?? 0)) return false;
  if (seen.client && seen.client !== (ev.client ?? "")) return false;
  if (det.rule === "new_country" && !seen.country) return false;
  if (det.rule === "new_asn" && !seen.asn) return false;
  if (det.rule === "new_client" && !seen.client) return false;
  if (det.rule === "retired_secret") {
    return ev.kind === "refused" && ev.refusal_code === "invalid_key";
  }
  if (det.rule === "new_network") {
    return inNetwork(ev.client_address, seen.network);
  }
  if (!seen.country && !seen.asn) {
    return det.rule === "new_client";
  }
  return true;
}

export function evaluateEventMark(
  ev: ApiEvent,
  ctx: EventMarkContext,
): EventMark | null {
  const keyId = ev.key_id ?? "";
  const incident = keyId ? ctx.openIncidentsByKey.get(keyId) : undefined;
  const isCanary =
    Boolean(ev.planted) ||
    (keyId !== "" && ctx.canaryIds.has(keyId)) ||
    Boolean(incident && incident.rules.includes("canary"));

  if (isCanary) {
    if (incident) {
      return {
        kind: "canary",
        tone: "danger",
        label: "Canary hit",
        detail: ev.planted ? `Planted: ${ev.planted}` : undefined,
        incidentId: incident.id,
        to: `/incidents/${incident.id}`,
      };
    }
    return {
      kind: "canary",
      tone: "danger",
      label: "Canary hit",
      detail: ev.planted ? `Planted: ${ev.planted}` : undefined,
      to: "/canaries",
    };
  }

  if (incident) {
    const evMs = Date.parse(ev.time);
    const openedMs = Date.parse(incident.opened_at);
    if (Number.isFinite(evMs) && Number.isFinite(openedMs) && evMs >= openedMs) {
      const detail = ctx.incidentDetailsById.get(incident.id);
      const matchedRules: string[] = [];
      for (const det of detail?.detections ?? []) {
        if (!matchedRules.includes(det.rule) && looksLikeDetection(ev, det)) {
          matchedRules.push(det.rule);
        }
      }
      if (matchedRules.length > 0) {
        const words = matchedRules.map((r) => RULE_LABELS[r] ?? r).join(", ");
        return {
          kind: "incident",
          tone: "danger",
          label: `Incident #${incident.id}`,
          detail: words,
          incidentId: incident.id,
          to: `/incidents/${incident.id}`,
        };
      }
    }
  }

  if (ev.unidentified_key || !keyId) {
    return {
      kind: "unidentified",
      tone: "warn",
      label: ev.refusal_code || "Unidentified key",
      code: ev.refusal_code,
      detail: ev.refusal_code
        ? `No known key · ${refusalDescription(ev.refusal_code)}`
        : "No known key",
    };
  }

  if (ev.kind === "refused") {
    return {
      kind: "refused",
      tone: "warn",
      label: ev.refusal_code || "Refused",
      code: ev.refusal_code,
      detail: refusalDescription(ev.refusal_code),
      to: keyId ? `/keys/${keyId}` : undefined,
    };
  }

  return null;
}
