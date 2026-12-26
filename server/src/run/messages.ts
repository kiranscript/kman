// Everything the two threads say to each other. They share no memory, so this list is their whole interface.
import type { Config } from "../cmd/config.ts";
import type { GeoIPPaths } from "../cmd/geoip.ts";
import type { Change } from "../registry/registry.ts";
import type { Network } from "../token/address.ts";
import type { DashboardPlan } from "./dashboard-plan.ts";

// What the control thread is started with.
// The gateway thread holds the GeoIP databases, as it is the one that looks addresses up; this thread knows which there are.
export type Start = { config: Config; dashboard: DashboardPlan; geoip: GeoIPPaths };

// The dashboard that is served: its origin, and the link that sets the operator's password, until there is one.
export type ServedDashboard = { url: string; setupURL: string };

export type ToGateway =
  // A committed change, with the secret of each credential in it. The bytes are moved, not copied: the gateway thread
  // then holds the only ones. It answers "applied" with the same id once the next request will see the change, and only
  // then does the control thread answer whoever made it.
  | { type: "change"; id: number; change: Change; secrets: [credentialId: string, secret: Uint8Array<ArrayBuffer>][] }
  // The settings that the gateway thread obeys, when kman starts and when one is changed. It answers "applied", as above.
  | { type: "settings"; id: number; trustedProxies: Network[] }
  | { type: "listening"; dashboard?: ServedDashboard } // the admin side is up, and the dashboard with it unless there is none
  | { type: "failed"; error: string } // it could not start: it has closed everything, and ends
  | { type: "listener failed"; error: string } // one that was up
  | { type: "probed"; error: string }; // the answer to "probe"; an empty error is a store that takes writes

export type ToControl =
  | { type: "applied"; id: number }
  | { type: "listen"; proxyURL: string } // the proxy is up, there for this host, so the admin side may open
  | { type: "probe" } // take the store's write lock and let it go
  | { type: "stop"; graceMs: number }; // finish the requests in flight, close the store, and end
