import assert from "node:assert/strict";
import { test } from "node:test";
import { formatNetwork } from "../token/address.ts";
import { parseProxy, proxyNetworks } from "./proxies.ts";

test("a trusted proxy is a network, and an address is a network of one", () => {
  const cases = { "10.1.2.3/8": "10.0.0.0/8", "192.0.2.7": "192.0.2.7/32", "::ffff:192.0.2.9": "192.0.2.9/32", "fd00::1": "fd00::1/128" };
  for (const [text, want] of Object.entries(cases)) assert.equal(formatNetwork(parseProxy("trusted_proxies", text)), want);
  assert.throws(() => parseProxy("trusted_proxies", "proxy.example.com"), { message: 'trusted_proxies "proxy.example.com": use an address or a network such as 10.0.0.0/8' });
});

test("an entry that can't be read trusts nobody", () => {
  assert.deepEqual(proxyNetworks(["everyone", "192.0.2.1", "10.0.0.0/8"]).map(formatNetwork), ["192.0.2.1/32", "10.0.0.0/8"]);
});
