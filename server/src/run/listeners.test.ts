import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { selfSigned } from "../../testing/cert.ts";
import { tempDir, write } from "../../testing/files.ts";
import { answer, liftBodyTimeout } from "../token/http.ts";
import { textLogger } from "../token/log.ts";
import { Listener, openOnLoopbackPair, type Handler, type ListenerOptions } from "./listeners.ts";

const windows = process.platform === "win32";
const noTLS = { cert_file: "", key_file: "" };
const hello: Handler = (_req, res) => void res.end("hello");

function options(changes: Partial<ListenerOptions> = {}): ListenerOptions & { lines: string[] } {
  const lines: string[] = [];
  const log = textLogger((line) => lines.push(line.replace(/^time=\S+ /, "").trimEnd()), () => 0);
  return { name: "admin", address: "127.0.0.1:0", tls: noTLS, handler: hello, log, failed: assert.fail, lines, ...changes };
}

async function open(t: TestContext, changes: Partial<ListenerOptions> = {}): Promise<Listener & { lines: string[] }> {
  const o = options(changes);
  const listener = await Listener.open(o);
  t.after(() => listener.close(0));
  return Object.assign(listener, { lines: o.lines });
}

type Answer = { status: number; body: string };
const read = async (request: http.ClientRequest): Promise<Answer> => {
  const [res] = (await once(request, "response")) as [http.IncomingMessage];
  let body = "";
  for await (const chunk of res.setEncoding("utf8")) body += chunk;
  return { status: res.statusCode!, body };
};
const get = (address: http.RequestOptions) => read(http.get({ agent: false, ...address }));

// Sends text on a connection, and returns all that comes back until the other side closes it.
async function raw(port: number, text: string): Promise<string> {
  const socket = net.connect(port, "127.0.0.1");
  let got = "";
  socket.setEncoding("utf8").on("data", (s) => (got += s));
  socket.on("error", () => {});
  socket.write(text);
  await new Promise((resolve) => socket.once("close", resolve));
  return got;
}

test("an address that is taken, or is not this machine's, is refused as Go refuses it", { skip: windows && "Windows words it otherwise" }, async (t) => {
  const { port } = await open(t);
  const address = `127.0.0.1:${port}`;
  await assert.rejects(Listener.open(options({ name: "proxy", address })), { message: `proxy listener on ${address}: listen tcp ${address}: bind: address already in use` });
  await assert.rejects(Listener.open(options({ address: "192.0.2.1:1" })), { message: "admin listener on 192.0.2.1:1: listen tcp 192.0.2.1:1: bind: cannot assign requested address" });
});

test("a listener says where it is, and serves", async (t) => {
  const { port, lines } = await open(t, { name: "proxy", address: "localhost:0" });
  assert.deepEqual(lines, [`level=INFO msg="proxy listening" addr=127.0.0.1:${port} tls=false`]);
  assert.deepEqual(await get({ port }), { status: 200, body: "hello" });
});

test("a listener knows the URL that this host reaches it at", async (t) => {
  const cases: [address: string, tls: typeof noTLS, url: string][] = [
    ["127.0.0.1:0", noTLS, "http://127.0.0.1"],
    ["localhost:0", selfSigned(tempDir(t)), "https://localhost"],
    ["0.0.0.0:0", noTLS, "http://127.0.0.1"],
  ];
  for (const [address, tls, url] of cases) {
    const listener = await open(t, { address, tls });
    assert.equal(listener.url, `${url}:${listener.port}`);
  }
});

