import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWebAddress } from "./url.ts";

test("an address keeps its host and its path as they were written", () => {
  const read = (text: string) => {
    const { scheme, login, host, name, port, target } = parseWebAddress(text) ?? assert.fail(text);
    return [scheme, login, host, name, port, target];
  };
  assert.deepEqual(read("https://hooks.slack.com/services/T0/B0/x"), ["https", false, "hooks.slack.com", "hooks.slack.com", "", "/services/T0/B0/x"]);
  assert.deepEqual(read("HTTPS://Hooks.Example.com:443"), ["https", false, "Hooks.Example.com:443", "Hooks.Example.com", "443", "/"]);
  assert.deepEqual(read("http://[::1]:9000/a/../b//c?x=%2F&y#part"), ["http", false, "[::1]:9000", "::1", "9000", "/a/../b//c?x=%2F&y"]);
  assert.deepEqual(read("https://[fe80::1%25eth0]/"), ["https", false, "[fe80::1%eth0]", "fe80::1%eth0", "", "/"]);
  assert.deepEqual(read("https://me:pw@host.example?q"), ["https", true, "host.example", "host.example", "", "/?q"]);
  assert.deepEqual(read("ftp://b%C3%BCcher.example:/é b"), ["ftp", false, "bücher.example:", "bücher.example", "", "/%C3%A9%20b"]);
});

test("what is no address is told apart", () => {
  for (const text of [
    "", "hooks.slack.com/x", "https:", "https://", "https:///x", "https:hooks.example.com", "://x", "https://:443/x", "https://a b/", "https://a:b/", "https://a:1:2/", "https://a%41/", "https://a^/", "https://a/%zz", "https://a/#%", "https://a/\n",
    "https://[::1", "https://[::1]x/", "https://[127.0.0.1]/", "https://[x]/", "https://x[::1]/", "https://m\\e@a/", "https://m%@a/", "https://a%2", " https://a/",
  ]) assert.equal(parseWebAddress(text), undefined, text);
});
