import type http from "node:http";
import type { Charge, Reservation } from "../meter/meter.ts";
import type { GeoInfo } from "../policy/geoip.ts";
import type { Usage, UsageReader } from "../profiles/profile.ts";
import type { LiveRoute } from "./authenticate.ts";
import type { Address } from "../token/address.ts";
import type { Code } from "./errors.ts";
import type { Headers } from "./headers.ts";
import type { Target } from "./target.ts";

// One request on its way through the pipeline. What its event is made of stays here to the end.
export type Exchange = {
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly headers: Headers;
  readonly target: Target;
  readonly start: number; // Unix milliseconds
  readonly address: Address | undefined; // the client's, by the connection or a trusted proxy
  geo: GeoInfo; // where that is; looked up for a country lock, and before emit for any request that names a key
  keyId: string; // the key the request is recorded as, or empty
  unproven: boolean; // it named that key without a working secret
  rotatedAt: number; // when the retired secret it holds was replaced, or 0
  priority: boolean; // its event doesn't wait behind others
  canary: boolean; // it holds a canary's secret
  route: LiveRoute | undefined;
  body: Buffer | undefined; // once it is read
  held: number; // bytes of the body counted against the bound across requests, until the request ends
  model: string; // the one asked for, if kman can read it
  reservation: Reservation | undefined;
  charge: Charge | undefined; // once it is settled
  out: http.ClientRequest | undefined;
  status: number; // the upstream's, or 0 while it has not answered
  usage: UsageReader | undefined; // of a response that is metered and can be read
  reported: Usage | undefined; // what the response said it used, once its reservation is settled
  responseBytes: number;
  refused: Code | undefined;
  // The response can't be finished: the connection is cut, so that the app can't take what it got for the whole of it.
  broken: boolean;
  over: boolean;
};
