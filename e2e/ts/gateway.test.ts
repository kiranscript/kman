import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { sentinel } from "./lib/admin.ts";
import { bearer, header, send } from "./lib/http.ts";
import { installed, serveWithAdmin } from "./lib/kman.ts";
import { behindKman, wantCredential, wantError } from "./lib/proxied.ts";
import { closedPort, serveHTTP } from "./lib/servers.ts";
import { group } from "./lib/suite.ts";

group("gateway", (test) => {
  test("a request reaches the upstream with the credential", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json" });
    const uri = "/v1/things?a=1&a=2&odd=%20+x;y";
    const answer = await p.send("POST", uri, `{"name":"x"}`);

    assert.deepEqual([answer.status, answer.body], [201, `{"id":"thing_1","ok":true}\n`]);
    assert.equal(header(answer, "X-Request-Id"), "req_123");
    assert.equal(header(answer, "Content-Type"), "application/json");
    assert.equal(header(answer, "X-Kman-Error"), "");

    const got = p.mock.only;
    assert.deepEqual([got.method, got.uri, got.body], ["POST", uri, `{"name":"x"}`]);
    wantCredential(got);
    assert.ok(!JSON.stringify(got.headers).includes(p.secret), "a header reached the upstream holding the virtual key");
    for (const name of ["forwarded", "via", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"]) {
      assert.equal(got.headers[name], undefined, `kman added ${name}`);
    }
  });

  test("a stream passes through", async (t) => {
    const p = await behindKman(t, { transcript: "generic-stream" });
    const answer = await p.send("POST", "/v1/stream", "{}");
    assert.deepEqual([answer.status, answer.body], [200, `data: {"n":1}\n\ndata: {"n":2}\n\ndata: [DONE]\n\n`]);
    assert.equal(header(answer, "Content-Type"), "text/event-stream");
  });

  test("a key with a bad checksum, or none, never reaches the upstream", async (t) => {
    const p = await behindKman(t);
    const bad = p.secret.slice(0, -1) + (p.secret.endsWith("0") ? "1" : "0");
    wantError(await send(p.server.proxy, "/v1/things", { headers: bearer(bad) }), 401, "invalid_key");
    wantError(await send(p.server.proxy, "/v1/things"), 401, "invalid_key");
    assert.equal(p.mock.requests.length, 0);
  });

  test("a key still works after a restart", async (t) => {
    const p = await behindKman(t, { transcript: "generic-json" });
    await p.server.stop();
    await p.restart();
    const answer = await p.thing();
    assert.equal(answer.status, 201, answer.body);
    wantCredential(p.mock.only);
  });

  test("a body over the limit is refused", async (t) => {
    const p = await behindKman(t);
    const limit = 32 * 1024 * 1024;
    wantError(await p.send("POST", "/v1/things", zeroes(limit + 1)), 413, "request_too_large");
    assert.equal(p.mock.requests.length, 0);
  });

  test("a redirect off the upstream is blocked", async (t) => {
    const p = await behindKman(t, { transcript: "redirect-away" });
    const answer = await p.send("GET", "/v1/things");
    wantError(answer, 502, "upstream_unavailable");
    assert.equal(header(answer, "Location"), "");
    assert.ok(!answer.body.includes("elsewhere.example"), `the body names the target: ${answer.body}`);
    assert.equal(p.mock.requests.length, 1);
  });

  test("an upstream that is down is a 502, which the log says and which leaks nothing", async (t) => {
    const { server, api } = await serveWithAdmin(t);
    await api.addPlainUpstream("down", "127.0.0.1", await closedPort());
    const { secret } = await api.createKey({ name: "my-app", upstream: "down" });

    const query = "sekret=in-the-query";
    const answer = await send(server.proxy, `/v1/things?${query}`, { method: "POST", body: "the-body", headers: bearer(secret) });
    wantError(answer, 502, "upstream_unavailable");

    await server.stop();
    assert.match(server.logs, /the upstream is unavailable/);
    for (const leak of [query, secret, sentinel, "the-body"]) {
      assert.ok(!server.logs.includes(leak) && !answer.body.includes(leak), `${leak} leaked:\nlogs: ${server.logs}\nbody: ${answer.body}`);
    }
  });

  // It must not get to see a credential. The upstream's name resolves nowhere, so
  // the request can only fail, unless kman hands it to the proxy. HTTP clients often
  // ignore proxies for loopback addresses, so an upstream on loopback couldn't tell.
  test("a proxy in the environment is not used", async (t) => {
    let hits = 0;
    const proxy = await serveHTTP(t, (_, res) => {
      hits++;
      res.end();
    });
    const home = (await installed(t)).with({
      HTTP_PROXY: proxy.url,
      HTTPS_PROXY: proxy.url,
      // Windows has one variable for both spellings.
      http_proxy: proxy.url,
      https_proxy: proxy.url,
    });
    const { server, api } = await serveWithAdmin(t, home);
    await api.addPlainUpstream("nowhere", "kman-e2e-no-such-host.invalid", 80);
    const { secret } = await api.createKey({ name: "my-app", upstream: "nowhere" });
    wantError(await send(server.proxy, "/v1/things", { headers: bearer(secret) }), 502, "upstream_unavailable");
    assert.equal(hits, 0, "the proxy in the environment got requests");
  });

  // What a metered profile reads, it reads on the way past: an app gets the
  // upstream's response byte for byte. This runs without the SDKs, on every OS.
  const plain = `{"model":"m"}`;
  const stream = `{"model":"m","stream":true}`;
  for (const { transcript, profile, path, body, sent = body, status = 200 } of [
    { transcript: "openai-chat", profile: "openai", path: "/v1/chat/completions", body: plain },
    {
      transcript: "openai-chat-stream",
      profile: "openai",
      path: "/v1/chat/completions",
      body: stream,
      sent: `{"model":"m","stream":true,"stream_options":{"include_usage":true}}`,
    },
    { transcript: "openai-responses-stream", profile: "openai", path: "/v1/responses", body: stream },
    { transcript: "anthropic-messages-stream", profile: "anthropic", path: "/v1/messages", body: stream },
    { transcript: "anthropic-error", profile: "anthropic", path: "/v1/messages", body: plain, status: 429 },
  ] as { transcript: string; profile: "openai" | "anthropic"; path: string; body: string; sent?: string; status?: number }[]) {
    test(`a metered response passes through unchanged: ${transcript}`, async (t) => {
      const p = await behindKman(t, { transcript, profile });
      const answer = await p.send("POST", path, body);
      assert.deepEqual([answer.status, answer.body], [status, p.mock.exchanges[0]!.response.chunks.join("")]);
      const got = p.mock.only;
      assert.equal(got.body, sent);
      assert.deepEqual(got.headers["accept-encoding"], ["identity"]);
    });
  }
});

/** A body of this many zero bytes, made as it is sent. */
function zeroes(size: number): Readable {
  const chunk = Buffer.alloc(64 * 1024);
  return Readable.from(
    (function* () {
      for (let left = size; left > 0; left -= chunk.length) yield chunk.subarray(0, left);
    })(),
  );
}
