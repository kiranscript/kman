// TLS on either side: to upstreams, and from apps, where it brings HTTP/2.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http2 from "node:http2";
import { mock as nodeMock, test, type TestContext } from "node:test";
import tls from "node:tls";
import { selfSigned } from "../../testing/cert.ts";
import { tempDir } from "../../testing/files.ts";
import { aKey, bearer, credential, Mock, Proxy, until, wantRefusal } from "../../testing/gateway.ts";


function certificate(t: TestContext, name?: string) {
  const files = selfSigned(tempDir(t), name);
  return { files, cert: fs.readFileSync(files.cert_file, "utf8"), key: fs.readFileSync(files.key_file) };
}

test("an upstream over TLS is reached when its certificate is trusted and names it", async (t) => {
  const files = certificate(t, "api.internal");
  const mock = await Mock.open(t, (req, res) => void res.writeHead(302, { Location: `https://${req.headers.host}/v1/other` }).end(), files);
  const [trusting, strict] = [await Proxy.open(t, { trust: { ca: files.cert } }), await Proxy.open(t)];
  const { key, secret } = aKey();
  const status = async (proxy: Proxy, host: string, serverName = "") => {
    proxy.publish({ ...mock.upstream, host, serverName }, key);
    const answer = await proxy.send({ headers: bearer(secret) });
    if (answer.status !== 302) wantRefusal(answer, 502, "upstream_unavailable");
    else assert.equal(answer.headers.location, "/v1/other");
    return answer.status;
  };
  // The certificate names api.internal, 127.0.0.1 and ::1.
  assert.equal(await status(trusting, "127.0.0.1"), 302);
  assert.equal(await status(trusting, "127.0.0.1", "api.internal"), 302);
  assert.equal(await status(trusting, "localhost", "127.0.0.1"), 302);
  assert.deepEqual(mock.got.splice(0).map(({ headers }) => [headers["host"][0].split(":")[0], headers["authorization"][0]]), ["127.0.0.1", "api.internal", "127.0.0.1"].map((host) => [host, `Bearer ${credential}`]));
  // None of these gets as far as a request, not even over a connection that is open under another name.
  assert.equal(await status(trusting, "localhost"), 502);
  assert.equal(await status(trusting, "127.0.0.1", "wrong.example"), 502);
  assert.equal(await status(trusting, "127.0.0.1", "192.0.2.1"), 502);
  assert.equal(await status(strict, "127.0.0.1"), 502);
  assert.equal(mock.got.length, 0);
  assert.match(strict.lines[1], /err="self-signed certificate"$/);
});

// A gateway that apps reach over HTTP/2, and one session with it.
async function overHTTP2(t: TestContext, answer?: Parameters<typeof Mock.open>[1], options?: Parameters<typeof Proxy.open>[1]) {
  const { files, cert } = certificate(t);
  const [proxy, mock] = [await Proxy.open(t, options, { tls: files }), await Mock.open(t, answer)];
  const { key, secret } = aKey();
  proxy.publish(mock.upstream, key);
  const session = http2.connect(`https://localhost:${proxy.port}`, { ca: cert });
  t.after(() => session.destroy());
  const open = (headers: http2.OutgoingHttpHeaders, options?: http2.ClientSessionRequestOptions) => session.request({ ":path": "/v1/things", authorization: `Bearer ${secret}`, ...headers }, options);
  const read = async (stream: http2.ClientHttp2Stream) => {
    const got = once(stream, "response") as Promise<[http2.IncomingHttpHeaders]>;
    let body = "";
    for await (const chunk of stream.setEncoding("utf8")) body += chunk as string;
    return { headers: (await got)[0], body };
  };
  return { proxy, mock, secret, open, read, session };
}

test("HTTP/2 from an app passes through, with its headers put right", async (t) => {
  const { mock, open, read } = await overHTTP2(t, (_req, res) => {
    res.writeHead(200, ["Set-Cookie", "a=1", "Set-Cookie", "b=2", "Keep-Alive", "timeout=5", "Trailer", "X-Checksum"]);
    res.write("one ");
    res.addTrailers({ "X-Checksum": "abc" });
    res.end("two");
  });
  const stream = open({ ":method": "POST", cookie: ["a=1", "b=2"], "x-forwarded-for": "10.0.0.1", "x-kept": "1" });
  let trailers: http2.IncomingHttpHeaders = {};
  stream.on("trailers", (got) => (trailers = got));
  stream.end("body");
  const { headers, body } = await read(stream);
  assert.deepEqual([headers[":status"], headers["set-cookie"], headers["keep-alive"], body, trailers["x-checksum"]], [200, ["a=1", "b=2"], undefined, "one two", "abc"]);
  const { host: _host, connection: _connection, ...rest } = mock.only.headers;
  assert.deepEqual([mock.only.method, mock.only.url, mock.only.body, { ...rest }], ["POST", "/v1/things", "body", { authorization: [`Bearer ${credential}`], "content-length": ["4"], cookie: ["a=1; b=2"], "x-kept": ["1"] }]);
});

