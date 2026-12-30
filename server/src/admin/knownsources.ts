// Known sources (#88, ADR 0015): labelled networks, countries, ASNs and clients an operator marks as legitimate.
// They silence location rules for every key or one key, and never silence a canary or a retired secret.
import { isClient } from "../events/client.ts";
import { StoreError } from "../store/errors.ts";
import { keyById } from "../store/keys.ts";
import {
  countKnownSources, createKnownSource, deleteKnownSource, knownSourceById, knownSourcesFor,
  listKnownSources as queryKnownSources, type KnownSource as Row, type KnownSourceKind,
} from "../store/knownsources.ts";
import type { Tx } from "../store/tx.ts";
import { formatNetwork, network, parseAddress, parseNetwork, plain } from "../token/address.ts";
import { quote } from "../token/text.ts";
import { conflict, found, invalid, stored } from "./errors.ts";
import { array, encode, int64, object, string, time, type Infer } from "./schema.ts";
import type { Admin, Audit, Caller } from "./service.ts";

// Limits so known sources cannot silence everything (same CIDR bounds as a canary's ignore list).
const minSourceBits4 = 16;
const minSourceBits6 = 32;
const maxSourceLabel = 64;
const maxKnownPerScope = 200;

export const KnownSource = object("KnownSource", {
  id: int64.doc("A plain integer."),
  scope: string.omitempty.doc("The key id it applies to. Empty: every key."),
  key_name: string.omitempty,
  kind: string.doc("cidr, country, asn or client."),
  value: string.doc("A network in CIDR form, an ISO 3166-1 country code, an AS number without the AS, or a client (a User-Agent reduced to a product and major version, such as curl/8)."),
  label: string.doc("What the operator calls it."),
  created_by: string,
  created_at: time,
});

export type ShownKnownSource = Infer<typeof KnownSource>;

export const KnownSourceQuery = object("KnownSourceQuery", {
  key: string.doc("Only those that apply to this key, by key id: the install-wide ones and its own."),
});

export const KnownSourceList = object("KnownSourceList", {
  known_sources: array(KnownSource),
});

export const KnownSourceRef = object("KnownSourceRef", {
  id: int64.doc("The known source's id."),
});

export const AddKnownSourceRequest = object("AddKnownSourceRequest", {
  kind: string.doc("cidr, country, asn or client."),
  value: string.doc("cidr: a network no wider than an IPv4 /16 or an IPv6 /32, or one address. country: two capital letters. asn: a number, with or without AS. client: a product and major version as events record it, such as curl/8; none and unknown are refused, since they would silence every request that does not say what it is."),
  label: string.doc("What it is, 1 to 64 characters with no control characters."),
  key: string.omitempty.doc("The key id it applies to. Absent: every key. A canary has none."),
});

export function checkSourceLabel(s: string): void {
  if (s.trim() === "") throw invalid("a known source needs a label: say what it is");
  if (Array.from(s).length > maxSourceLabel) throw invalid(`the label is over ${maxSourceLabel} characters`);
  if (/\p{Cc}/u.test(s)) throw invalid("the label holds a control character, such as a line break");
}

// Cuts a generated label to maxSourceLabel runes.
export function cleanLabel(s: string): string {
  const runes = Array.from(s);
  return runes.length > maxSourceLabel ? `${runes.slice(0, maxSourceLabel - 1).join("")}…` : s;
}

const sourceKind = (kind: string) => kind.trim().toLowerCase();

