import type { Event } from "../src/events/event.ts";

// An event of a request that did no more than what changes say.
export const anEvent = (changes: Partial<Event> = {}): Event => ({
  time: 0, kind: "request", keyId: "", unproven: false, rotatedAt: 0, clientIP: "", country: "", asn: 0, asOrg: "", client: "", upstreamId: "", model: "", operation: "",
  status: 200, blockedCode: "", latencyMs: 0, reqBytes: 0, respBytes: 0, tokensIn: 0, tokensOut: 0, tokensCached: 0, tokensCacheWrite: 0, tokensAudioIn: 0, tokensAudioOut: 0,
  costMicro: undefined, estimated: false, priority: false, canary: false, ...changes,
});
