import assert from "node:assert/strict";
import { test } from "node:test";
import { formatNetwork } from "../token/address.ts";
import { trustedProxies } from "./settings.ts";

const read = (stored: string | undefined, configured: string[]) => trustedProxies(new Map(stored === undefined ? [] : [["trusted_proxies", stored]]), configured).map(formatNetwork);

test("the proxies to trust are those an operator set, or else those of kman.yaml", () => {
  assert.deepEqual(read(undefined, ["10.0.0.0/8", "192.0.2.1"]), ["10.0.0.0/8", "192.0.2.1/32"]);
  assert.deepEqual(read('["fd00::/8"]', ["10.0.0.0/8"]), ["fd00::/8"]);
  for (const none of ["[]", "null"]) assert.deepEqual(read(none, ["10.0.0.0/8"]), []);
  assert.deepEqual(read('["everyone","192.0.2.1"]', []), ["192.0.2.1/32"]);
  assert.throws(() => read("[", []), /^Error: setting trusted_proxies: /);
});
