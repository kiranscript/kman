// Requests through a gateway, and their answers back.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import { aKey, anUpstream, bearer, behind, credential, Mock, Proxy, read, wantRefusal } from "../../testing/gateway.ts";

test("a request reaches the upstream with the credential in place of the key", async (t) => {
  const { proxy, mock, secret, key } = await behind(t);
  const answer = await proxy.send({ method: "POST", headers: bearer(secret), body: '{"a":1}' });
  assert.deepEqual([answer.status, answer.body, answer.headers["content-type"], answer.headers["x-kman-error"]], [200, '{"ok":true}', "application/json", undefined]);
  const { method, url, body, headers } = mock.only;
  assert.deepEqual([method, url, body, headers["authorization"]], ["POST", "/v1/things", '{"a":1}', [`Bearer ${credential}`]]);
  const [x] = proxy.ended;
  assert.deepEqual([proxy.ended.length, x.keyId, x.status, x.refused, x.broken, x.body!.length, x.responseBytes], [1, key.id, 200, undefined, false, 7, 11]);
});

test("what the upstream answers passes through, an error too", async (t) => {
  let status = 429;
  const { proxy, secret } = await behind(t, (_req, res) => void res.writeHead(status, { "Content-Type": "application/json" }).end(status === 429 ? '{"error":{"code":"from_the_upstream"}}' : undefined));
  const answer = await proxy.send({ method: "POST", headers: bearer(secret), body: "{}" });
  assert.deepEqual([answer.status, answer.body, answer.headers["x-kman-error"]], [429, '{"error":{"code":"from_the_upstream"}}', undefined]);
  for (status of [204, 304, 599]) assert.equal((await proxy.send({ headers: bearer(secret) })).status, status);
  status = 429;
  const head = await proxy.send({ method: "HEAD", headers: bearer(secret) });
  assert.deepEqual([head.status, head.body], [429, ""]);
});

