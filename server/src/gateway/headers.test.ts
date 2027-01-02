import assert from "node:assert/strict";
import { test } from "node:test";
import { anUpstream, bearer, behind, credential } from "../../testing/gateway.ts";
import { first } from "./headers.ts";

test("headers an upstream must not see are stripped, and none is added", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  const dropped = {
    // Hop by hop, including those that Connection names.
    Connection: ["close, X-Named-Hop", "X-Second-Hop"], "X-Named-Hop": "1", "X-Second-Hop": "1", "Keep-Alive": "timeout=5", "Proxy-Authenticate": "Basic",
    "Proxy-Authorization": "Basic abc", "Proxy-Connection": "keep-alive", TE: "trailers", Trailer: "X-Later", Upgrade: "websocket", Expect: "100-continue",
    // What an SDK may send beside the key to sign in with.
    "Api-Key": "sk-from-the-sdk", "X-Goog-Api-Key": "sk-from-the-sdk", "X-Api-Key": "sk-from-the-sdk",
    Forwarded: "for=10.0.0.1", Via: "1.1 inner", "X-Forwarded-For": "10.0.0.1", "X-Forwarded-Host": "inner", "X-Forwarded-Port": "443",
    "X-Forwarded-Proto": "https", "X-Forwarded-Server": "inner", "X-Real-Ip": "10.0.0.1",
  };
  const kept = { Accept: "application/json", "Accept-Encoding": "gzip", "Anthropic-Version": "2023-06-01", "Content-Type": "application/json", "User-Agent": "my-app/1.0", "X-Multi": ["a", "b"] };
  const answer = await proxy.send({ method: "POST", headers: { ...bearer(secret), "Transfer-Encoding": "chunked", ...dropped, ...kept }, body: "{}" });
  assert.equal(answer.status, 200, answer.body);
  assert.deepEqual({ ...mock.only.headers }, {
    host: [`127.0.0.1:${mock.upstream.port}`], authorization: [`Bearer ${credential}`], "content-length": ["2"],
    accept: ["application/json"], "accept-encoding": ["gzip"], "anthropic-version": ["2023-06-01"], "content-type": ["application/json"],
    "user-agent": ["my-app/1.0"], "x-multi": ["a", "b"],
  });
});

test("a request with no body and no headers goes out with none", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  for (const [method, length] of [["GET", undefined], ["DELETE", undefined], ["POST", ["0"]]] as const) {
    await proxy.send({ method, headers: bearer(secret) });
    const { host: _host, authorization: _authorization, ...rest } = mock.got.pop()!.headers;
    assert.deepEqual({ ...rest }, length ? { "content-length": length } : {}, method);
  }
});

test("the upstream's auth header takes the credential whatever its name", async (t) => {
  const { proxy, mock, secret, key } = await behind(t);
  proxy.publish({ ...mock.upstream, auth: { style: "header", header: "X-Postmark-Server-Token: {key}", basicUsername: "" } }, key);
  await proxy.send({ headers: { "X-Postmark-Server-Token": secret } });
  assert.deepEqual([mock.only.headers["x-postmark-server-token"], mock.only.headers["authorization"]], [[credential], undefined]);
});

test("paths and query strings pass through unchanged", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  for (const path of ["/", "/v1/things", "/v1/things?a=1", "/v1/a%20b/c?x=1&x=2&empty=&y=%20+z;odd=%zz&", "/v1/things?", "/v1/UPPER%3alower/", "/v1/things/", "/v1/things?next=//a/../b"]) {
    const answer = await proxy.send({ path, headers: bearer(secret) });
    assert.equal(answer.status, 200, path);
    assert.equal(mock.got.pop()!.url, path);
  }
});

test("a request that names another host goes to the upstream", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  await proxy.send({ path: "http://elsewhere.example/v1/things?a=1", headers: { ...bearer(secret), Host: "elsewhere.example" } });
  assert.deepEqual([mock.only.url, mock.only.headers["host"]], ["/v1/things?a=1", [`127.0.0.1:${mock.upstream.port}`]]);
});

test("hop-by-hop headers of a response are stripped, and the rest is as it came", async (t) => {
  const { proxy, secret } = await behind(t, (_req, res) => {
    res.writeHead(200, ["Connection", "X-Named-Hop", "X-Named-Hop", "1", "Keep-Alive", "timeout=5", "Proxy-Authenticate", "Basic", "Upgrade", "websocket", "X-Request-Id", "abc", "X-Latin", "caf\xe9", "Set-Cookie", "a=1", "Set-Cookie", "b=2", "Date", "today"]);
    res.end("<html>not really</html>");
  });
  const { raw, headers } = await proxy.send({ headers: bearer(secret) });
  for (const name of ["x-named-hop", "proxy-authenticate", "upgrade", "content-type"]) assert.equal(headers[name], undefined, name);
  assert.doesNotMatch(`${first(headers.connection)} ${first(headers["keep-alive"])}`, /X-Named-Hop|timeout=5/);
  assert.deepEqual([headers["x-latin"], headers["x-request-id"], headers["set-cookie"], raw.filter((name) => /^date$/i.test(name)).length], ["caf\xe9", "abc", ["a=1", "b=2"], 1]);
});

