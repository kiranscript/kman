// Direct loopback tests of sender(). Intentionally uses no timers so gates/clock.ts stays satisfied.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { selfSigned } from "../../testing/cert.ts";
import { tempDir } from "../../testing/files.ts";
import { sender } from "./send.ts";

const message = { body: `{"hello":"world"}`, headers: { "Content-Type": "application/json", "User-Agent": "kman", "X-Kman-Delivery": "42" } };
const signal = () => new AbortController().signal;

async function serveHTTP(t: TestContext, handle: http.RequestListener) {
  const server = http.createServer(handle);
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close().closeAllConnections());
  return (server.address() as AddressInfo).port;
}

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await once(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("posts directly to loopback HTTP and preserves headers, path, query, status and Retry-After", async (t) => {
  let seen: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string } | undefined;
  const port = await serveHTTP(t, (req, res) => {
    let body = "";
    req.setEncoding("utf8").on("data", (chunk: string) => (body += chunk)).on("end", () => {
      seen = { method: req.method, url: req.url, headers: req.headers, body };
      res.writeHead(429, { "Retry-After": "12" }).end("slow down");
    });
  });
  const got = await sender()(`http://127.0.0.1:${port}/hooks/kman?token=TOKEN-1`, message, signal());
  assert.deepEqual(got, { status: 429, retryAfter: "12" });
  assert.deepEqual([seen?.method, seen?.url, seen?.body], ["POST", "/hooks/kman?token=TOKEN-1", message.body]);
  assert.deepEqual([seen?.headers["content-type"], seen?.headers["user-agent"], seen?.headers["x-kman-delivery"], seen?.headers.host], ["application/json", "kman", "42", `127.0.0.1:${port}`]);
});

test("posts over HTTPS with a trusted CA and refuses untrusted or wrong-host certificates without leaking the address", async (t) => {
  const dir = tempDir(t);
  const local = selfSigned(dir, "localhost");
  const other = selfSigned(tempDir(t), "other.example");
  const serveTLS = async ({ cert_file, key_file }: { cert_file: string; key_file: string }) => {
    const server = https.createServer({ cert: fs.readFileSync(cert_file), key: fs.readFileSync(key_file) }, (req, res) => {
      req.resume().on("end", () => res.writeHead(200).end("ok"));
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    t.after(() => server.close().closeAllConnections());
    return (server.address() as AddressInfo).port;
  };
  const port = await serveTLS(local);
  const ca = [fs.readFileSync(local.cert_file, "utf8")];
  assert.deepEqual(await sender(ca)(`https://localhost:${port}/hook/SECRET-TLS`, message, signal()), { status: 200, retryAfter: undefined });

  await assert.rejects(sender()(`https://localhost:${port}/hook/SECRET-TLS`, message, signal()), (err: Error) => {
    assert.ok(!err.message.includes("SECRET-TLS") && !err.message.includes("localhost") && !err.message.includes(String(port)), err.message);
    return true;
  });

  const wrongPort = await serveTLS(other);
  const wrongCA = [fs.readFileSync(other.cert_file, "utf8")];
  await assert.rejects(sender(wrongCA)(`https://localhost:${wrongPort}/hook/SECRET-HOST`, message, signal()), { message: "its certificate is for another host" });
});

test("refuses redirects and ignores proxy environment variables", async (t) => {
  let stolen = 0;
  let proxied = 0;
  const target = await serveHTTP(t, (req, res) => {
    req.resume().on("end", () => {
      if (req.url === "/redir") res.writeHead(302, { Location: `http://127.0.0.1:${stolenPort}/stolen` }).end();
      else res.writeHead(200).end("direct");
    });
  });
  const stolenPort = await serveHTTP(t, (req, res) => {
    stolen++;
    req.resume().on("end", () => res.writeHead(200).end("stolen"));
  });
  const proxyPort = await serveHTTP(t, (req, res) => {
    proxied++;
    req.resume().on("end", () => res.writeHead(200).end("proxied"));
  });

  const saved = Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY"].map((name) => [name, process.env[name]]));
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const proxyURL = `http://127.0.0.1:${proxyPort}`;
  for (const name of Object.keys(saved)) process.env[name] = proxyURL;

  const send = sender();
  assert.deepEqual(await send(`http://127.0.0.1:${target}/direct`, message, signal()), { status: 200, retryAfter: undefined });
  assert.deepEqual(await send(`http://127.0.0.1:${target}/redir`, message, signal()), { status: 302, retryAfter: undefined });
  assert.deepEqual([stolen, proxied], [0, 0]);
});

test("handles unreachable ports, bad URLs, aborted signals and 101 upgrades without leaking the address", async (t) => {
  const send = sender();
  await assert.rejects(send("not a url SECRET", message, signal()), { message: "its address is not usable" });

  const dead = await closedPort();
  await assert.rejects(send(`http://127.0.0.1:${dead}/hook/SECRET-DEAD`, message, signal()), (err: Error) => {
    assert.ok(err.message.includes("dial:") && !err.message.includes("SECRET-DEAD") && !err.message.includes(String(dead)), err.message);
    return true;
  });

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(send(`http://127.0.0.1:${dead}/hook/SECRET-ABORT`, message, aborted.signal), (err: Error) => {
    assert.ok(!err.message.includes("SECRET-ABORT") && !err.message.includes(String(dead)), err.message);
    return true;
  });

  const upgradeServer = http.createServer((req) => {
    req.socket.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
  });
  await once(upgradeServer.listen(0, "127.0.0.1"), "listening");
  t.after(() => upgradeServer.close().closeAllConnections());
  const upgradePort = (upgradeServer.address() as AddressInfo).port;
  assert.deepEqual(await send(`http://127.0.0.1:${upgradePort}/upgrade`, message, signal()), { status: 101, retryAfter: undefined });
});
