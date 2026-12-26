import assert from "node:assert/strict";
import { test } from "node:test";
import { formatAddress, parseNetwork, type Network } from "../token/address.ts";
import { clientAddress } from "./client-address.ts";

const proxies = ["10.0.0.0/8", "fd00::/8"].map((text) => parseNetwork(text)!);

test("the client's address is the connection's unless a trusted proxy vouches for another", () => {
  const cases: [what: string, peer: string, forwardedFor: string[] | undefined, trusted: Network[], want: string][] = [
    ["a direct connection", "203.0.113.5", undefined, [], "203.0.113.5"],
    ["X-Forwarded-For is ignored with no trusted proxies", "203.0.113.5", ["198.51.100.9"], [], "203.0.113.5"],
    ["and from a peer that isn't trusted", "203.0.113.5", ["198.51.100.9"], proxies, "203.0.113.5"],
    ["a trusted proxy's client", "10.1.2.3", ["198.51.100.9"], proxies, "198.51.100.9"],
    ["a trusted proxy and no header", "10.1.2.3", undefined, proxies, "10.1.2.3"],
    ["the client can't choose its own address", "10.1.2.3", ["1.1.1.1, 198.51.100.9"], proxies, "198.51.100.9"],
    ["through two trusted proxies", "10.1.2.3", ["198.51.100.9, 10.9.9.9"], proxies, "198.51.100.9"],
    ["the rightmost untrusted address", "10.1.2.3", ["1.1.1.1, 198.51.100.9, 192.0.2.8, 10.9.9.9"], proxies, "192.0.2.8"],
    ["several header lines are one list", "10.1.2.3", ["1.1.1.1", "198.51.100.9, 10.9.9.9"], proxies, "198.51.100.9"],
    ["every hop trusted: the first", "10.1.2.3", ["10.5.5.5, 10.9.9.9"], proxies, "10.5.5.5"],
    ["an entry that isn't an address: the proxy's", "10.1.2.3", ["198.51.100.9, nonsense"], proxies, "10.1.2.3"],
    ["an empty header", "10.1.2.3", [""], proxies, "10.1.2.3"],
    ["an address with a port", "10.1.2.3", ["198.51.100.9:5555"], proxies, "198.51.100.9"],
    ["a port past the last one", "10.1.2.3", ["198.51.100.9:65536"], proxies, "10.1.2.3"],
    ["an IPv6 address with a port", "10.1.2.3", ["[2001:db8::7]:5555"], proxies, "2001:db8::7"],
    ["an IPv6 client", "fd00::1", ["2001:db8::7"], proxies, "2001:db8::7"],
    ["an IPv4-mapped peer is its IPv4 address", "::ffff:10.1.2.3", ["198.51.100.9"], proxies, "198.51.100.9"],
    ["an IPv4-mapped client is its IPv4 address", "10.1.2.3", ["::ffff:198.51.100.9"], proxies, "198.51.100.9"],
    ["a zone is dropped", "10.1.2.3", ["fe80::1%eth0"], proxies, "fe80::1"],
    ["spaces around entries", "10.1.2.3", ["  198.51.100.9  ,  10.9.9.9 "], proxies, "198.51.100.9"],
  ];
  for (const [what, peer, forwardedFor, trusted, want] of cases) assert.equal(formatAddress(clientAddress(peer, forwardedFor, trusted)!.bytes), want, what);
});

test("a connection with no address has no client address", () => {
  const everyone = [parseNetwork("0.0.0.0/0")!];
  for (const peer of [undefined, "", "@", "unix", "not an address"]) assert.equal(clientAddress(peer, "198.51.100.9", everyone), undefined);
});
