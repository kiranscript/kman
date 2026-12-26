// A gateway on a real listener, in front of upstreams that a test makes.
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { TestContext } from "node:test";
import { Gateway, type GatewayOptions } from "../src/gateway/gateway.ts";
import type { Exchange } from "../src/gateway/exchange.ts";
import { Registry, type Change, type Key, type Upstream } from "../src/registry/registry.ts";
import { Limiter } from "../src/limiter/limiter.ts";
import { Meter } from "../src/meter/meter.ts";
import { Prices, tableOf } from "../src/pricing/table.ts";
import { Listener, type ListenerOptions } from "../src/run/listeners.ts";
import { textLogger } from "../src/token/log.ts";
import { mint, newKeyId } from "../src/token/token.ts";
import { Credentials } from "../src/vault/credentials.ts";

export const credential = "sk-real-credential-0123456789";
export const t0 = Date.UTC(2026, 10, 6, 12);

// An input token costs 1 microdollar and an output token 2, with at most 1000 of them out.
const priced = { mode: "chat", input: 1_000_000, output: 2_000_000, max_output: 1000 };
const prices = tableOf({ schema: 1, generated_at: "2026-11-06T00:00:00Z", global: { m: priced, "m-2": priced } });

export function anUpstream(changes: Partial<Upstream> = {}): Upstream {
  return {
    id: "up_test", name: "mock", preset: "", presetVersion: 0, profile: "generic", host: "127.0.0.1", port: 1, tls: false, serverName: "", paths: ["* /**"],
    injectUsage: false, auth: { style: "header", header: "Authorization: Bearer {key}", basicUsername: "" }, sdkEnv: "", sdkBasePath: "", priceMultiplierPPM: 1_000_000, generation: 1,
    ...changes,
  };
}

// A working virtual key on the test's credential, and its secret.
export function aKey(changes: Partial<Key> = {}): { key: Key; secret: string } {
  const minted = mint("virtual key", changes.id ?? newKeyId());
  const key: Key = {
    id: minted.id, name: "app", credentialId: "cr_test", status: "active", secrets: [{ hash: minted.hash, validUntil: 0 }], retired: [],
    expiresAt: t0 + 3_600_000, policy: "{}", policyVersion: 1, generation: 1,
    ...changes,
  };
  return { key, secret: minted.reveal() };
}

export const bearer = (secret: string) => ({ Authorization: `Bearer ${secret}` });

export type Answer = { status: number; headers: http.IncomingHttpHeaders; raw: string[]; body: string; trailers: NodeJS.Dict<string> };

export async function read(res: http.IncomingMessage): Promise<Answer> {
  let body = "";
  for await (const chunk of res.setEncoding("utf8")) body += chunk as string;
  return { status: res.statusCode!, headers: res.headers, raw: res.rawHeaders, body, trailers: res.trailers };
}

export type Sent = { method?: string; path?: string; headers?: http.OutgoingHttpHeaders | string[]; body?: string | Buffer };

export class Proxy {
  readonly registry = new Registry();
  readonly credentials = new Credentials();
  readonly ended: Readonly<Exchange>[] = [];
  readonly lines: string[] = [];
  readonly prices = new Prices(prices);
  readonly meter = new Meter({ prices: this.prices, monotonic: () => this.now });
  now = t0;
  lookups = 0;
  port = 0;
  gateway!: Gateway;
  #listener!: Listener;
  #generation = 0;

  static async open(t: TestContext, options: Partial<GatewayOptions> = {}, listening: Partial<ListenerOptions> = {}): Promise<Proxy> {
    const proxy = new Proxy();
    const log = textLogger((line) => proxy.lines.push(line.replace(/^time=\S+ /, "").trimEnd()), () => 0);
    const lookup = (id: string) => {
      proxy.lookups++;
      return proxy.registry.lookup(id);
    };
    const limiter = new Limiter({ now: () => proxy.now, invalidPerMinute: 10_000 }); // tests make requests with no key as they wait
    proxy.credentials.put("cr_test", new Uint8Array(Buffer.from(credential)));
    proxy.gateway = new Gateway({ lookup, credentials: proxy.credentials, now: () => proxy.now, log, trust: { ca: [] }, emit: (x) => proxy.ended.push(x), limiter, meter: proxy.meter, ...options });
    proxy.#listener = await Listener.open({ name: "proxy", address: "127.0.0.1:0", tls: { cert_file: "", key_file: "" }, handler: proxy.gateway.handler, asksForBodies: true, log, failed: assert.fail, ...listening });
    proxy.port = proxy.#listener.port;
    t.after(async () => {
      await proxy.#listener.close(0);
      proxy.gateway.close();
    });
    return proxy;
  }

