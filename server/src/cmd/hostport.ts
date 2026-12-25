import { isLoopback, parseAddress } from "../token/address.ts";

// Splits host:port or [host]:port, with the messages of Go's net.SplitHostPort.
export function splitHostPort(address: string): [host: string, port: string] {
  const bad = (why: string) => new Error(`address ${address}: ${why}`);
  const colon = address.lastIndexOf(":");
  if (colon < 0) throw bad("missing port in address");
  let host = address.slice(0, colon);
  if (address.startsWith("[")) {
    const end = address.indexOf("]");
    if (end < 0) throw bad("missing ']' in address");
    if (end + 1 === address.length) throw bad("missing port in address");
    if (end + 1 !== colon) throw bad(address[end + 1] === ":" ? "too many colons in address" : "missing port in address");
    host = address.slice(1, end);
    if (address.indexOf("[", 1) >= 0) throw bad("unexpected '[' in address");
    if (address.indexOf("]", end + 1) >= 0) throw bad("unexpected ']' in address");
  } else {
    if (host.includes(":")) throw bad("too many colons in address");
    if (address.includes("[")) throw bad("unexpected '[' in address");
    if (address.includes("]")) throw bad("unexpected ']' in address");
  }
  return [host, address.slice(colon + 1)];
}

export const joinHostPort = (host: string, port: string | number) => (host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`);

// Whether only this machine can reach host. No host and a wildcard mean every interface, and a name other than
// localhost could be any address.
export function isLoopbackHost(host: string): boolean {
  const address = parseAddress(host);
  return address ? isLoopback(address) : host.toLowerCase() === "localhost";
}
