import type http from "node:http";
import type net from "node:net";
import http2, { type Http2ServerResponse } from "node:http2";
import type { Charge, Reservation } from "../meter/meter.ts";
import type { UsageReader } from "../profiles/profile.ts";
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
  keyId: string; // the key whose secret the request holds, or empty
  route: LiveRoute | undefined;
  body: Buffer | undefined; // once it is read
  held: number; // bytes of the body counted against the bound across requests, until the request ends
  model: string; // the one asked for, if kman can read it
  reservation: Reservation | undefined;
  charge: Charge | undefined; // once it is settled
  out: http.ClientRequest | undefined;
  status: number; // the upstream's, or 0 while it has not answered
  usage: UsageReader | undefined; // of a response that is metered and can be read
  responseBytes: number;
  refused: Code | undefined;
  // The response can't be finished: the connection is cut, so that the app can't take what it got for the whole of it.
  broken: boolean;
  over: boolean;
};

// The response as node:http2 has it, when that is what it is.
export function http2Response(res: http.ServerResponse): Http2ServerResponse | undefined {
  return res.req.httpVersionMajor === 2 ? (res as unknown as Http2ServerResponse) : undefined;
}

// Ends a response where it stands, in a way that the app can't take for its end: the connection, or in HTTP/2 the stream.
export function cutOff(res: http.ServerResponse): void {
  const response = http2Response(res);
  if (response) response.stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
  else if (res.socket) res.destroy();
  else res.once("socket", (socket: net.Socket) => socket.destroy()); // an earlier answer on the connection comes first
}