  publish(upstream: Upstream, ...keys: Key[]): void {
    const generation = ++this.#generation;
    const change: Change = {
      generation, reset: false, upstreams: [upstream], credentials: [{ id: "cr_test", upstreamId: upstream.id, name: "main", generation }], keys,
      deletedUpstreams: [], deletedCredentials: [], deletedKeys: [],
    };
    this.registry.apply(change);
  }

  // Sends a request and returns once its answer has begun.
  async begin({ method = "GET", path = "/v1/things", headers = {}, body }: Sent, agent: http.Agent | false = false): Promise<http.IncomingMessage> {
    const req = http.request({ host: "127.0.0.1", port: this.port, method, path, headers, agent });
    req.end(body);
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    req.on("error", () => {});
    return res;
  }

  async send(sent: Sent, agent?: http.Agent): Promise<Answer> {
    return read(await this.begin(sent, agent));
  }

  // A connection by hand, for what an HTTP client would not send.
  async dial(t: TestContext, text: string): Promise<net.Socket & { text: () => string }> {
    const socket = net.connect(this.port, "127.0.0.1");
    t.after(() => socket.destroy());
    let got = "";
    socket.setEncoding("latin1").on("data", (chunk: string) => (got += chunk)).on("error", () => {});
    await once(socket, "connect");
    socket.write(text, "latin1");
    return Object.assign(socket, { text: () => got });
  }
}

export type Seen = { method: string; url: string; headers: Record<string, string[]>; body: string };

export type Answering = (req: http.IncomingMessage, res: http.ServerResponse & { req: http.IncomingMessage }) => void | Promise<void>;

// An upstream that remembers what it gets, and answers with ok unless a test says otherwise.
export class Mock {
  readonly got: Seen[] = [];
  upstream: Upstream = anUpstream();
  connections = 0;

  static async open(t: TestContext, answer: Answering = ok, tls?: https.ServerOptions): Promise<Mock> {
    const mock = new Mock();
    const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
      let body = "";
      for await (const chunk of req.setEncoding("latin1")) body += chunk as string;
      mock.got.push({ method: req.method!, url: req.url!, headers: req.headersDistinct as Record<string, string[]>, body });
      await answer(req, res);
    };
    const contained: http.RequestListener = (req, res) => void handler(req, res).catch(() => {}); // an app that left
    const server = tls ? https.createServer(tls, contained) : http.createServer(contained);
    server.on(tls ? "secureConnection" : "connection", () => mock.connections++);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close().closeAllConnections());
    mock.upstream = anUpstream({ port: (server.address() as net.AddressInfo).port, tls: tls !== undefined });
    return mock;
  }

  get only(): Seen {
    assert.equal(this.got.length, 1, `the upstream got ${this.got.length} requests`);
    return this.got[0];
  }
}

const ok: http.RequestListener = (_req, res) => void res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');

// A gateway with one working key, in front of an upstream that answers this way.
export async function behind(t: TestContext, answer?: Answering, options?: Partial<GatewayOptions>): Promise<{ proxy: Proxy; mock: Mock; secret: string; key: Key }> {
  const [proxy, mock] = await Promise.all([Proxy.open(t, options), Mock.open(t, answer)]);
  const { key, secret } = aKey();
  proxy.publish(mock.upstream, key);
  return { proxy, mock, secret, key };
}

// Checks that an answer is the error SPEC §6 gives for this code.
export function wantRefusal(answer: Answer, status: number, code: string): void {
  assert.deepEqual([answer.status, answer.headers["x-kman-error"], answer.headers["content-type"]], [status, code, "application/json"], answer.body);
  const { error } = JSON.parse(answer.body) as { error: Record<string, string> };
  assert.deepEqual(Object.keys(error), ["message", "type", "param", "code"]);
  assert.equal(error.code, code);
}

// Makes requests until something has happened, which is how a test waits without a clock.
export async function until(request: () => Promise<unknown>, happened: () => boolean, most = 1000): Promise<void> {
  for (let i = 0; !happened(); i++) {
    assert.ok(i < most, `after ${i} requests it has not happened: ${happened.toString()}`);
    await request();
  }
}

// The same with no request, for what is on its way already.
export const soon = (happened: () => boolean): Promise<void> => until(() => new Promise((resolve) => setImmediate(resolve)), happened, 200_000);
