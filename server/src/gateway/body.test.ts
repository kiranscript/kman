// A virtual key, such as a leaked one, must not be able to hold kman's connections and memory by sending a body slowly, or
// by not finishing it.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { mock as nodeMock, test } from "node:test";
import { bearer, behind, read, until, wantRefusal } from "../../testing/gateway.ts";
import { defaultBounds, readBody, statedLength } from "./body.ts";

const MiB = 1 << 20;

// The head of a request that promises a body, and the first of it.
const begun = (key: string, promised: number, sent: number) => `POST /v1/things HTTP/1.1\r\nHost: kman\r\nAuthorization: Bearer ${key}\r\nContent-Length: ${promised}\r\n\r\n${"a".repeat(sent)}`;

test("a body over the limit is refused and never forwarded, and one at the limit goes on whole", async (t) => {
  const { proxy, mock, secret } = await behind(t, undefined, { bounds: { maxBody: 100_000 } });
  for (const framing of [{ "Content-Length": 100_001 }, { "Transfer-Encoding": "chunked" }]) {
    const answer = await proxy.send({ method: "POST", headers: { ...bearer(secret), ...framing }, body: "x".repeat(100_001) });
    wantRefusal(answer, 413, "request_too_large");
    assert.equal(answer.headers.connection, "close");
  }
  assert.equal(mock.got.length, 0);
  for (const framing of [{ "Content-Length": 100_000 }, { "Transfer-Encoding": "chunked" }]) {
    const body = Array.from({ length: 10_000 }, (_, i) => String(i).padStart(10, "0")).join("");
    assert.equal((await proxy.send({ method: "POST", headers: { ...bearer(secret), ...framing }, body })).status, 200);
    const got = mock.got.pop()!;
    assert.ok(got.body === body);
    assert.deepEqual([got.headers["content-length"], got.headers["transfer-encoding"]], [["100000"], undefined]); // it is known by then
  }
  assert.equal(proxy.gateway.buffered, 0);
});

test("the limits are 32 MiB for a body, 30 s without a byte, 5 minutes, and sixteen bodies at once", () => {
  assert.deepEqual(defaultBounds, { maxBody: 32 * MiB, stallMs: 30_000, timeoutMs: 300_000, maxBuffered: 512 * MiB });
});

test("a body that arrives in pieces goes on as it was sent", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  const socket = await proxy.dial(t, begun(secret, 3 * MiB, 4));
  await until(() => proxy.send({}), () => proxy.gateway.buffered === 4);
  socket.write("b".repeat(3 * MiB - 4));
  await once(socket, "data");
  assert.match(socket.text(), /^HTTP\/1\.1 200 /);
  const got = mock.got.find(({ body }) => body !== "")!;
  assert.ok(got.body === `aaaa${"b".repeat(3 * MiB - 4)}`);
});

// Otherwise a client with no key could hold a connection by promising a body.
test("a refusal does not wait for the body it was promised, and closes the connection", async (t) => {
  const { proxy } = await behind(t);
  for (const key of ["nonsense", `kmn_AAAAAAAA_${"B".repeat(49)}`]) {
    const socket = await proxy.dial(t, begun(key, 1000, 3));
    await once(socket, "close");
    assert.match(socket.text(), /^HTTP\/1\.1 401 [^]*\r\nConnection: close\r\n[^]*"code":"invalid_key"\}\}\n$/);
  }
  assert.deepEqual(proxy.ended.map(({ body }) => body), [undefined, undefined]);
});

test("an app that asks first is told to send its body only once its key is good", async (t) => {
  const { proxy, secret } = await behind(t);
  const asks = async (key: string) => {
    let told = false;
    const req = http.request({ port: proxy.port, method: "POST", agent: false, headers: { ...bearer(key), Expect: "100-continue", "Content-Length": 2 } });
    req.on("error", () => {}).on("continue", () => {
      told = true;
      req.end("{}");
    });
    req.flushHeaders();
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    return [(await read(res)).status, told];
  };
  assert.deepEqual([await asks(secret), await asks("nonsense")], [[200, true], [401, false]]);
});

for (const [how, wait, pieces] of [["stops arriving", 30_000, 0], ["takes too long, whatever its pace", 20_000, 14]] as const) {
  test(`a body that ${how} is cut off`, async (t) => {
    const { proxy, mock, secret, key } = await behind(t);
    nodeMock.timers.enable({ apis: ["setTimeout"] });
    t.after(() => nodeMock.timers.reset());
    const socket = await proxy.dial(t, begun(secret, 1000, 3));
    await until(() => proxy.send({}), () => proxy.gateway.buffered === 3);
    for (let i = 1; i <= pieces; i++) {
      nodeMock.timers.tick(wait);
      socket.write("a");
      await until(() => proxy.send({}), () => proxy.gateway.buffered === 3 + i);
    }
    nodeMock.timers.tick(wait - 1);
    await proxy.send({});
    assert.equal(proxy.gateway.buffered, 3 + pieces);
    nodeMock.timers.tick(1);
    await once(socket, "close");
    assert.equal(socket.text(), "");
    assert.equal(mock.got.length, 0);
    assert.equal(proxy.gateway.buffered, 0);
    assert.equal(proxy.lines[1], `level=WARN msg="a request body stopped arriving, or took too long, so the connection was closed" key=${key.id}`);
  });
}