test("in HTTP/2 a refusal, a break and a fault end their stream, and no other", async (t) => {
  const hold = Promise.withResolvers<void>();
  const { proxy, open, read } = await overHTTP2(t, async (req, res) => {
    res.write("begun", () => req.url === "/breaks" && res.destroy());
    if (req.url === "/breaks") return;
    await hold.promise;
    res.end(" and done");
  });
  const fine = read(open({ ":path": "/fine" }));
  const refused = open({ ":method": "POST", authorization: "Bearer nonsense" }); // its body is never finished
  refused.write("a");
  const { headers, body } = await read(refused);
  assert.deepEqual([headers[":status"], headers["x-kman-error"], JSON.parse(body).error.code], [401, "invalid_key", "invalid_key"]);
  await assert.rejects(read(open({ ":path": "/breaks" })), { code: "ERR_HTTP2_STREAM_ERROR" });
  const left = open({ ":path": "/leaves" });
  await once(left, "response");
  left.close(http2.constants.NGHTTP2_CANCEL);
  await once(left, "close");
  await until(() => read(open({ authorization: "none" })), () => proxy.ended.filter(({ broken }) => broken).length === 2);
  hold.resolve();
  assert.equal((await fine).body, "begun and done");
});

function frame(type: number, flags: number, stream: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(9);
  head.writeUIntBE(payload.length, 0, 3);
  head.writeUIntBE((type << 8) | flags, 3, 2);
  head.writeUInt32BE(stream, 5);
  return Buffer.concat([head, payload]);
}

test("in HTTP/2 a body is bounded for each stream", async (t) => {
  t.after(() => nodeMock.timers.reset()); // before the listener closes, which waits by one
  const { proxy, mock, secret, open, read } = await overHTTP2(t, undefined, { bounds: { maxBody: 1000 } });
  const over = open({ ":method": "POST" });
  over.on("error", () => {}).write("a".repeat(1001));
  assert.equal((await read(over)).headers[":status"], 413);

  nodeMock.timers.enable({ apis: ["setTimeout"] });
  const other = () => read(open({ authorization: "none" }));
  const slow = open({ ":method": "POST" });
  slow.write("abc");
  await until(other, () => proxy.gateway.buffered === 3);
  nodeMock.timers.tick(30_000);
  await assert.rejects(once(slow, "response"), { code: "ERR_HTTP2_STREAM_ERROR" });
  assert.equal((await read(open({}))).body, '{"ok":true}'); // the connection lives on

  // An app that gives up in the middle of a body has not sent a shorter one. It is written by hand, because Node's client
  // ends the body before it cancels.
  const app = tls.connect({ port: proxy.port, host: "127.0.0.1", ALPNProtocols: ["h2"], rejectUnauthorized: false });
  t.after(() => app.destroy());
  await once(app, "secureConnect");
  const [settings, head, data, reset] = [4, 1, 0, 3];
  const field = (name: string, value: string) => Buffer.concat([Buffer.from([0, name.length]), Buffer.from(name), Buffer.from([value.length]), Buffer.from(value)]);
  const request = Buffer.concat([field(":method", "POST"), field(":scheme", "https"), field(":path", "/v1/things"), field(":authority", "kman"), field("authorization", `Bearer ${secret}`)]);
  app.write("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
  app.write(Buffer.concat([frame(settings, 0, 0), frame(head, 4, 1, request), frame(data, 0, 1, Buffer.from("abc"))]));
  await until(other, () => proxy.gateway.buffered === 3);
  app.write(frame(reset, 0, 1, Buffer.from([0, 0, 0, http2.constants.NGHTTP2_CANCEL])));
  await until(other, () => proxy.gateway.buffered === 0);
  assert.deepEqual(mock.got.map(({ method }) => method), ["GET"]);
});

test("in HTTP/2 an app that reads slowly holds back its own stream only", async (t) => {
  const total = 32 << 20;
  const chunk = Buffer.alloc(64 << 10, "x");
  let sent = 0;
  const { open, read } = await overHTTP2(t, async (req, res) => {
    if (req.url === "/quick") return void res.end("quick");
    for (; sent < total; sent += chunk.length) if (!res.write(chunk)) await once(res, "drain");
    res.end();
  });
  const slow = open({});
  await once(slow, "response");
  for (let before = -1; before !== sent; ) {
    before = sent;
    for (let i = 0; i < 20; i++) assert.equal((await read(open({ ":path": "/quick" }))).body, "quick");
  }
  assert.ok(sent > 0 && sent < 16 << 20, `the upstream sent ${sent} bytes to an app that read none`);
  let got = 0;
  for await (const part of slow) got += (part as Buffer).length;
  assert.equal(got, total);
});

test("HTTP/2 rejects lowercase and unsafe methods even on wildcard upstreams", async (t) => {
  const { mock, open, read } = await overHTTP2(t);
  for (const method of ["trace", "TRACE", "connect", "get", "post", "head"]) {
    const { headers } = await read(open({ ":method": method, ":path": "/v1/things" }, { endStream: true }));
    assert.deepEqual([headers[":status"], headers["x-kman-error"]], [403, "path_not_allowed"], method);
  }
  assert.equal(mock.got.length, 0);
});
