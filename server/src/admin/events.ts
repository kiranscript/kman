// The requests that kman saw: those stored, and the live streams of new ones.
import type { Subscription } from "../events/bus.ts";
import type { Event as Seen } from "../events/event.ts";
import { listEvents, type StoredEvent } from "../store/events.ts";
import { plantedAt } from "../store/incidents.ts";
import { keyById } from "../store/keys.ts";
import type { Tx } from "../store/tx.ts";
import { quote } from "../token/text.ts";
import { conflict, found, invalid, stored } from "./errors.ts";
import { loadedGeoIP } from "./geoip.ts";
import { encode, type Infer } from "./schema.ts";
import { Event, EventPage, EventQuery, EventStreamQuery } from "./schemas.ts";
import type { Admin, Caller } from "./service.ts";
import { loadSettings } from "./settings.ts";

export { Event, EventPage, EventQuery, EventStreamQuery };

const defaultLimit = 100;
const maxLimit = 1000;

function kindsOf(kind: string): Seen["kind"][] {
  if (kind === "") return [];
  if (kind === "forwarded") return ["request", "session"];
  if (kind === "refused") return ["blocked"];
  throw invalid(`kind ${quote(kind)} is not one of forwarded or refused`);
}

// An event is meant never to hold a query string, since a key can ride in one. This is the second lock on that door.
export const withoutQuery = (operation: string): string => operation.split("?", 1)[0];

type Known = { keyName: string; planted: string | undefined };

function shown(event: Omit<StoredEvent, "id" | "keyName" | "upstreamId">, id: number, { keyName, planted = "" }: Known, expose: boolean): Infer<typeof Event> {
  const { time, kind, keyId, clientIP, country, asn, asOrg, client, operation, model, status, blockedCode } = event;
  return {
    id, time, kind: kind === "blocked" ? "refused" : "forwarded", key_id: keyId, key_name: keyName, planted, unidentified_key: keyId === "",
    client_address: expose ? clientIP : "", client_address_withheld: clientIP !== "" && !expose,
    country, asn, asn_label: asOrg, client, operation: withoutQuery(operation), model, status, refusal_code: blockedCode,
  };
}

const exposes = (admin: Admin, tx: Tx) => loadSettings(tx, admin.options.settingDefaults).expose_client_addresses;

const checkKey = (tx: Tx, id: string) => id === "" || stored(`key ${id}`, () => keyById(tx, id));

export function listStoredEvents(admin: Admin, caller: Caller, query: Infer<typeof EventQuery>): Infer<typeof EventPage> {
  const { key, kind, code, since, until, before, limit: asked } = query;
  const kinds = kindsOf(kind);
  if (asked < 0 || asked > maxLimit) throw invalid(`limit must be from 1 to ${maxLimit}`);
  if (before < 0) throw invalid("before must not be negative");
  if (since !== undefined && until !== undefined && until <= since) throw invalid("until must be after since");
  const limit = asked || defaultLimit;
  return admin.read(caller, (tx) => {
    const expose = exposes(admin, tx);
    checkKey(tx, key);
    const rows = listEvents(tx, { keyId: key, kinds, blockedCode: code, since, until, beforeId: before }, limit + 1);
    const more = rows.length > limit;
    if (more) rows.pop();
    const planted = new Map([...new Set(rows.map(({ keyId }) => keyId))].map((id) => [id, plantedAt(tx, id)]));
    const events = rows.map((row) => shown(row, row.id, { keyName: row.keyName, planted: planted.get(row.keyId) }, expose));
    return { events, more, next_before: more ? rows.at(-1)!.id : 0, client_addresses_withheld: events.some((event) => event.client_address_withheld), geoip: loadedGeoIP(admin) };
  });
}

const streamName = "event-stream"; // which their drops are counted under
const buffered = 256; // events that wait for a client that is behind, before it loses them
const atOnce = 64; // events that are told with one read of the settings and the keys

export type StreamOptions = {
  ready: () => void; // there are events to tell
  ended: () => void; // kman stops
};

// The events that happen from when it is opened. A client that can't keep up loses events, and never holds up a request.
export class EventStream {
  readonly #admin: Admin;
  readonly #subscription: Subscription;
  readonly #release: () => void;
  #told = 0;

  constructor(admin: Admin, subscription: Subscription, release: () => void) {
    [this.#admin, this.#subscription, this.#release] = [admin, subscription, release];
  }

  // Some of the events that wait, as server-sent messages with this head, and how many this client has missed when there are
  // more than it was told. More may wait after these.
  messages(head = ""): string {
    const events = describe(this.#admin, this.#subscription.take(atOnce));
    return events.map((event) => `${head}data: ${encode(Event, event)}\n\n`).join("") + this.missed();
  }

  missed(): string {
    const { dropped } = this.#subscription;
    if (dropped === this.#told) return "";
    this.#told = dropped;
    return `event: dropped\ndata: {"missed":${dropped}}\n\n`;
  }

  close(): void {
    this.#release();
  }
}

// When the settings can't be read the addresses are withheld: a failure never gives one out.
function describe(admin: Admin, events: readonly Seen[]): Infer<typeof Event>[] {
  let expose = false;
  const known = new Map<string, Known>();
  if (events.length === 0) return [];
  try {
    expose = admin.options.store.do((tx) => {
      for (const id of new Set(events.map(({ keyId }) => keyId))) {
        if (id !== "") known.set(id, { keyName: found(() => keyById(tx, id))?.name ?? "", planted: plantedAt(tx, id) });
      }
      return exposes(admin, tx);
    });
  } catch {} // whatever else needs the store says so
  return events.map((event) => shown(event, 0, known.get(event.keyId) ?? { keyName: "", planted: "" }, expose));
}

// The streams that are open, of one kind.
export class EventStreams {
  readonly #most: number;
  readonly #open = new Set<() => void>(); // what ends each
  #stopped = false;

  constructor(most: number) {
    this.#most = most;
  }

  open(admin: Admin, caller: Caller, { key, kind, code }: Infer<typeof EventStreamQuery>, { ready, ended }: StreamOptions): EventStream {
    const { events } = admin.options;
    const kinds = kindsOf(kind);
    admin.read(caller, (tx) => {
      if (!events) throw conflict("this kman process serves no requests, so it has no live events");
      checkKey(tx, key);
    });
    if (this.#stopped) throw conflict("kman is shutting down");
    if (this.#open.size >= this.#most) throw conflict(`${this.#most} event streams are open already, which is the most; close one first`);
    const match = (event: Seen) => (key === "" || event.keyId === key) && (code === "" || event.blockedCode === code) && (kinds.length === 0 || kinds.includes(event.kind));
    const subscription = events!.subscribe(streamName, { most: buffered, match, ready });
    const end = () => ended(); // one of its own for each stream
    this.#open.add(end);
    return new EventStream(admin, subscription, () => {
      this.#open.delete(end);
      events!.unsubscribe(subscription);
    });
  }

  // Ends every stream and refuses new ones, so that a client that follows doesn't keep a listener from closing.
  stop(): void {
    this.#stopped = true;
    for (const end of this.#open) end();
  }

  // Accepts streams again after a temporary pause (as once a restore swap finishes).
  resume(): void {
    this.#stopped = false;
  }
}
