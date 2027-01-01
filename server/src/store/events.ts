// The events table (SPEC §9), and what is added up from it as events are stored: each key's usage by the hour, who calls
// it, its places, and when its learning period began.
import type { Event } from "../events/event.ts";
import { PlaceTally, type NewPlace } from "./places.ts";
import type { Tx } from "./tx.ts";

export const hourMs = 60 * 60 * 1000;
export const dayMs = 24 * hourMs;
export const callerSpans = [hourMs, dayMs]; // the lengths of a caller bucket

const mostStored = 2n ** 63n - 1n;
const capped = (amount: bigint) => (amount > mostStored ? mostStored : amount);

type Usage = { keyId: string; hour: number; requests: number; blocked: number; errors4xx: number; errors5xx: number; tokensIn: bigint; tokensOut: bigint; costMicro: bigint; unmetered: number };
type Calls = { keyId: string; span: number; start: number; client: string; country: string; asn: number; requests: number; blocked: number; first: number; last: number };

// Stores the events, and returns the places that they gave their keys for the first time. An event with no key counts
// toward no key's usage or places. An amount that is out of all proportion stops at the most a column holds: a batch that
// failed for it would fail for good, with every other event in it.
export function addEvents(tx: Tx, events: readonly Event[]): NewPlace[] {
  const [usage, callers] = [new Map<string, Usage>(), new Map<string, Calls>()];
  const learning = new Map<string, number>(); // each key's earliest forwarded request
  const places = new PlaceTally();
  for (const [i, e] of events.entries()) {
    tx.run(
      "add events",
      `INSERT INTO events (ts, key_id, kind, client_ip, country, asn, upstream_id, model, operation, status, blocked_code, latency_ms, req_bytes, resp_bytes,
          tokens_in, tokens_out, tokens_cached, tokens_cache_write, tokens_audio_in, tokens_audio_out, cost_micro, cost_estimated, client)
        VALUES (?1, NULLIF(?2, ''), ?3, NULLIF(?4, ''), NULLIF(?5, ''), NULLIF(?6, 0), NULLIF(?7, ''), NULLIF(?8, ''), NULLIF(?9, ''), NULLIF(?10, 0), NULLIF(?11, ''), ?12, ?13, ?14,
          ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, NULLIF(?23, ''))`,
      e.time, e.keyId, e.kind, e.clientIP, e.country, e.asn, e.upstreamId, e.model, e.operation, e.status, e.blockedCode, e.latencyMs, e.reqBytes, e.respBytes,
      e.tokensIn, e.tokensOut, e.tokensCached, e.tokensCacheWrite, e.tokensAudioIn, e.tokensAudioOut, e.costMicro === undefined ? null : capped(e.costMicro), e.estimated, e.client,
    );
    if (e.keyId === "") continue;
    places.add(e, i);
    countUsage(usage, e);
    if (!e.unproven) countCalls(callers, e); // whoever sent one without the secret is nobody who used the key
    if (e.kind !== "blocked") learning.set(e.keyId, Math.min(learning.get(e.keyId) ?? Infinity, e.time));
  }
  for (const row of usage.values()) addUsage(tx, row);
  for (const { keyId, span, start, client, country, asn, requests, blocked, first, last } of callers.values()) {
    tx.run(
      `add callers of key ${keyId}`,
      `INSERT INTO caller_buckets (key_id, span, start, client, country, asn, requests, blocked, first_seen, last_seen) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
        ON CONFLICT (key_id, span, start, client, country, asn) DO UPDATE SET requests = requests + excluded.requests, blocked = blocked + excluded.blocked,
          first_seen = MIN(first_seen, excluded.first_seen), last_seen = MAX(last_seen, excluded.last_seen)`,
      keyId, span, start, client, country, asn, requests, blocked, first, last,
    );
  }
  for (const [keyId, at] of learning) {
    tx.run(
      `start the learning period of key ${keyId}`,
      `INSERT INTO key_learning (key_id, started_at) VALUES (?1, ?2) ON CONFLICT (key_id) DO UPDATE SET started_at = MIN(started_at, excluded.started_at)`,
      keyId, at,
    );
  }
  return places.write(tx);
}

const startOf = (time: number, span: number) => Math.floor(time / span) * span;