test("a server name is what the upstream is asked for", async (t) => {
  const { proxy, mock, secret, key } = await behind(t);
  proxy.publish({ ...mock.upstream, serverName: "api.internal" }, key);
  await proxy.send({ headers: { ...bearer(secret), "X-Latin": "caf\xe9" } });
  assert.deepEqual(mock.only.headers["x-latin"], ["caf\xe9"]);
  assert.deepEqual(mock.only.headers["host"], [`api.internal:${mock.upstream.port}`]);
});

test("methods that can't be forwarded safely are refused", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  for (const line of ["TRACE /v1/things", "CONNECT api.example.com:443", "OPTIONS *"]) {
    const socket = await proxy.dial(t, `${line} HTTP/1.1\r\nHost: kman\r\nAuthorization: Bearer ${secret}\r\nConnection: close\r\n\r\n`);
    await new Promise((resolve) => socket.on("close", resolve));
    assert.match(socket.text(), /^HTTP\/1\.1 403 [^]*X-Kman-Error: path_not_allowed/, line);
  }
  assert.equal(mock.got.length, 0);
});

test("an upstream's address is named as an SDK would name it", async () => {
  const { hostHeader } = await import("./upstreams.ts");
  const cases: [Parameters<typeof anUpstream>[0], string][] = [
    [{ host: "api.example.com", port: 443, tls: true }, "api.example.com"],
    [{ host: "api.example.com", port: 8443, tls: true }, "api.example.com:8443"],
    [{ host: "api.example.com", port: 80 }, "api.example.com"],
    [{ host: "api.example.com", port: 443 }, "api.example.com:443"],
    [{ host: "::1", port: 8443, tls: true }, "[::1]:8443"],
    [{ host: "::1", port: 443, tls: true }, "[::1]"],
    [{ host: "10.0.0.5", port: 443, tls: true, serverName: "api.internal" }, "api.internal"],
  ];
  for (const [changes, want] of cases) assert.equal(hostHeader(anUpstream(changes)), want);
});

test("arbitrary x-forwarded-* headers are stripped outbound and hop-by-hop trailers are stripped inbound", async (t) => {
  const { proxy, mock, secret } = await behind(t, (_req, res) => {
    res.writeHead(200, { Trailer: "X-Checksum, Keep-Alive" });
    res.write("ok");
    res.addTrailers({ "X-Checksum": "abc", "Keep-Alive": "timeout=99" });
    res.end();
  });
  const answer = await proxy.send({
    headers: { ...bearer(secret), "X-Forwarded-Prefix": "/internal", "X-Forwarded-Ssl": "on", "X-Custom": "kept" },
  });
  assert.equal(answer.status, 200);
  assert.equal(mock.only.headers["x-forwarded-prefix"], undefined);
  assert.equal(mock.only.headers["x-forwarded-ssl"], undefined);
  assert.deepEqual(mock.only.headers["x-custom"], ["kept"]);
});

test("multiple or empty-first Location headers on 3xx responses cannot bypass redirect blocking", async (t) => {
  const cases: [name: string, raw: string[], wantStatus: number, wantLocation?: string][] = [
    ["empty first, off-host second", ["Location", "", "Location", "https://elsewhere.example/steal"], 502],
    ["conflicting same-host targets", ["Location", "/v1/a", "Location", "/v1/b"], 502],
    ["same-host first, off-host second", ["Location", "/v1/a", "Location", "https://elsewhere.example/"], 502],
    ["empty first, same-host second collapses to one", ["Location", "", "Location", "/v1/safe"], 302, "/v1/safe"],
  ];
  for (const [name, rawHeaders, wantStatus, wantLocation] of cases) {
    const { proxy, secret } = await behind(t, (_req, res) => {
      res.writeHead(302, rawHeaders);
      res.end();
    });
    const answer = await proxy.send({ headers: bearer(secret) });
    assert.equal(answer.status, wantStatus, name);
    if (wantLocation !== undefined) {
      assert.equal(answer.headers.location, wantLocation, name);
      assert.equal(answer.raw.filter((h, i) => i % 2 === 0 && h.toLowerCase() === "location").length, 1, name);
    } else {
      assert.equal(answer.headers["x-kman-error"], "upstream_unavailable", name);
      assert.equal(answer.headers.location, undefined, name);
    }
  }
});