// Each event arrives before the next is sent.
test("a stream passes through as it arrives, its head too, and its trailers", async (t) => {
  const steps = [Promise.withResolvers<void>(), Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const { proxy, secret } = await behind(t, async (_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream", Trailer: "X-Checksum" });
    res.flushHeaders();
    for (const [i, { promise }] of steps.entries()) {
      await promise;
      if (i < 2) res.write(`data: ${i}\n\n`);
    }
    res.addTrailers({ "X-Checksum": "abc" });
    res.end();
  });
  const res = await proxy.begin({ method: "POST", headers: bearer(secret), body: "{}" });
  assert.equal(proxy.ended.length, 0);
  for (const i of [0, 1]) {
    steps[i].resolve();
    assert.equal(String((await once(res, "data"))[0]), `data: ${i}\n\n`);
  }
  steps[2].resolve();
  assert.equal((await read(res)).trailers["x-checksum"], "abc");
  assert.equal(proxy.ended[0].responseBytes, 18);
});

test("chunks of every size arrive whole and in order", async (t) => {
  const chunks = [1, 60_000, 3, 16_384, 16_385, 200_000, 2, 70_000, 1].map((size, i) => Buffer.alloc(size, 65 + i));
  const { proxy, secret } = await behind(t, (_req, res) => {
    for (const chunk of chunks) res.write(chunk);
    res.end();
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  for (let i = 0; i < 20; i++) assert.ok((await proxy.send({ headers: bearer(secret) }, agent)).body === Buffer.concat(chunks).toString(), `answer ${i}`);
});

// An app that got half an answer would take it for the whole.
test("an upstream that breaks off cuts the app's connection, and no other", async (t) => {
  const others = Promise.withResolvers<void>();
  const { proxy, secret, key } = await behind(t, async (req, res) => {
    const length = req.url === "/sized" ? { "Content-Length": 100 } : {};
    res.writeHead(200, length);
    res.write("partial", () => req.url !== "/fine" && res.destroy());
    if (req.url === "/fine") return void (await others.promise, res.end(" and the rest"));
  });
  const fine = await proxy.begin({ path: "/fine", headers: bearer(secret) });
  for (const path of ["/chunked", "/sized"]) await assert.rejects(proxy.send({ path, headers: bearer(secret) }), { code: "ECONNRESET" });
  others.resolve();
  assert.equal((await read(fine)).body, "partial and the rest");
  assert.deepEqual(proxy.ended.map(({ broken }) => broken), [true, true, false]);
  assert.equal(proxy.lines.filter((line) => line.startsWith(`level=WARN msg="the upstream broke off a response" key=${key.id} upstream=mock err=`)).length, 2);
});

test("an app that goes away cancels the upstream's request, and nothing is logged", async (t) => {
  const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const cancelled = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const { proxy, secret } = await behind(t, (req, res) => {
    const i = req.url === "/silent" ? 0 : 1;
    if (i === 1) res.write("begun");
    res.on("close", cancelled[i].resolve);
    started[i].resolve();
  });
  for (const [i, path] of ["/silent", "/begun"].entries()) {
    const req = http.get({ port: proxy.port, path, headers: bearer(secret), agent: false }).on("error", () => {});
    await started[i].promise;
    if (i === 1) await once(req, "response");
    req.destroy();
    await cancelled[i].promise;
  }
  assert.deepEqual(proxy.ended.map(({ broken, status }) => [broken, status]), [[true, 0], [true, 200]]);
  assert.deepEqual(proxy.lines.slice(1), []);
});

// What the app does not read waits at the upstream, and not in kman's memory.
test("an app that reads slowly holds its upstream back, and gets every byte", async (t) => {
  const total = 96 << 20;
  const chunk = Buffer.alloc(64 << 10, "x");
  for (const sized of [false, true]) {
    let sent = 0;
    const { proxy, secret } = await behind(t, async (req, res) => {
      if (req.url === "/quick") return void res.end("quick");
      if (sized) res.writeHead(200, { "Content-Length": total });
      for (; sent < total; sent += chunk.length) if (!res.write(chunk)) await once(res, "drain");
      res.end();
    });
    const slow = await proxy.begin({ headers: bearer(secret) });
    slow.pause();
    // Others are served meanwhile. Nothing moves once every buffer on the way is full.
    for (let before = -1; before !== sent; ) {
      before = sent;
      for (let i = 0; i < 20; i++) assert.equal((await proxy.send({ path: "/quick", headers: bearer(secret) })).body, "quick");
    }
    assert.ok(sent > 0 && sent < 32 << 20, `the upstream sent ${sent} bytes to an app that read none`);
    let got = 0;
    for await (const part of slow) got += (part as Buffer).length;
    assert.equal(got, total);
  }
});

test("requests sent on one connection without waiting are answered in order", async (t) => {
  const first = Promise.withResolvers<void>();
  const { proxy, secret } = await behind(t, async (req, res) => {
    if (req.url === "/1") await first.promise;
    res.write(`<${req.url}>`, () => {
      if (req.url === "/2") first.resolve(); // so that it was answered before the first
      if (req.url === "/3") res.destroy();
    });
    if (req.url !== "/3") res.end("done");
  });
  const get = (path: string) => `GET ${path} HTTP/1.1\r\nHost: kman\r\nAuthorization: Bearer ${secret}\r\n\r\n`;
  const socket = await proxy.dial(t, get("/1") + get("/2") + get("/3"));
  await once(socket, "close");
  const [, one, two, three] = socket.text().split(/HTTP\/1.1 200 OK\r\n/);
  assert.match(one, /<\/1>[^]*done\r\n0\r\n\r\n$/);
  assert.match(two, /<\/2>[^]*done\r\n0\r\n\r\n$/);
  assert.doesNotMatch(three ?? "", /0\r\n\r\n$/); // it broke off
});

test("requests that wait for an earlier answer end when their app goes", async (t) => {
  const closed = Promise.withResolvers<void>();
  const begun = Promise.withResolvers<void>();
  let open = 0;
  const { proxy, secret } = await behind(t, (_req, res) => {
    if (++open === 2) begun.resolve();
    res.write("begun");
    res.on("close", () => --open === 0 && closed.resolve());
  });
  const get = `GET / HTTP/1.1\r\nHost: kman\r\nAuthorization: Bearer ${secret}\r\n\r\n`;
  const socket = await proxy.dial(t, get + get);
  await begun.promise;
  socket.destroy();
  await closed.promise;
  assert.equal(proxy.ended.length, 2);
});

test("connections to an upstream are used again", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  for (let i = 0; i < 5; i++) assert.equal((await proxy.send({ headers: bearer(secret) })).status, 200);
  assert.equal(mock.connections, 1);
});

test("a connection the upstream closes as kman uses it again costs a harmless request nothing", async (t) => {
  // An upstream that answers the first request of a connection, and hangs up on the second.
  let connections = 0;
  const server = net.createServer((socket) => {
    connections++;
    let requests = 0;
    socket.on("error", () => {}).on("data", () => (++requests === 1 ? socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok") : socket.destroy()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const proxy = await Proxy.open(t);
  const { key, secret } = aKey();
  proxy.publish(anUpstream({ port: (server.address() as net.AddressInfo).port }), key);
  const status = async (method: string, headers = {}) => (await proxy.send({ method, headers: { ...bearer(secret), ...headers } })).status;
  assert.deepEqual([await status("GET"), await status("GET"), await status("POST", { "Idempotency-Key": "1" })], [200, 200, 200]);
  assert.equal(connections, 3);
  assert.equal(await status("POST"), 502, "a request that may have run was sent again");
});

test("a redirect off the upstream is blocked, whatever its status, and one within it stays on kman", async (t) => {
  let [status, location] = [302, "https://elsewhere.example/x"];
  const { proxy, mock, secret } = await behind(t, (_req, res) => void res.writeHead(status, { Location: location }).end("moved"));
  for (status of [300, 301, 302, 303, 307, 308]) {
    const answer = await proxy.send({ headers: bearer(secret) });
    wantRefusal(answer, 502, "upstream_unavailable");
    assert.equal(answer.headers.location, undefined);
    assert.ok(!answer.body.includes("elsewhere"));
  }
  assert.equal(mock.got.length, 6);
  location = `http://127.0.0.1:${mock.upstream.port}/v1/other?a=1`;
  const answer = await proxy.send({ headers: bearer(secret) });
  assert.deepEqual([answer.status, answer.headers.location, mock.got.length], [308, "/v1/other?a=1", 7]);
  status = 201; // which names what was made, and redirects nowhere
  assert.equal((await proxy.send({ headers: bearer(secret) })).headers.location, location);
});

test("an upstream that is down is an error that gives nothing away", async (t) => {
  const { proxy, mock, secret, key } = await behind(t);
  const gone = net.createServer().listen(0, "127.0.0.1");
  await once(gone, "listening");
  const { port } = gone.address() as net.AddressInfo;
  await new Promise((resolve) => gone.close(resolve));
  proxy.publish({ ...mock.upstream, port }, key);
  const sent = { method: "POST", path: "/v1/things?sekret=in-the-query", headers: bearer(secret), body: "the-request-body" };
  const answer = await proxy.send(sent);
  wantRefusal(answer, 502, "upstream_unavailable");
  assert.deepEqual(proxy.lines.slice(1), [`level=WARN msg="the upstream is unavailable" key=${key.id} upstream=mock err="dial tcp 127.0.0.1:${port}: connect: connection refused"`]);
  for (const leak of ["in-the-query", secret, credential, "the-request-body"]) assert.ok(!answer.body.includes(leak));
});

test("a credential that is missing, or would split the request's headers, goes nowhere", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  proxy.credentials.put("cr_test", new Uint8Array(Buffer.from("sk-first-line\r\nX-Injected: yes")));
  wantRefusal(await proxy.send({ headers: bearer(secret) }), 502, "upstream_unavailable");
  proxy.credentials.delete("cr_test");
  wantRefusal(await proxy.send({ headers: bearer(secret) }), 502, "upstream_unavailable");
  assert.equal(mock.got.length, 0);
  assert.ok(!proxy.lines.join().includes("sk-first-line"));
});

test("a metered request asks for its usage, which is read as the answer passes", async (t) => {
  const usage = '{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}';
  const { proxy, mock, secret, key } = await behind(t, (_req, res) => void res.writeHead(200, { "Content-Type": "text/event-stream" }).end(`data: ${usage}\n\ndata: [DONE]\n\n`));
  proxy.publish({ ...mock.upstream, profile: "openai", injectUsage: true }, key);
  await proxy.send({ method: "POST", path: "/v1/chat/completions", headers: { ...bearer(secret), "Accept-Encoding": "gzip" }, body: '{"model":"m","stream":true}' });
  assert.equal(mock.only.body, '{"model":"m","stream":true,"stream_options":{"include_usage":true}}');
  assert.deepEqual(mock.only.headers["accept-encoding"], ["identity"]);
  const { inputTokens, outputTokens } = proxy.ended[0].usage!.usage();
  assert.deepEqual([Number(inputTokens), Number(outputTokens)], [10, 5]);
});

test("a fault of kman's own ends its request, and no other", async (t) => {
  const hold = Promise.withResolvers<void>();
  const { proxy, secret } = await behind(
    t,
    async (_req, res) => {
      res.write("a");
      await hold.promise;
      res.end("b");
    },
    { emit: ({ target }) => assert.notEqual(target.path, "/bad", "out of luck") },
  );
  const [good, bad] = [await proxy.begin({ headers: bearer(secret) }), await proxy.begin({ path: "/bad", headers: bearer(secret) })];
  hold.resolve();
  await assert.rejects(read(bad), { code: "ECONNRESET" });
  assert.equal((await read(good)).body, "ab");
  assert.match(proxy.lines[1], /^level=ERROR msg="a request failed" key=\w+ err="out of luck"$/);
  assert.equal(proxy.gateway.buffered, 0);
});

test("the client's address comes from a proxy that is trusted when the request comes", async (t) => {
  const trusted: { bytes: Uint8Array; bits: number }[] = [];
  const { proxy, secret } = await behind(t, undefined, { trustedProxies: () => trusted });
  const headers = { ...bearer(secret), "X-Forwarded-For": "198.51.100.9" };
  await proxy.send({ headers });
  trusted.push({ bytes: Uint8Array.of(127, 0, 0, 1), bits: 32 });
  await proxy.send({ headers });
  assert.deepEqual(proxy.ended.map(({ address }) => address?.bytes.join(".")), ["127.0.0.1", "198.51.100.9"]);
});

test("each key goes to its own upstream, with its own credential", async (t) => {
  const [proxy, a, b] = [await Proxy.open(t), await Mock.open(t), await Mock.open(t)];
  const [ka, kb] = [aKey(), aKey({ credentialId: "cr_other" })];
  proxy.publish(a.upstream, ka.key);
  proxy.credentials.put("cr_other", new Uint8Array(Buffer.from("sk-other")));
  proxy.registry.apply({ generation: 9, reset: false, upstreams: [{ ...b.upstream, id: "up_other" }], credentials: [{ id: "cr_other", upstreamId: "up_other", name: "o", generation: 9 }], keys: [kb.key], deletedUpstreams: [], deletedCredentials: [], deletedKeys: [] });
  await Promise.all([proxy.send({ headers: bearer(ka.secret) }), proxy.send({ headers: bearer(kb.secret) })]);
  assert.deepEqual([a.only.headers["authorization"], b.only.headers["authorization"]], [[`Bearer ${credential}`], ["Bearer sk-other"]]);
});