function countUsage(usage: Map<string, Usage>, e: Event): void {
  const hour = startOf(e.time, hourMs);
  const id = `${e.keyId} ${hour}`;
  let row = usage.get(id);
  if (!row) usage.set(id, (row = { keyId: e.keyId, hour, requests: 0, blocked: 0, errors4xx: 0, errors5xx: 0, tokensIn: 0n, tokensOut: 0n, costMicro: 0n, unmetered: 0 }));
  if (e.kind === "blocked") {
    row.blocked++;
    return;
  }
  row.requests++;
  if (e.status >= 500) row.errors5xx++;
  else if (e.status >= 400) row.errors4xx++;
  row.tokensIn += BigInt(e.tokensIn);
  row.tokensOut += BigInt(e.tokensOut);
  if (e.costMicro === undefined) row.unmetered++;
  else row.costMicro += e.costMicro;
}

function countCalls(callers: Map<string, Calls>, { keyId, time, client, country, asn, kind }: Event): void {
  for (const span of callerSpans) {
    const start = startOf(time, span);
    const id = `${keyId} ${span} ${start} ${client} ${country} ${asn}`;
    let row = callers.get(id);
    if (!row) callers.set(id, (row = { keyId, span, start, client, country, asn, requests: 0, blocked: 0, first: time, last: time }));
    [row.first, row.last] = [Math.min(row.first, time), Math.max(row.last, time)];
    row[kind === "blocked" ? "blocked" : "requests"]++;
  }
}

// What a column holds after an addition. SQLite would make a sum past its most a floating-point number, which the column
// refuses.
const plus = (column: string) => `${column} = CASE WHEN ${column} > ${mostStored} - excluded.${column} THEN ${mostStored} ELSE ${column} + excluded.${column} END`;

function addUsage(tx: Tx, { keyId, hour, requests, blocked, errors4xx, errors5xx, tokensIn, tokensOut, costMicro, unmetered }: Usage): void {
  tx.run(
    `add usage of key ${keyId}`,
    `INSERT INTO usage_hourly (key_id, hour, requests, blocked, errors_4xx, errors_5xx, tokens_in, tokens_out, cost_micro, unmetered) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT (key_id, hour) DO UPDATE SET requests = requests + excluded.requests, blocked = blocked + excluded.blocked, errors_4xx = errors_4xx + excluded.errors_4xx,
        errors_5xx = errors_5xx + excluded.errors_5xx, ${plus("tokens_in")}, ${plus("tokens_out")}, ${plus("cost_micro")}, unmetered = unmetered + excluded.unmetered`,
    keyId, hour, requests, blocked, errors4xx, errors5xx, capped(tokensIn), capped(tokensOut), capped(costMicro), unmetered,
  );
}

// Which events to list. What is empty, 0 or undefined filters nothing.
export type EventFilter = {
  keyId: string;
  kinds: readonly Event["kind"][];
  blockedCode: string;
  since: number | undefined; // from this moment on
  until: number | undefined; // before this one
  beforeId: number; // stored before the event with this id, which is how the next, older page begins
};

// An event as it is stored, with what other tables say of it.
export type StoredEvent = Pick<Event, "time" | "keyId" | "kind" | "clientIP" | "country" | "asn" | "asOrg" | "upstreamId" | "model" | "operation" | "status" | "blockedCode" | "client"> & {
  id: number;
  keyName: string;
};

