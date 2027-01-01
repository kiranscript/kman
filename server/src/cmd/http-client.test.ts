import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { openHTTPStream } from "./http-client.ts";

async function serve(t: TestContext, handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function readText(stream: Awaited<ReturnType<typeof openHTTPStream>>): Promise<string> {
  try {
    let body = "";
    stream.res.setEncoding("utf8");
    for await (const chunk of stream.res) body += chunk;
    return body;
  } finally {
    stream.close();
  }
}

test("openHTTPStream follows redirects and enforces maxRedirects", async (t) => {
  const base = await serve(t, (req, res) => {
    if (req.url === "/start") {
      res.writeHead(302, { Location: "/ok" }).end();
      return;
    }
    if (req.url?.startsWith("/loop")) {
      res.writeHead(302, { Location: "/loop" }).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" }).end("hello");
  });

  const ok = await openHTTPStream(`${base}/start`, { proxy: "none", allowHTTP: true, allowDowngrade: true, timeoutMs: 2000 });
  assert.equal(ok.status, 200);
  assert.equal(await readText(ok), "hello");

  await assert.rejects(
    openHTTPStream(`${base}/loop`, { proxy: "none", allowHTTP: true, allowDowngrade: true, timeoutMs: 2000, maxRedirects: 3 }),
    /stopped after 3 redirects/,
  );
});

test("openHTTPStream rejects disallowed schemes, aborts, and mid-body timeouts", async (t) => {
  const base = await serve(t, (req, res) => {
    if (req.url === "/ftp") {
      res.writeHead(302, { Location: "ftp://example.com/file" }).end();
      return;
    }
    if (req.url === "/stall") {
      res.writeHead(200);
      res.write("part");
      return;
    }
    res.writeHead(200).end("ok");
  });

  await assert.rejects(
    openHTTPStream(`${base}/ok`, { proxy: "none", allowHTTP: false, timeoutMs: 2000 }),
    /unsupported URL scheme http:/,
  );
  await assert.rejects(
    openHTTPStream(`${base}/ftp`, { proxy: "none", allowHTTP: true, timeoutMs: 2000 }),
    /redirected to unsupported scheme ftp:/,
  );

  const ac = new AbortController();
  ac.abort(new Error("stop now"));
  await assert.rejects(
    openHTTPStream(`${base}/ok`, { proxy: "none", allowHTTP: true, timeoutMs: 2000, signal: ac.signal }),
    /stop now/,
  );

  const stalled = await openHTTPStream(`${base}/stall`, { proxy: "none", allowHTTP: true, timeoutMs: 100 });
  await assert.rejects(readText(stalled), /no answer within 0\.1 seconds/);
});

test("openHTTPStream honors proxy mode for loopback vs always", async (t) => {
  let proxied = 0;
  const proxy = await serve(t, (_req, res) => {
    proxied++;
    res.writeHead(200).end("via-proxy");
  });
  const target = await serve(t, (_req, res) => {
    res.writeHead(200).end("direct");
  });
  const env = { HTTP_PROXY: proxy };

  const bypassed = await openHTTPStream(target, { env, proxy: "non-loopback", allowHTTP: true, timeoutMs: 2000 });
  assert.equal(await readText(bypassed), "direct");
  assert.equal(proxied, 0);

  const forced = await openHTTPStream(target, { env, proxy: "always", allowHTTP: true, timeoutMs: 2000 });
  assert.equal(await readText(forced), "via-proxy");
  assert.equal(proxied, 1);

  const none = await openHTTPStream(target, { env, proxy: "none", allowHTTP: true, timeoutMs: 2000 });
  assert.equal(await readText(none), "direct");
  assert.equal(proxied, 1);
});
