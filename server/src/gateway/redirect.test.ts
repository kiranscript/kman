import assert from "node:assert/strict";
import { test } from "node:test";
import { anUpstream } from "../../testing/gateway.ts";
import { keepOnKman } from "./redirect.ts";

const upstream = anUpstream({ host: "api.example.com", port: 443, tls: true });

test("a redirect within the upstream becomes a path on kman", () => {
  const cases: Record<string, string> = {
    "/v1/other?a=1": "/v1/other?a=1",
    other: "other",
    "?a=1": "?a=1",
    "#f": "#f",
    "https://api.example.com/v1/other?a=1": "/v1/other?a=1",
    "HTTPS://API.EXAMPLE.COM:443/v1/other#part": "/v1/other#part",
    "https://api.example.com": "/",
    "https://api.example.com?a=1": "/?a=1",
    "https://api.example.com:/x": "/x",
    "https://api.example.com/a%20b/c d": "/a%20b/c%20d",
  };
  for (const [location, want] of Object.entries(cases)) assert.equal(keepOnKman(location, upstream), want, location);
});

test("a redirect to anywhere else is not passed on", () => {
  const away = [
    "https://elsewhere.example/x",
    "//elsewhere.example/x",
    "///elsewhere.example",
    "/\\elsewhere.example/x",
    "\\\\elsewhere.example",
    "https:\\\\elsewhere.example\\x",
    "https:elsewhere.example",
    "https:/elsewhere.example",
    "https://api.example.com@elsewhere.example/",
    "https://api.example.com:443@elsewhere.example/",
    "https://api.example.com:8443/",
    "https://api.example.com:443x/",
    "https://api.example.com.elsewhere.example/",
    "https://api.example.com%2eelsewhere.example/",
    "https://api.example.com//elsewhere.example/x",
    "http://api.example.com/x",
    "http://api.example.com:443/x",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "1a:b",
    "https://[bad",
    "/a\tb",
    "/%zz",
  ];
  for (const location of away) assert.equal(keepOnKman(location, upstream), undefined, location);
});

test("a redirect may name the server name, or an IPv6 address", () => {
  const named = anUpstream({ host: "::1", port: 8443, tls: true, serverName: "Example.com" });
  assert.equal(keepOnKman("https://example.com:8443/x", named), "/x");
  assert.equal(keepOnKman("https://[::1]:8443/x", named), "/x");
  assert.equal(keepOnKman("https://example.com/x", named), undefined);
  assert.equal(keepOnKman("http://api.example.com/x", anUpstream({ host: "api.example.com", port: 80 })), "/x");
});
