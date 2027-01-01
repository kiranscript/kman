// Everything the two threads say to each other. They share no memory, so this list is their whole interface.
import type { Config } from "../cmd/config.ts";
import type { GeoIPPaths } from "../cmd/geoip.ts";
import type { Spent } from "../meter/meter.ts";
import type { DatabaseFiles } from "../policy/geoip.ts";
import type { Override } from "../pricing/table.ts";
import type { Change } from "../registry/registry.ts";
import type { SpendRow } from "../store/spend.ts";
import type { Network } from "../token/address.ts";
import type { DashboardPlan } from "./dashboard-plan.ts";
import type { Batch } from "./outbox.ts";

// What the control thread is started with.
// The gateway thread holds the GeoIP databases, as it is the one that looks addresses up; this thread knows which there are.
export type DemoStart = { clock: SharedArrayBuffer; mockPort: number; flushEveryMs: number };
export type Start = { config: Config; dashboard: DashboardPlan; geoip: GeoIPPaths; demo?: DemoStart };

// The dashboard that is served: its origin, and the link that sets the operator's password, until there is one.
export type ServedDashboard = { url: string; setupURL: string };

export type ToGateway =
  // A committed change, with the secret of each credential in it. The bytes are moved, not copied: the gateway thread
  // then holds the only ones. It answers "applied" with the same id once the next request will see the change, and only
  // then does the control thread answer whoever made it.
  | { type: "change"; id: number; change: Change; secrets: [credentialId: string, secret: Uint8Array<ArrayBuffer>][] }
  // The settings that the gateway thread obeys, when kman starts and when one is changed. It answers "applied", as above.
  | { type: "settings"; id: number; trustedProxies: Network[] }
  // Where the meter starts from, once, before the first change: the zone its days are in, and this month's spend so far.
  | { type: "meter"; timeZone: string; rows: SpendRow[] }
  // Every price override, when kman starts and when one is changed. It answers "applied", as above.
  | { type: "prices"; id: number; overrides: Override[] }
  // Hot-reloaded GeoIP database buffers moved from the control thread. Answered "applied" once swapped.
  | { type: "geoip"; id: number; files: DatabaseFiles }
  // Full state replacement after an online database restore, applied in one synchronous turn on the gateway thread.
  | {
      type: "restore";
      id: number;
      epoch: number;
      change: Change;
      secrets: [credentialId: string, secret: Uint8Array<ArrayBuffer>][];
      overrides: Override[];
      trustedProxies: Network[];
      timeZone: string;
      spendRows: SpendRow[];
    }
  | { type: "spend saved"; id: number; error: string } // the answer to "save spend"; with an error, none of it is
  | { type: "events taken" } // the answer to "events", after which the next may come
  | { type: "read spend"; id: number; keyIds: string[] } // asks what these keys have spent as of now
  | { type: "listening"; dashboard?: ServedDashboard } // the admin side is up, and the dashboard with it unless there is none
  | { type: "demo seeded"; error: string } // the demo's story is seeded, or failed with error
  | { type: "failed"; error: string } // it could not start: it has closed everything, and ends
  | { type: "listener failed"; error: string } // one that was up
  | { type: "probed"; error: string }; // the answer to "probe"; an empty error is a store that takes writes

export type ToControl =
  | { type: "applied"; id: number }
  | { type: "listen"; proxyURL: string } // the proxy is up, there for this host, so the admin side may open
  | { type: "seed demo" } // tell the demo's story through admin and the proxy
  | { type: "abort demo" } // stop seeding the demo
  | { type: "probe" } // take the store's write lock and let it go
  | { type: "save spend"; id: number; epoch?: number; rows: SpendRow[] } // add these increments to what is stored, all or none
  | ({ type: "events"; epoch?: number } & Batch) // what requests have ended since. One at a time is on its way
  | { type: "spend"; id: number; spend: { day: Spent; month: Spent }[] } // the answer to "read spend", in its order
  | { type: "stop"; graceMs: number }; // finish the requests in flight, close the store, and end