// The events that match, the newest first, which is the order they were stored in.
export function listEvents(tx: Tx, { keyId, kinds, blockedCode, since, until, beforeId }: EventFilter, limit: number): StoredEvent[] {
  // The unary plus keeps SQLite off the indexes on ts: it walks the ids, newest first, and stops at the limit, where an
  // index on ts would have it read the whole window and sort it.
  const conditions: [sql: string, ...values: (string | number)[]][] = [];
  if (keyId !== "") conditions.push(["e.key_id = ?", keyId]);
  if (kinds.length > 0) conditions.push([`e.kind IN (${kinds.map(() => "?").join(", ")})`, ...kinds]);
  if (blockedCode !== "") conditions.push(["e.blocked_code = ?", blockedCode]);
  if (since !== undefined) conditions.push(["+e.ts >= ?", since]);
  if (until !== undefined) conditions.push(["+e.ts < ?", until]);
  if (beforeId > 0) conditions.push(["e.id < ?", beforeId]);
  const where = conditions.length > 0 ? `WHERE ${conditions.map(([sql]) => sql).join(" AND ")}` : "";
  return tx.all<StoredEvent>(
    "read events",
    `SELECT e.id, e.ts AS time, COALESCE(e.key_id, '') AS keyId, COALESCE(k.name, '') AS keyName, e.kind, COALESCE(e.client_ip, '') AS clientIP, COALESCE(e.country, '') AS country,
        COALESCE(e.asn, 0) AS asn, COALESCE(p.label, u.label, '') AS asOrg, COALESCE(e.upstream_id, '') AS upstreamId, COALESCE(e.model, '') AS model,
        COALESCE(e.operation, '') AS operation, COALESCE(e.status, 0) AS status, COALESCE(e.blocked_code, '') AS blockedCode, COALESCE(e.client, '') AS client
      FROM events e
      LEFT JOIN virtual_keys k ON k.key_id = e.key_id
      LEFT JOIN baseline_places p ON p.key_id = e.key_id AND p.kind = 'asn' AND p.value = CAST(e.asn AS TEXT)
      LEFT JOIN baseline_places u ON u.key_id = e.key_id AND u.kind = 'asn' AND u.value = char(1) || CAST(e.asn AS TEXT)
      ${where} ORDER BY e.id DESC LIMIT ?`,
    ...conditions.flatMap(([, ...values]) => values), limit,
  );
}

// A request that named the key without a working secret is stored as this refusal, and is no caller's.
export const byItsUsers = `NOT (kind = 'blocked' AND COALESCE(blocked_code, '') = 'invalid_key')`;

// One address that a key was used from, in the events that are kept.
export type AddressRow = {
  ip: string;
  requests: number; // forwarded
  blocked: number;
  first: number;
  last: number;
  country: string;
  asn: number;
  costMicro: bigint; // of the requests whose cost is known
  unmetered: number; // how many forwarded ones that leaves out
};

// The addresses, the most recently seen first, and how many there are in all.
export function keyAddresses(tx: Tx, keyId: string, limit: number): { rows: AddressRow[]; total: number } {
  const { total } = tx.one<{ total: number }>("read clients", `SELECT COUNT(DISTINCT client_ip) AS total FROM events WHERE key_id = ?1 AND ${byItsUsers} AND client_ip IS NOT NULL`, keyId);
  const rows = tx.all<Omit<AddressRow, "costMicro"> & { cost: string }>(
    "read clients",
    `SELECT client_ip AS ip, COALESCE(SUM(kind IN ('request', 'session')), 0) AS requests, COALESCE(SUM(kind = 'blocked'), 0) AS blocked, MIN(ts) AS first, MAX(ts) AS last,
        COALESCE(MAX(country), '') AS country, COALESCE(MAX(asn), 0) AS asn, CAST(COALESCE(SUM(cost_micro), 0) AS TEXT) AS cost,
        COALESCE(SUM(kind IN ('request', 'session') AND cost_micro IS NULL), 0) AS unmetered
      FROM events WHERE key_id = ?1 AND ${byItsUsers} AND client_ip IS NOT NULL GROUP BY client_ip ORDER BY MAX(ts) DESC, client_ip LIMIT ?2`,
    keyId, limit,
  );
  return { rows: rows.map(({ cost, ...row }) => ({ ...row, costMicro: BigInt(cost) })), total };
}

// One caller of a key: the events that show the same client, country and ASN, and address when they are told apart by it.
export type CallerRow = { client: string; country: string; asn: number; ip: string; requests: number; blocked: number; first: number; last: number };

