import assert from "node:assert/strict";
import { test } from "node:test";
import { contains, formatAddress, formatNetwork, isLoopback, isUnspecified, parseAddress, parseNetwork, plain } from "./address.ts";

test("an address is read and written as Go's netip does", () => {
  const cases: Record<string, string | undefined> = {
    "192.0.2.7": "192.0.2.7",
    "2001:DB8:0:0:1:0:0:1": "2001:db8::1:0:0:1",
    "2001:db8:0:1:1:1:1:1": "2001:db8:0:1:1:1:1:1",
    "::": "::",
    "::1": "::1",
    "fe80::1%eth0": "fe80::1",
    "::ffff:192.0.2.7": "::ffff:192.0.2.7",
    "::192.0.2.7": "::c000:207",
    "1::": "1::",
    "192.0.2.07": undefined,
    "192.0.2": undefined,
    "[::1]": undefined,
    "": undefined,
  };
  for (const [text, want] of Object.entries(cases)) {
    const address = parseAddress(text);
    assert.equal(address && formatAddress(address.bytes), want, text);
  }
  assert.equal(parseAddress("fe80::1%eth0")?.zone, "eth0");
});

test("loopback and unspecified are told whatever the form", () => {
  const all = ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1", "0.0.0.0", "::", "::ffff:0.0.0.0", "10.0.0.1", "::2"].map((text) => parseAddress(text)!);
  assert.deepEqual(all.map(isLoopback), [true, true, true, true, false, false, false, false, false]);
  assert.deepEqual(all.map(isUnspecified), [false, false, false, false, true, true, true, false, false]);
});

test("a network is masked, and a wrong one refused", () => {
  const cases: Record<string, string | undefined> = {
    "10.1.2.3/8": "10.0.0.0/8",
    "10.1.2.3/0": "0.0.0.0/0",
    "10.1.2.3/31": "10.1.2.2/31",
    "2001:db8:ffff::1/33": "2001:db8:8000::/33",
    "10.0.0.0/33": undefined,
    "10.0.0.0/08": undefined,
    "10.0.0.0/": undefined,
    "10.0.0.0": undefined,
    "fe80::1%eth0/64": undefined,
  };
  for (const [text, want] of Object.entries(cases)) {
    const parsed = parseNetwork(text);
    assert.equal(parsed && formatNetwork(parsed), want, text);
  }
});

test("a network holds the addresses that share its first bits", () => {
  const cases: [network: string, address: string, inside: boolean][] = [
    ["10.0.0.0/8", "10.255.1.2", true],
    ["10.0.0.0/8", "11.0.0.0", false],
    ["192.0.2.8/29", "192.0.2.15", true],
    ["192.0.2.8/29", "192.0.2.16", false],
    ["192.0.2.7/32", "192.0.2.7", true],
    ["192.0.2.7/32", "192.0.2.6", false],
    ["0.0.0.0/0", "203.0.113.5", true],
    ["0.0.0.0/0", "::1", false],
    ["::/0", "203.0.113.5", false],
    ["2001:db8:8000::/33", "2001:db8:8000::1", true],
    ["2001:db8:8000::/33", "2001:db8:7fff::1", false],
  ];
  for (const [network, address, inside] of cases) assert.equal(contains(parseNetwork(network)!, plain(parseAddress(address)!)), inside, `${network} ${address}`);
});