test("an app that leaves in the middle of its body is forgotten", async (t) => {
  const { proxy, mock, secret } = await behind(t);
  const socket = await proxy.dial(t, begun(secret, 1000, 3));
  await until(() => proxy.send({}), () => proxy.gateway.buffered === 3);
  socket.destroy();
  await until(() => proxy.send({}), () => proxy.gateway.buffered === 0);
  assert.ok(proxy.ended.some(({ broken }) => broken));
  assert.equal(mock.got.length, 0);
});

test("the bodies in memory are bounded across requests", async (t) => {
  const { proxy, mock, secret } = await behind(t, undefined, { bounds: { maxBuffered: 1000 } });
  const first = await proxy.dial(t, begun(secret, 800, 600));
  await until(() => proxy.send({}), () => proxy.gateway.buffered === 600);
  const over = await proxy.send({ method: "POST", headers: bearer(secret), body: "a".repeat(600) }); // which would make 1200
  wantRefusal(over, 429, "rate_limited");
  assert.equal(over.headers["retry-after"], "1");
  assert.match(over.body, /kman is holding as many request bodies as it can/);
  // The first is untouched, and when it ends, what it held is free again.
  first.write("a".repeat(200));
  await once(first, "data");
  assert.match(first.text(), /^HTTP\/1\.1 200 /);
  assert.equal((await proxy.send({ method: "POST", headers: bearer(secret), body: "a".repeat(1000) })).status, 200);
  assert.deepEqual(mock.got.map(({ body }) => body.length), [800, 1000]);
});

test("oversized Expect: 100-continue is refused without sending 100 Continue, and statedLength guards overflow", async (t) => {
  assert.equal(statedLength(undefined), -1);
  assert.equal(statedLength("not-a-number"), -1);
  assert.equal(statedLength("-5"), -1);
  assert.equal(statedLength("99999999999999999999999999"), Infinity);

  const { proxy, secret } = await behind(t, undefined, { bounds: { maxBody: 100 } });
  let continued = false;
  const req = http.request({ port: proxy.port, method: "POST", agent: false, headers: { ...bearer(secret), Expect: "100-continue", "Content-Length": 101 } });
  req.on("error", () => {}).on("continue", () => {
    continued = true;
    req.end("x".repeat(101));
  });
  req.flushHeaders();
  const [res] = (await once(req, "response")) as [http.IncomingMessage];
  const answer = await read(res);
  wantRefusal(answer, 413, "request_too_large");
  assert.equal(continued, false);
});

test("body buffer allocation never preallocates from untrusted Content-Length or exceeds maxBody", async () => {
  const { PassThrough } = await import("node:stream");
  const req = new PassThrough() as unknown as http.IncomingMessage;
  const bounds = { maxBody: 256, stallMs: 5000, timeoutMs: 5000, maxBuffered: 1024 };
  const reading = readBody(req, 200, bounds, () => true);
  (req as unknown as InstanceType<typeof PassThrough>).write(Buffer.alloc(1, 0x61));
  (req as unknown as InstanceType<typeof PassThrough>).end();
  const got = await reading;
  assert.ok(Buffer.isBuffer(got));
  assert.equal(got.length, 1);
  assert.ok(got.buffer.byteLength <= 2, `backing store grew to ${got.buffer.byteLength} bytes for 1 byte read`);

  // Chunked body growing past half of maxBody stays clamped to maxBody.
  const chunked = new PassThrough() as unknown as http.IncomingMessage;
  const readingChunked = readBody(chunked, -1, bounds, () => true);
  for (let i = 0; i < 4; i++) (chunked as unknown as InstanceType<typeof PassThrough>).write(Buffer.alloc(64, 0x62));
  (chunked as unknown as InstanceType<typeof PassThrough>).end();
  const gotChunked = await readingChunked;
  assert.ok(Buffer.isBuffer(gotChunked));
  assert.equal(gotChunked.length, 256);
  assert.ok(gotChunked.buffer.byteLength <= bounds.maxBody, `backing store ${gotChunked.buffer.byteLength} exceeded maxBody ${bounds.maxBody}`);
});
