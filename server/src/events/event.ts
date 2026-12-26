// The record of one request (SPEC §9). It holds what happened and never what was said: no content, no header but what
// clientOf makes of the User-Agent, no query string and no secret.
//
// The gateway thread makes it and sends it to the control thread as it is, so it is plain data. A text that is empty and a
// number that is 0 stand for what is not known.
export type Event = {
  time: number; // Unix milliseconds, when the request came
  // A request is one kman forwarded, or that failed on its way. A blocked one kman refused. A session is a realtime one.
  kind: "request" | "blocked" | "session";
  keyId: string; // empty when the request presented no key that kman could identify
  // The request named keyId with a secret that is not one of its working ones. A key id is no secret, so such a request is
  // recorded as the key's and shows nothing about who uses it.
  unproven: boolean;
  rotatedAt: number; // when the rotated-out secret that the request presented was replaced, or 0. It is not stored
  clientIP: string; // empty for a Unix socket
  country: string; // ISO 3166-1 alpha-2
  asn: number;
  asOrg: string; // whose the ASN is. It labels the key's place, and is not kept with the event
  client: string; // what called, by clientOf
  upstreamId: string;
  model: string; // the one asked for, if its name is a plain id
  operation: string; // the method and the path, such as "POST /v1/messages"
  status: number; // what the app was sent, or 0 when it was sent nothing
  blockedCode: string; // the error code of a refusal
  latencyMs: number;
  reqBytes: number;
  respBytes: number;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  tokensCacheWrite: number;
  tokensAudioIn: number;
  tokensAudioOut: number;
  costMicro: bigint | undefined; // undefined when it is not known, which is not a cost of 0
  estimated: boolean; // the cost is the reservation, charged because the real one is unknown
  priority: boolean; // the use of a disabled or canary key, which doesn't wait behind ordinary events
  canary: boolean; // a canary's use. It is refused with the code of any bad key, which doesn't tell it apart
};
