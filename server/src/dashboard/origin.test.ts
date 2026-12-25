import assert from "node:assert/strict";
import { test } from "node:test";
import { parseOrigin } from "./origin.ts";

const shape = "dashboard.url must be an HTTP or HTTPS origin without a path, credentials, query or fragment";
const host = "dashboard.url has an invalid host";
const port = "dashboard.url has an invalid port";
const insecure = "dashboard.url requires HTTPS off loopback";

// Go's answers: the origin and its port, or the refusal.
const cases: [url: string, want: [origin: string, port: string] | string][] = [
  ["", shape],
  ["https://kman.example.com", ["https://kman.example.com", "443"]],
  ["http://kman.example.com", insecure],
  ["http://localhost:8081", ["http://localhost:8081", "8081"]],
  ["http://127.0.0.1", ["http://127.0.0.1", "80"]],
  ["http://kman.localhost:8081/", shape],
  ["https://K.Example.com:443", ["https://K.Example.com:443", "443"]],
  ["https://k.example.com:8443", ["https://k.example.com:8443", "8443"]],
  ["https://k.example.com/x", shape],
  ["https://u@k.example.com", shape],
  ["ftp://x", shape],
  ["k.example.com", shape],
  ["https://", shape],
  ["https://k.example.com?x=1", shape],
  ["https://k.example.com#f", shape],
  ["http://[::1]:9", ["http://[::1]:9", "9"]],
  ["https://[fd00::1]:9", ["https://[fd00::1]:9", "9"]],
  ["https://10.0.0.1", ["https://10.0.0.1", "443"]],
  ["https://k.example.com:0", port],
  ["https://k.example.com:99999", port],
  ["http://evil.localhost", ["http://evil.localhost", "80"]],
  ["https://k_x.example.com", host],
  ["https://k.example.com.", host],
  [" https://k.example.com", shape],
];

test("the dashboard's origin is read as Go's kman reads it", () => {
  for (const [url, want] of cases) {
    if (typeof want === "string") assert.throws(() => parseOrigin(url, false), { message: want }, url);
    else {
      const { scheme, host, port } = parseOrigin(url, false);
      assert.deepEqual([`${scheme}://${host}`, port], want);
    }
  }
  assert.throws(() => parseOrigin("", true), { message: "dashboard.url is required with listener TLS" });
});
