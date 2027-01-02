// The listeners of both threads: TCP or a Unix socket, plain or with TLS, which offers HTTP/2 as well.
import { once } from "node:events";
import dns from "node:dns/promises";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import type net from "node:net";
import type { Duplex } from "node:stream";
import { hasTLS, unixPrefix, type ListenerTLS } from "../cmd/config.ts";
import { isLoopbackHost, joinHostPort, splitHostPort } from "../cmd/hostport.ts";
import { cutOff, setBodyTimeoutLifter } from "../token/http.ts";
import type { Logger } from "../token/log.ts";
import { formatAddress, parseAddress, plain } from "../token/address.ts";
import { errorCode, errorText } from "../token/text.ts";

export type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>;

export type ListenerOptions = {
  name: string;
  address: string; // host:port, or unix:<path>
  tls: ListenerTLS;
  handler: Handler;
  asksForBodies?: boolean; // the handler itself tells an app that waits for it (Expect: 100-continue) to send its body
  bodyTimeoutMs?: number; // how long a whole request may take to arrive; without it only its head has a limit
  log: Logger;
  failed: (err: Error) => void; // called when it stops listening by itself
};

const headTimeoutMs = 10_000;
const idleTimeoutMs = 2 * 60_000;
const maxHeadBytes = (64 << 10) + 4096; // what Go reads before it refuses a head over 64 KiB
const maxHeaders = maxHeadBytes / 4; // as many as fit: Node would leave out those past a number of its own
const maxStreams = 250; // on one HTTP/2 connection
const backlog = 4096;

export class Listener {
  readonly name: string;
  readonly port: number; // 0 for a Unix socket
  readonly bound: string; // the host:port it got, empty for a Unix socket
  readonly url: string; // where this host reaches it, empty for a Unix socket
  readonly #server: http.Server | http2.Http2SecureServer;
  readonly #sockets: Set<net.Socket>;

  private constructor({ name, address, tls }: ListenerOptions, server: http.Server | http2.Http2SecureServer, sockets: Set<net.Socket>) {
    const bound = server.address() as net.AddressInfo | string;
    this.name = name;
    this.bound = typeof bound === "string" ? "" : joinHostPort(bound.address, bound.port);
    [this.port, this.url] = typeof bound === "string" ? [0, ""] : [bound.port, `${hasTLS(tls) ? "https" : "http"}://${joinHostPort(localHost(address, bound.address), bound.port)}`];
    this.#server = server;
    this.#sockets = sockets;
  }

