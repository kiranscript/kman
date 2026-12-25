import { formatAddress, isLoopback, parseAddress } from "../token/address.ts";

// The dashboard's one browser-facing origin. Its port may differ from the listener's, behind a TLS reverse proxy.
export type Origin = { scheme: "http" | "https"; host: string; port: string }; // host as in a URL, with the port if it was given

// Checks a configured dashboard.url. Without one, a listener with TLS has no origin, because only the operator knows
// the name on its certificate.
export function parseOrigin(text: string, listenerTLS: boolean): Origin {
  if (text === "" && listenerTLS) throw new Error("dashboard.url is required with listener TLS");
  const m = /^(https?):\/\/(\[[^\]/?#@]*\]|[^:/?#@[\]]+)(?::([^/?#@]*))?$/i.exec(text);
  if (!m) throw new Error("dashboard.url must be an HTTP or HTTPS origin without a path, credentials, query or fragment");
  const [scheme, bracketed, port] = [m[1].toLowerCase() as Origin["scheme"], m[2].startsWith("["), m[3]];
  const name = bracketed ? m[2].slice(1, -1) : m[2];
  const address = parseAddress(name);
  const isName = !bracketed && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(name);
  if ((address ? address.zone !== "" || (bracketed && address.bytes.length !== 16) : !isName) || port === "") throw new Error("dashboard.url has an invalid host");
  const local = address ? isLoopback(address) : /^(.*\.)?localhost$/i.test(name);
  if (scheme === "http" && !local) throw new Error("dashboard.url requires HTTPS off loopback");
  if (port !== undefined && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)) throw new Error("dashboard.url has an invalid port");
  const host = address?.bytes.length === 16 ? `[${browserAddress(address.bytes)}]` : name;
  return { scheme, host: port === undefined ? host : `${host}:${port}`, port: port ?? (scheme === "https" ? "443" : "80") };
}

// Browsers write an IPv4 address inside an IPv6 one as hexadecimal groups.
function browserAddress(bytes: Uint8Array): string {
  const text = formatAddress(bytes);
  if (!text.includes(".")) return text;
  const group = (i: number) => ((bytes[i] << 8) | bytes[i + 1]).toString(16);
  return `::ffff:${group(12)}:${group(14)}`;
}
