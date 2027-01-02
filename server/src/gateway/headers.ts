// Which headers pass through kman, in each direction.
import { isKeyShaped } from "../token/token.ts";

// A message's headers by name in lower case, an array for one sent more than once.
export type Headers = Record<string, string | string[]>;

export const first = (value: Headers[string] | undefined): string => (typeof value === "string" ? value : (value?.[0] ?? ""));

const hopByHop = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"];

// What of the app's stops at kman: it is hop by hop, it authenticates the app rather than the credential, or it says where
// a request came from, which no upstream needs. kman states the host and the length itself.
const droppedOut = new Set([
  ...hopByHop, "expect", "host", "content-length",
  "authorization", "api-key", "x-api-key", "x-goog-api-key",
  "forwarded", "via", "x-forwarded-for", "x-forwarded-host", "x-forwarded-port", "x-forwarded-proto", "x-forwarded-server", "x-real-ip",
]);
const droppedBack = new Set(hopByHop);

// Reads headers as Node gives them, which is names and values in turn. HTTP/2 has its own among them, and may send a
// cookie in pieces.
export function readHeaders(raw: readonly string[]): Headers {
  const headers: Headers = Object.create(null) as Headers;
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (name.startsWith(":")) continue;
    const before = headers[name];
    if (before === undefined) headers[name] = raw[i + 1];
    else if (name === "cookie") headers[name] = `${first(before)}; ${raw[i + 1]}`;
    else if (typeof before === "string") headers[name] = [before, raw[i + 1]];
    else before.push(raw[i + 1]);
  }
  return headers;
}

// What of the app's headers goes on to the upstream. A header holding a key, under any name, goes no further than kman.
export function outboundHeaders(inbound: Headers): Headers {
  const named = namedByConnection(inbound["connection"]);
  const outbound: Headers = Object.create(null) as Headers;
  for (const name in inbound) {
    const value = inbound[name];
    if (droppedOut.has(name) || name.startsWith("x-forwarded-") || named?.has(name)) continue;
    if (typeof value === "string" ? !holdsKey(value) : !value.some(holdsKey)) outbound[name] = value;
  }
  return outbound;
}

// What of an upstream's headers goes back to the app, in the form they came in.
export function returnedHeaders(raw: readonly string[], connection: string | undefined): string[] {
  const named = namedByConnection(connection);
  const returned: string[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    const name = raw[i].toLowerCase();
    if (!droppedBack.has(name) && !named?.has(name)) returned.push(raw[i], raw[i + 1]);
  }
  return returned;
}

// The headers that a Connection header says are hop by hop.
function namedByConnection(connection: Headers[string] | undefined): Set<string> | undefined {
  return connection === undefined ? undefined : new Set(String(connection).toLowerCase().split(",").map((name) => name.trim()));
}

// Whether a header holds a key, alone or as a bearer token. It is how the key is found in a provider's own header, and how
// it is kept from going any further.
export const holdsKey = (value: string): boolean => isKeyShaped(withoutBearer(value));

export function withoutBearer(value: string): string {
  const text = trimmed(value);
  return /^bearer /i.test(text) ? text.slice(7).trim() : text;
}

// Without the space around it, in any of Unicode's forms. Node reads a header's bytes as one character each.
export function trimmed(value: string): string {
  // oxlint-disable-next-line no-control-regex -- anything past ASCII
  const text = /[^\0-\x7f]/.test(value) ? Buffer.from(value, "latin1").toString().replaceAll("\x85", " ") : value;
  return text.trim();
}