// Who called a key since a moment, the most recently seen first, and how many there are in all.
//
// Only the events hold addresses. Without them it reads the whole days of the window from the caller buckets, then the hours
// of the day it starts in, and from the events only the hour it starts in: a busy key costs about a week and a day of
// buckets, and not its requests.
export function keyCallers(tx: Tx, keyId: string, since: number, byAddress: boolean, limit: number): { rows: CallerRow[]; total: number } {
  if (byAddress) return callersFromEvents(tx, keyId, since, true, limit);
  const hour = startOf(since + hourMs - 1, hourMs); // the first that begins in the window
  const day = startOf(since + dayMs - 1, dayMs);
  const bucket = "SELECT client, country, asn, requests, blocked, first_seen, last_seen FROM caller_buckets";
  return counted(
    tx.all(
      "read callers",
      `SELECT client, country, asn, '' AS ip, SUM(requests) AS requests, SUM(blocked) AS blocked, MIN(first_seen) AS first, MAX(last_seen) AS last, COUNT(*) OVER () AS total
        FROM (
          ${bucket} WHERE key_id = ?1 AND span = ?6 AND start >= ?4
          UNION ALL
          ${bucket} WHERE key_id = ?1 AND span = ?5 AND start >= ?3 AND start < ?4
          UNION ALL
          SELECT COALESCE(client, ''), COALESCE(country, ''), COALESCE(asn, 0), SUM(kind IN ('request', 'session')), SUM(kind = 'blocked'), MIN(ts), MAX(ts)
            FROM events WHERE key_id = ?1 AND ${byItsUsers} AND ts >= ?2 AND ts < ?3 GROUP BY 1, 2, 3
        )
        GROUP BY 1, 2, 3 ORDER BY MAX(last_seen) DESC, 1, 2, 3 LIMIT ?7`,
      keyId, since, hour, day, hourMs, dayMs, limit,
    ),
  );
}

// The same from the events alone, which is what the buckets must add up to.
export function callersFromEvents(tx: Tx, keyId: string, since: number, byAddress: boolean, limit: number): { rows: CallerRow[]; total: number } {
  return counted(
    tx.all(
      "read callers",
      `SELECT COALESCE(client, '') AS client, COALESCE(country, '') AS country, COALESCE(asn, 0) AS asn, CASE WHEN ?3 THEN COALESCE(client_ip, '') ELSE '' END AS ip,
          SUM(kind IN ('request', 'session')) AS requests, SUM(kind = 'blocked') AS blocked, MIN(ts) AS first, MAX(ts) AS last, COUNT(*) OVER () AS total
        FROM events WHERE key_id = ?1 AND ${byItsUsers} AND ts >= ?2 GROUP BY 1, 2, 3, 4 ORDER BY MAX(ts) DESC, 1, 2, 3, 4 LIMIT ?4`,
      keyId, since, byAddress, limit,
    ),
  );
}

const counted = (rows: (CallerRow & { total: number })[]) => ({ rows: rows.map(({ client, country, asn, ip, requests, blocked, first, last }) => ({ client, country, asn, ip, requests, blocked, first, last })), total: rows[0]?.total ?? 0 });

// What a number of a key's requests had in common.
export type RequestShape = { operation: string; model: string; requests: number };

// What the key's forwarded requests since a moment asked for, from the newest most of them. partial says there were more.
export function forwardedShapes(tx: Tx, keyId: string, since: number, most: number): { shapes: RequestShape[]; partial: boolean } {
  const shapes = tx.all<RequestShape>(
    "read what a key asked for",
    `SELECT COALESCE(operation, '') AS operation, COALESCE(model, '') AS model, COUNT(*) AS requests
      FROM (SELECT operation, model FROM events WHERE key_id = ?1 AND ts >= ?2 AND kind = 'request' ORDER BY ts DESC LIMIT ?3) GROUP BY 1, 2`,
    keyId, since, most + 1,
  );
  return { shapes, partial: shapes.reduce((sum, { requests }) => sum + requests, 0) > most };
}

// The start of the earliest hour usage_hourly holds a row for, or undefined when it holds none.
export function firstUsageHour(tx: Tx): number | undefined {
  const row = tx.one<{ hour: number | null }>("read usage", `SELECT MIN(hour) AS hour FROM usage_hourly`);
  return row.hour ?? undefined;
}

// For each key that has forwarded a request, the start of the latest hour in which it did.
export function lastUsed(tx: Tx): Map<string, number> {
  const rows = tx.all<{ keyId: string; hour: number }>("read usage", `SELECT key_id AS keyId, MAX(hour) AS hour FROM usage_hourly WHERE requests > 0 GROUP BY key_id`);
  return new Map(rows.map(({ keyId, hour }) => [keyId, hour]));
}