test("a socket is private, replaces one left behind, and never another file", { skip: windows && "Unix socket permissions are POSIX" }, async (t) => {
  const umask = process.umask(0o077);
  t.after(() => process.umask(umask));
  const socketPath = path.join(tempDir(t), "admin.sock");
  const first = await Listener.open(options({ address: `unix:${socketPath}` }));
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);
  // As a kman that was killed leaves it: closing the listener removes the socket where it was made.
  fs.renameSync(socketPath, `${socketPath}.kept`);
  await first.close(0);
  fs.renameSync(`${socketPath}.kept`, socketPath);
  const { lines, port } = await open(t, { address: `unix:${socketPath}` });
  assert.deepEqual([lines, port], [[`level=INFO msg="admin listening" addr=unix:${socketPath} tls=false`], 0]);
  assert.equal((await get({ socketPath })).body, "hello");
  const file = write(tempDir(t), "notes", "mine");
  await assert.rejects(Listener.open(options({ address: `unix:${file}` })), { message: `admin listener on unix:${file}: ${file} exists and is not a socket` });
  assert.equal(fs.readFileSync(file, "utf8"), "mine");
});

test("the dashboard is on both loopback addresses, each once, on one port", async (t) => {
  for (const [address, extra] of [["127.0.0.1:0", 0], ["localhost:0", 0], ["[0:0:0:0:0:0:0:1]:0", 0], ...(process.platform === "linux" ? ([["127.0.0.2:0", 1]] as const) : [])] as const) {
    const open = await openOnLoopbackPair(options({ address }));
    t.after(() => Promise.all(open.map((listener) => listener.close(0))));
    assert.equal(open.length, 2 + extra, address);
    assert.equal(new Set(open.map(({ port }) => port)).size, 1);
    for (const host of ["127.0.0.1", "::1"]) assert.equal((await get({ host, port: open[0].port })).body, "hello");
  }
});

test("a port given for the dashboard that is taken on ::1 is refused, and nothing stays open", async (t) => {
  // A port that was free on both, so that no other program has it on 127.0.0.1.
  const [free, taken] = await openOnLoopbackPair(options({ address: "127.0.0.1:0" }));
  t.after(() => taken.close(0));
  await free.close(0);
  const { port } = free;
  await assert.rejects(openOnLoopbackPair(options({ address: `127.0.0.1:${port}` })), /^Error: admin listener on \[::1\]:/);
  (await Listener.open(options({ address: `127.0.0.1:${port}` }))).close(0).catch(assert.fail);
});

test("TLS serves HTTP/1.1 and HTTP/2 from 1.2 on", async (t) => {
  const tls = selfSigned(tempDir(t));
  const { port, lines } = await open(t, { tls, handler: (req, res) => void res.end(`${req.httpVersion} ${req.url}`) });
  assert.match(lines[0], /tls=true$/);
  const ca = fs.readFileSync(tls.cert_file);
  const one = { host: "localhost", port, ca, path: "/a", agent: false } as const;
  assert.deepEqual(await read(https.get({ ...one, maxVersion: "TLSv1.2" })), { status: 200, body: "1.1 /a" });
  await assert.rejects(read(https.get({ ...one, minVersion: "TLSv1", maxVersion: "TLSv1.1", ciphers: "DEFAULT@SECLEVEL=0" })), /protocol version/);
  const session = http2.connect(`https://localhost:${port}`, { ca });
  t.after(() => session.destroy());
  let body = "";
  for await (const chunk of session.request({ ":path": "/b" }).setEncoding("utf8")) body += chunk;
  assert.equal(body, "2.0 /b");
});

test("a certificate that can't be read says which listener it is for", async (t) => {
  const dir = tempDir(t);
  await assert.rejects(Listener.open(options({ tls: { cert_file: path.join(dir, "none"), key_file: path.join(dir, "none") } })), { message: `tls.admin: open ${path.join(dir, "none")}: no such file or directory` });
  const junk = write(dir, "junk", "junk");
  await assert.rejects(Listener.open(options({ name: "proxy", tls: { cert_file: junk, key_file: junk } })), /^Error: tls\.proxy: /);
});

test("a request that fails is answered 500 and logged, and the next one is served", async (t) => {
  const { port, lines } = await open(t, {
    handler: async (req, res) => {
      await Promise.resolve();
      if (req.url === "/bad") throw new Error("it broke");
      res.end("fine");
    },
  });
  assert.deepEqual([(await get({ port, path: "/bad" })).status, (await get({ port })).body], [500, "fine"]);
  assert.equal(lines[1], 'level=ERROR msg="a request failed" listener=admin err="it broke"');
});

