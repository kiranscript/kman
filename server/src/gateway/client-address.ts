// Where a request comes from.
import { contains, parseAddress, plain, type Address, type Network } from "../token/address.ts";

// The address a request is counted as coming from: the connection's, or, when the connection is from a trusted proxy, the
// client that proxy reports in X-Forwarded-For. It is undefined when there is none, as on a Unix socket.
//
// The header is read from its right, which is the end each proxy appends to: the client's address is the first one, going
// left, that no trusted proxy put there. Anything to the left of it is what the client claimed, and is ignored. When every
// address is a trusted proxy's, the leftmost is the client. An entry that is no address ends the walk at the proxy's own,
// which is safe: it takes all of that proxy's clients for one.
export function clientAddress(remote: string | undefined, forwardedFor: string | string[] | undefined, trusted: readonly Network[]): Address | undefined {
  const bytes = client(remote, forwardedFor, trusted);
  return bytes && { bytes, zone: "" };
}

function client(remote: string | undefined, forwardedFor: string | string[] | undefined, trusted: readonly Network[]): Uint8Array | undefined {
  const peer = remote === undefined ? undefined : read(remote);
  if (!peer || !isTrusted(trusted, peer)) return peer;
  if (forwardedFor === undefined) return peer;
  let found = peer;
  const entries = (typeof forwardedFor === "string" ? forwardedFor : forwardedFor.join(",")).split(",");
  for (let i = entries.length - 1; i >= 0; i--) {
    const address = read(entries[i].trim());
    if (!address) return peer;
    found = address;
    if (!isTrusted(trusted, address)) break;
  }
  return found;
}

const isTrusted = (trusted: readonly Network[], address: Uint8Array) => trusted.some((network) => contains(network, address));

// An address with or without a port, in the forms X-Forwarded-For holds one: 1.2.3.4, 1.2.3.4:80, ::1, [::1]:80. An IPv4
// address written as IPv6 is its IPv4 address, and a zone is dropped.
function read(text: string): Uint8Array | undefined {
  const address = parseAddress(text) ?? withPort(text);
  return address && plain(address);
}

function withPort(text: string) {
  const [, v6, v4, port] = /^(?:\[([^\]]+)\]|([\d.]+)):(\d{1,5})$/.exec(text) ?? [];
  if (port === undefined || Number(port) > 65535) return undefined;
  const address = parseAddress(v6 ?? v4);
  return address && (v6 === undefined) === (address.bytes.length === 4) ? address : undefined;
}