export function normalizeSource(kind: string, value: string): { kind: KnownSourceKind; value: string } {
  const v = value.trim();
  if (kind === "cidr") {
    if (v.includes("/")) {
      const slash = v.indexOf("/");
      const addr = parseAddress(v.slice(0, slash));
      const net = parseNetwork(v);
      if (!addr || !net || addr.zone !== "") throw invalid(`${quote(value)} is not a network such as 203.0.113.0/24`);
      if (plain(addr).length !== addr.bytes.length) throw invalid(`${quote(value)} is an IPv4 network written as IPv6: write it as IPv4`);
      if ((net.bytes.length === 4 && net.bits < minSourceBits4) || (net.bytes.length === 16 && net.bits < minSourceBits6)) {
        throw invalid(
          `${quote(value)} is too wide: a known source that held that many addresses would silence the location rules (no wider than an IPv4 /${minSourceBits4} or an IPv6 /${minSourceBits6})`,
        );
      }
      return { kind: "cidr", value: formatNetwork(net) };
    }
    const addr = parseAddress(v);
    if (!addr || addr.zone !== "") throw invalid(`${quote(value)} is not an address or a network such as 203.0.113.0/24`);
    const unmapped = plain(addr);
    return { kind: "cidr", value: formatNetwork(network(unmapped, unmapped.length * 8)) };
  }
  if (kind === "country") {
    if (!/^[A-Z]{2}$/.test(v)) throw invalid(`${quote(value)} is not an ISO 3166-1 alpha-2 country code in capitals, such as DE`);
    return { kind: "country", value: v };
  }
  if (kind === "asn") {
    const digits = v.toLowerCase().startsWith("as") ? v.slice(2) : v;
    const n = /^[0-9]+$/.test(digits) ? BigInt(digits) : 0n;
    if (n < 1n || n > 4_294_967_295n) throw invalid(`${quote(value)} is not an AS number from 1 to 4294967295, such as 3320 or AS3320`);
    return { kind: "asn", value: String(n) };
  }
  if (kind === "client") {
    const lower = v.toLowerCase();
    if (lower === "none" || lower === "unknown") {
      throw invalid(`the client ${quote(lower)} is what a request that does not say what it is is given: a known source for it would silence every such request`);
    }
    if (!isClient(lower)) throw invalid(`${quote(value)} is not a client as kman records one: a product and a major version, such as curl/8`);
    return { kind: "client", value: lower };
  }
  throw invalid(`kind ${quote(kind)} is not one of cidr, country, asn or client`);
}

export function knownSourceDTO(tx: Tx, ks: Row): ShownKnownSource {
  const key_name = ks.scope === "" ? "" : (found(() => keyById(tx, ks.scope))?.name ?? "");
  return { id: ks.id, scope: ks.scope, key_name, kind: ks.kind, value: ks.value, label: ks.label, created_by: ks.createdBy, created_at: ks.createdAt };
}

// Adds a known source inside a command transaction within the scope bound, recording its audit entry with incidentId (0 for none).
export function addKnownSourceInTx(
  tx: Tx,
  ks: Omit<Row, "id" | "generation">,
  incidentId: number,
  audit: (entry: Audit) => void,
): { row: Row; dto: ShownKnownSource } {
  if (countKnownSources(tx, ks.scope) >= maxKnownPerScope) {
    throw conflict(`there are already ${maxKnownPerScope} known sources for this scope, the most there can be`);
  }
  let row: Row;
  try {
    row = createKnownSource(tx, ks);
  } catch (err) {
    if (err instanceof StoreError && err.problem === "conflict") throw conflict(`${ks.kind} ${ks.value} is already a known source for this scope`);
    throw err;
  }
  const dto = knownSourceDTO(tx, row);
  audit({ action: "known_source.create", kind: "known_source", id: String(row.id), after: encode(KnownSource, dto), incidentId });
  return { row, dto };
}

export function listKnownSources(admin: Admin, caller: Caller, req: Infer<typeof KnownSourceQuery>): Infer<typeof KnownSourceList> {
  return admin.read(caller, (tx) => {
    let rows: Row[];
    if (req.key !== "") {
      stored(`key ${req.key}`, () => keyById(tx, req.key));
      rows = knownSourcesFor(tx, req.key);
    } else {
      rows = queryKnownSources(tx);
    }
    return { known_sources: rows.map((row) => knownSourceDTO(tx, row)) };
  });
}

export async function addKnownSource(admin: Admin, caller: Caller, req: Infer<typeof AddKnownSourceRequest>): Promise<ShownKnownSource> {
  checkSourceLabel(req.label);
  const { kind, value } = normalizeSource(sourceKind(req.kind), req.value);
  return admin.command(caller, ({ tx, now, caller: who, audit }) => {
    if (req.key !== "") {
      const k = stored(`key ${req.key}`, () => keyById(tx, req.key));
      if (k.kind === "canary") {
        throw conflict(`key ${req.key} is a canary: no known source applies to a canary, its own ignore list is the only thing that silences it`);
      }
    }
    return addKnownSourceInTx(tx, { scope: req.key, kind, value, label: req.label.trim(), createdBy: who.actor, createdAt: now }, 0, audit).dto;
  });
}

export async function removeKnownSource(admin: Admin, caller: Caller, { id }: Infer<typeof KnownSourceRef>): Promise<ShownKnownSource> {
  return admin.command(caller, ({ tx, audit }) => {
    const ks = stored(`known source ${id}`, () => knownSourceById(tx, id));
    const dto = knownSourceDTO(tx, ks);
    stored(`known source ${id}`, () => deleteKnownSource(tx, id));
    audit({ action: "known_source.delete", kind: "known_source", id: String(id), before: encode(KnownSource, dto) });
    return dto;
  });
}
