import type { Event } from "../events/event.ts";
import { clientOf } from "../events/client.ts";
import { formatAddress } from "../token/address.ts";
import { decodeUTF8 } from "../token/json.ts";
import { statusOf } from "./errors.ts";
import type { Exchange } from "./exchange.ts";
import { first } from "./headers.ts";

// A model id that is fine to repeat, as what providers use is: without a quote or a space. Any other is the app's to choose.
export const safeModel = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

const maxPathBytes = 256; // of an operation
const maxAsOrg = 512;

function clampAsOrg(raw: string): string {
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}]/gu, " ");
  const runes = Array.from(cleaned);
  return runes.length > maxAsOrg ? runes.slice(0, maxAsOrg).join("") : cleaned;
}

// The event of a request that is over. now is the time it ended.
export function eventOf(x: Readonly<Exchange>, now: number): Event {
  const { refused, charge, reported, geo, unproven, use } = x;
  // A request that reached for its upstream and found none was still forwarded, and kman answered it.
  const blocked = refused !== undefined && refused !== "upstream_unavailable";
  return {
    time: x.start,
    kind: blocked ? "blocked" : "request",
    keyId: unproven?.keyId ?? x.keyId,
    unproven: unproven !== undefined,
    rotatedAt: unproven?.replacedAt ?? 0,
    clientIP: x.address ? formatAddress(x.address.bytes) : "",
    country: geo.country,
    asn: geo.asn,
    asOrg: clampAsOrg(geo.asOrg),
    client: clientOf(first(x.headers["user-agent"])),
    upstreamId: x.route?.upstream.id ?? "",
    model: safeModel.test(x.model) ? x.model : "",
    operation: `${x.req.method!} ${clearPath(x)}`,
    status: x.status || (refused ? statusOf(refused) : 0),
    blockedCode: refused ?? "",
    latencyMs: Math.max(0, now - x.start),
    reqBytes: x.body?.length ?? 0,
    respBytes: x.responseBytes,
    tokensIn: reported?.inputTokens ?? 0,
    tokensOut: reported?.outputTokens ?? 0,
    tokensCached: reported?.cachedTokens ?? 0,
    tokensCacheWrite: reported?.cacheWriteTokens ?? 0,
    tokensAudioIn: reported?.audioInputTokens ?? 0,
    tokensAudioOut: reported?.audioOutputTokens ?? 0,
    costMicro: blocked || !charge || charge.unknown ? undefined : charge.micro,
    estimated: !blocked && charge !== undefined && !charge.unknown && charge.estimated,
    priority: use !== undefined,
    canary: use === "canary",
  };
}

// The start of a request's path, unescaped. Node gives a character for each byte of it, which is how many an escape makes.
function clearPath({ req, target }: Readonly<Exchange>): string {
  if (req.method === "CONNECT" && !target.path.startsWith("/")) return ""; // it names a host, and no path
  const path = target.path
    .slice(0, 3 * maxPathBytes)
    .replace(/%[0-9A-Fa-f]{2}/g, (escape) => String.fromCharCode(Number.parseInt(escape.slice(1), 16)))
    .slice(0, maxPathBytes);
  return /[\x80-\xff]/.test(path) ? decodeUTF8(Buffer.from(path, "latin1")) : path;
}
