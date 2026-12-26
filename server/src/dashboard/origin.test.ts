import assert from "node:assert/strict";
import { test } from "node:test";
import { cookieName, isHostOf, isSameOrigin, originURL, parseOrigin } from "./origin.ts";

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

test("a request's host and Origin are the dashboard's, or are not", () => {
  const cases: [origin: string, host: string, is: boolean][] = [
    ["http://kman.localhost:8081", "KMAN.localhost:8081", true],
    ["http://kman.localhost:8081", "kman.localhost", false],
    ["http://kman.localhost:8081", "kman.localhost:8082", false],
    ["http://kman.localhost:8081", "localhost:8081", false],
    ["https://kman.example.com", "kman.example.com", true],
    ["https://kman.example.com", "kman.example.com:443", true],
    ["https://kman.example.com:443", "kman.example.com", true],
    ["https://kman.example.com", "kman.example.com:80", false],
    ["https://[fd00::1]:8443", "[fd00::1]:8443", true],
    ["https://kman.example.com", "", false],
  ];
  for (const [url, host, is] of cases) {
    const origin = parseOrigin(url, false);
    assert.equal(originURL(origin), url);
    assert.equal(isHostOf(origin, host), is, `${url} ${host}`);
    assert.equal(isSameOrigin(origin, `${origin.scheme}://${host}`), is, `${url} ${host}`);
  }
  for (const other of ["http://kman.example.com", "null", "https://kman.example.com/", "https://u@kman.example.com"]) {
    assert.equal(isSameOrigin(parseOrigin("https://kman.example.com", false), other), false, other);
  }
});

test("the session cookie's name holds the port, and binds an HTTPS one to its host", () => {
  assert.equal(cookieName(parseOrigin("http://kman.localhost:8081", false)), "kman_session_8081");
  assert.equal(cookieName(parseOrigin("https://kman.example.com", false)), "__Host-kman_session_443");
});