test("a head that is too long or too slow, and a body that is too slow, are cut off", { timeout: 20_000 }, async (t) => {
  const handler: Handler = async (req, res) => {
    for await (const _ of req);
    res.end("read");
  };
  const { port } = await open(t, { handler, bodyTimeoutMs: 10_000 });
  const patient = await open(t, { name: "proxy", handler });
  const head = (size: number) => `GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nX-Long: ${"a".repeat(size)}\r\n\r\n`;
  const slowBody = "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nab";
  const waiting = raw(patient.port, slowBody);
  const answers = await Promise.all([raw(port, head(64 << 10)), raw(port, head(70 << 10)), raw(port, "GET / HTTP/1.1\r\nHost: x\r\n"), raw(port, slowBody)]);
  assert.deepEqual(
    answers.map((answer) => /^HTTP\/1.1 (\d+)/.exec(answer)?.[1]),
    ["200", "431", "408", "408"],
  );
  assert.equal(await Promise.race([waiting, Promise.resolve("still open")]), "still open", "the proxy listener bounds a body");
  await patient.close(0);
  await waiting;
});

test("liftBodyTimeout lets a slow body finish past bodyTimeoutMs", { timeout: 10_000 }, async (t) => {
  const handler: Handler = async (req, res) => {
    if (req.url === "/lifted") liftBodyTimeout(req);
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) body += chunk;
    res.end(body);
  };
  const { port } = await open(t, { handler, bodyTimeoutMs: 250 });
  const sendSlow = (path: string) =>
    new Promise<Answer>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method: "POST", path, agent: false }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode!, body }));
      });
      req.on("error", reject);
      req.write("ab");
      setTimeout(() => {
        if (!req.destroyed) req.end("cd");
      }, 450);
    });
  const [lifted, unlifted] = await Promise.all([sendSlow("/lifted"), sendSlow("/normal")]);
  assert.deepEqual(lifted, { status: 200, body: "abcd" });
  assert.equal(unlifted.status, 408);
});

test("closing lets a request end, and cuts off one that does not in time", async (t) => {
  const started = [Promise.withResolvers<http.ServerResponse>(), Promise.withResolvers<http.ServerResponse>()];
  const held = (i: number) => open(t, { handler: (_req, res) => started[i].resolve(res) });
  const [gentle, stuck] = [await held(0), await held(1)];
  const keepAlive = new http.Agent({ keepAlive: true });
  t.after(() => keepAlive.destroy());
  const answers = [read(http.get({ port: gentle.port, agent: keepAlive })), read(http.get({ port: stuck.port, agent: false }))];
  const [response] = await Promise.all(started.map(({ promise }) => promise));
  const closed = gentle.close(10_000);
  await assert.rejects(get({ port: gentle.port }), { code: "ECONNREFUSED" });
  response.end("done");
  assert.equal((await answers[0]).body, "done");
  assert.equal(await closed, true);
  const cut = assert.rejects(answers[1], { code: "ECONNRESET" });
  assert.equal(await stuck.close(100), false);
  await cut;
});

test("an early refusal with an unread body closes the HTTP/1.1 connection without waiting for the rest", { timeout: 10_000 }, async (t) => {
  const { port } = await open(t, {
    handler: (req, res) => {
      answer(req, res, 401, '{"error":"denied"}\n', { "Content-Type": "application/json" });
    },
    bodyTimeoutMs: 10_000,
  });
  const reply = await raw(port, "POST /admin/v1/keys HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 100000\r\n\r\npartial");
  assert.match(reply, /^HTTP\/1\.1 401 /);
  assert.match(reply, /\r\nConnection: close\r\n/i);
  assert.match(reply, /\{"error":"denied"\}\n$/);
});