  static async open(options: ListenerOptions): Promise<Listener> {
    const { name, address, tls, log, failed } = options;
    const server = makeServer(options);
    const sockets = new Set<net.Socket>();
    server.on("connection", (socket: net.Socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    try {
      if (address.startsWith(unixPrefix)) await bindSocket(server, address.slice(unixPrefix.length));
      else {
        const [host, port] = splitHostPort(address);
        await bind(server, { host: await resolve(host), port: Number(port), backlog });
      }
    } catch (err) {
      server.close();
      throw new Error(`${name} listener on ${address}: ${errorText(err)}`, { cause: err });
    }
    server.on("error", (err) => failed(new Error(`${name} listener: ${errorText(err)}`, { cause: err })));
    if (server instanceof http.Server) server.maxHeadersCount = maxHeaders;
    const listener = new Listener(options, server, sockets);
    log.info(`${name} listening`, { addr: listener.bound || address, tls: hasTLS(tls) });
    return listener;
  }

  // Stops taking connections, lets the requests in flight end, and cuts off what is left after graceMs. Returns
  // whether they all ended by themselves.
  async close(graceMs: number): Promise<boolean> {
    let inTime = true;
    const closed = new Promise((resolve) => this.#server.close(resolve));
    // A kept-alive connection is idle once its last answer is sent, which is when it can go.
    const idle = setInterval(() => "closeIdleConnections" in this.#server && this.#server.closeIdleConnections(), 50);
    const end = setTimeout(() => {
      inTime = false;
      for (const socket of this.#sockets) socket.destroy();
    }, graceMs);
    await closed;
    clearInterval(idle);
    clearTimeout(end);
    return inTime;
  }
}

// The configured host, whose name a certificate may hold, or this host when it stands for every interface.
function localHost(configured: string, bound: string): string {
  const [host] = splitHostPort(configured);
  const address = parseAddress(host);
  const everywhere = host === "" || (address && plain(address).every((byte) => byte === 0));
  if (!everywhere) return host;
  return bound.includes(":") ? "::1" : "127.0.0.1";
}

function makeServer({ name, tls, handler, asksForBodies, bodyTimeoutMs = 0, log }: ListenerOptions): http.Server | http2.Http2SecureServer {
  const options = {
    headersTimeout: headTimeoutMs,
    requestTimeout: 0,
    connectionsCheckingInterval: 1000,
    keepAliveTimeout: idleTimeoutMs,
    maxHeaderSize: maxHeadBytes,
  };
  // What goes wrong in one request ends that request, and nothing else.
  const contained: Handler = async (req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    let clearBodyTimer: (() => void) | undefined;
    if (bodyTimeoutMs > 0 && !req.complete) {
      const timer = setTimeout(() => {
        clearBodyTimer = undefined;
        if (res.headersSent) cutOff(res);
        else if (req.httpVersionMajor === 2) {
          res.writeHead(408);
          res.end();
          cutOff(res);
        } else {
          res.shouldKeepAlive = false;
          res.writeHead(408, { Connection: "close", "Content-Length": 0 });
          res.end(() => req.socket?.destroySoon());
        }
      }, bodyTimeoutMs);
      timer.unref();
      clearBodyTimer = () => clearTimeout(timer);
      setBodyTimeoutLifter(req, clearBodyTimer);
      req.once("end", clearBodyTimer);
      req.once("close", clearBodyTimer);
      res.once("close", clearBodyTimer);
    }
    try {
      await handler(req, res);
    } catch (err) {
      log.error("a request failed", { listener: name, err: err as Error });
      if (res.headersSent) cutOff(res);
      else res.writeHead(500).end();
    } finally {
      if (req.complete || res.closed || !res.shouldKeepAlive) clearBodyTimer?.();
    }
  };
  // node:http2 keeps to node:http's interface.
  const answer = (req: unknown, res: unknown) => void contained(req as http.IncomingMessage, res as http.ServerResponse);
  const server = hasTLS(tls) ? secureServer(name, tls, options, log) : http.createServer(options);
  server.on("request", answer);
  if (asksForBodies) server.on("checkContinue", answer);
  // A CONNECT is a request like any other, for the handler to refuse. In HTTP/1.1, Node hands over the bare connection.
  server.on("connect", (req: http.IncomingMessage, to: Duplex | http.ServerResponse) => {
    if (req.httpVersionMajor === 2) return answer(req, to);
    const [socket, res] = [to as net.Socket, new http.ServerResponse(req)];
    res.shouldKeepAlive = false;
    res.assignSocket(socket);
    res.on("finish", () => socket.end());
    answer(req, res);
  });
  return server;
}

function secureServer(name: string, tls: ListenerTLS, options: http.ServerOptions, log: Logger): http2.Http2SecureServer {
  let server: http2.Http2SecureServer;
  try {
    const [cert, key] = [fs.readFileSync(tls.cert_file), fs.readFileSync(tls.key_file)];
    const settings = { maxConcurrentStreams: maxStreams, maxHeaderListSize: maxHeadBytes };
    server = http2.createSecureServer({ ...options, allowHTTP1: true, minVersion: "TLSv1.2", handshakeTimeout: headTimeoutMs, maxHeaderListPairs: maxHeaders, settings, cert, key });
  } catch (err) {
    throw new Error(`tls.${name}: ${errorText(err)}`, { cause: err });
  }
  server.on("session", (session) => session.setTimeout(idleTimeoutMs, () => session.close())); // which lets its streams end
  server.on("sessionError", () => {}); // the session is over, and its requests have seen it
  server.on("tlsClientError", (err) => log.warn("http: TLS handshake error", { listener: name, err }));
  return server;
}

async function bind(server: net.Server, options: net.ListenOptions): Promise<void> {
  server.listen(options);
  try {
    await once(server, "listening");
  } catch (err) {
    const where = options.path ?? joinHostPort(options.host ?? "", options.port ?? 0);
    const reason = errorText(Object.assign(err as Error, { syscall: "bind", path: undefined }));
    throw new Error(`listen ${options.path ? "unix" : "tcp"} ${where}: ${reason.replace(/^bind /, "bind: ")}`, { cause: err });
  }
}

// The address to bind for a host, as Go picks it: a name's IPv4 address first, and none for every interface.
async function resolve(host: string): Promise<string | undefined> {
  if (host === "") return undefined;
  const address = parseAddress(host);
  if (address) return address.zone === "" ? formatAddress(plain(address)) : host;
  return (await dns.lookup(host, { order: "ipv4first" })).address;
}

// Binds a socket that only this user can connect to. One left behind by a kman that did not stop cleanly is replaced;
// any other file is not. kman serve sets a umask, so the socket is private from the start.
async function bindSocket(server: net.Server, path: string): Promise<void> {
  const there = fs.lstatSync(path, { throwIfNoEntry: false });
  if (there && !there.isSocket()) throw new Error(`${path} exists and is not a socket`);
  if (there) fs.unlinkSync(path);
  await bind(server, { path, backlog });
  fs.chmodSync(path, 0o600);
}

// Opens a listener the browser uses. localhost may mean 127.0.0.1 or ::1 there, so a loopback one is opened on both,
// on the same port: when the system chose the port and it is taken on the second address, on another.
export async function openOnLoopbackPair(options: ListenerOptions): Promise<Listener[]> {
  const [, asked] = splitHostPort(options.address);
  for (let attempts = asked === "0" ? 10 : 1; ; attempts--) {
    try {
      return await openPair(options);
    } catch (err) {
      if (attempts <= 1 || errorCode((err as Error).cause) !== "EADDRINUSE") throw err;
    }
  }
}

async function openPair(options: ListenerOptions): Promise<Listener[]> {
  let [host, port] = splitHostPort(options.address);
  const hosts = isLoopbackHost(host) ? ["127.0.0.1", "::1"] : [host];
  const address = parseAddress(host);
  // By address, not by spelling: 0:0:0:0:0:0:0:1 is ::1.
  if (hosts.length === 2 && address && !hosts.includes(formatAddress(plain(address)))) hosts.push(host);
  const open: Listener[] = [];
  for (host of hosts) {
    try {
      const listener = await Listener.open({ ...options, address: joinHostPort(host, port) });
      open.push(listener);
      port = String(listener.port);
    } catch (err) {
      const noIPv6 = ["EADDRNOTAVAIL", "EAFNOSUPPORT", "EPROTONOSUPPORT"].includes(errorCode((err as Error).cause) ?? "");
      if (host === "::1" && noIPv6) continue;
      await Promise.all(open.map((listener) => listener.close(0)));
      throw err;
    }
  }
  return open;
}
