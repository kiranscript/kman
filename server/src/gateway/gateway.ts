// The proxy listener's handler: the request pipeline of SPEC §2, which is authenticate, policy, limit, reserve, forward,
// settle and emit, along with header stripping, redirect blocking and a bounded body buffer.
//
// It runs on the gateway thread and reads the registry's snapshot from memory. It never imports admin (ADR 0006).
import type http from "node:http";
import type https from "node:https";
import type http2 from "node:http2";
import type net from "node:net";
import type { Limiter } from "../limiter/limiter.ts";
import type { Meter } from "../meter/meter.ts";
import { evaluateOrigin } from "../policy/evaluate.ts";
import { unknownPlace, type GeoIP } from "../policy/geoip.ts";
import { profileOf } from "../profiles/profile.ts";
import type { Address, Network } from "../token/address.ts";
import { cutOff, http2Response } from "../token/http.ts";
import type { Logger } from "../token/log.ts";
import { errorText } from "../token/text.ts";
import type { Credentials } from "../vault/credentials.ts";
import { authenticate, type Lookup } from "./authenticate.ts";
import { defaultBounds, nothing, readBody, statedLength, type Bounds } from "./body.ts";
import { clientAddress } from "./client-address.ts";
import { errorBody, statusOf, type Refusal } from "./errors.ts";
import type { Exchange } from "./exchange.ts";
import { first, outboundHeaders, readHeaders, returnedHeaders } from "./headers.ts";
import { policyRefusal, reserve } from "./judge.ts";
import { keepOnKman } from "./redirect.ts";
import { decodedPath, escapePath, targetOf } from "./target.ts";
import { hostHeader, Upstreams } from "./upstreams.ts";

export type GatewayOptions = {
  lookup: Lookup; // the registry's; never asked about a key whose checksum is wrong
  credentials: Pick<Credentials, "get">;
  now: () => number; // Unix milliseconds
  limiter: Limiter;
  meter: Meter;
  log: Logger; // never given a secret, a query string or a body
  trustedProxies?: () => readonly Network[]; // read for each request, so that a change applies at once
  geoip?: () => Pick<GeoIP, "hasCountries" | "lookup"> | undefined; // the databases, if there are any; read like the proxies
  bounds?: Partial<Bounds>;
  trust?: https.AgentOptions; // whom to trust as an upstream, in place of the system's certificates
  emit?: (x: Readonly<Exchange>) => void; // told of every request once it is over, however it ended
};

type Stage = (x: Exchange) => Refusal | undefined | Promise<Refusal | undefined>;

// How long a refused app that was still sending may take to read why.
const lingerMs = 500;

// The largest chunk of a response that is copied to go out as one piece with its framing.
const copiedBytes = 16 << 10;

const tooManyInvalid: Refusal = { code: "rate_limited", retryAfterMs: 60_000, message: "Too many invalid virtual keys have come from this address. Try again in a minute." };
const nowhere: Address = { bytes: new Uint8Array(0), zone: "" }; // what a connection with no address counts as

export class Gateway {
  readonly #options: GatewayOptions;
  readonly #bounds: Bounds;
  readonly #upstreams: Upstreams;
  #buffered = 0; // bytes of request bodies held now
  readonly #live = new Set<Exchange>(); // the requests that are not over
  // The body is read only once a request has a good key and may come from where it does, and before policy, which reads
  // the model from it.
  readonly #pipeline: Stage[] = [
    (x) => this.#authenticate(x),
    (x) => this.#origin(x),
    (x) => this.#buffer(x),
    (x) => this.#policy(x),
    (x) => this.#limit(x),
    (x) => this.#reserve(x),
    (x) => this.#forward(x),
  ];

  constructor(options: GatewayOptions) {
    this.#options = options;
    this.#bounds = { ...defaultBounds, ...options.bounds };
    this.#upstreams = new Upstreams(options.trust);
  }

  get buffered(): number {
    return this.#buffered;
  }

  // Ends the requests that are still in flight, which charges them, and closes the connections to upstreams.
  close(): void {
    for (const x of this.#live) this.#cut(x);
    this.#upstreams.close();
  }

  readonly handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const headers = readHeaders(req.rawHeaders);
    const x: Exchange = {
      req, res, headers, target: targetOf(req.url ?? ""), start: this.#options.now(),
      address: clientAddress(req.socket.remoteAddress, headers["x-forwarded-for"], this.#options.trustedProxies?.() ?? []),
      geo: unknownPlace, keyId: "", unproven: undefined, use: undefined, route: undefined, body: undefined, held: 0, model: "", reservation: undefined, charge: undefined, out: undefined, status: 0,
      usage: undefined, reported: undefined, responseBytes: 0, refused: undefined, broken: false, over: false,
    };
    this.#live.add(x);
    res.on("close", () => this.#gone(x));
    this.#run(x).catch((err: unknown) => this.#fail(x, err));
  };

  async #run(x: Exchange): Promise<void> {
    for (const stage of this.#pipeline) {
      const result = stage(x);
      const refusal = result instanceof Promise ? await result : result;
      if (x.over) return;
      if (refusal) return this.#refuse(x, refusal);
    }
  }

  // An address that has presented too many invalid keys in the last minute is refused before its key is read, so it can't
  // guess at the speed of the server, and a good key from it waits too. A key that is revoked, expired or disabled was
  // presented by someone who holds its secret, and isn't counted.
  #authenticate(x: Exchange): Refusal | undefined {
    const { limiter, lookup } = this.#options;
    if (!limiter.mayPresentKeys(x.address ?? nowhere)) return tooManyInvalid;
    const { keyId, unproven, use, route, refusal } = authenticate(x.headers, lookup, x.start);
    x.keyId = keyId;
    x.unproven = unproven;
    x.use = use;
    x.route = route;
    if (route) return undefined;
    if (refusal.code === "invalid_key") limiter.recordInvalid(x.address ?? nowhere);
    return refusal;
  }

  // Holds a request to its key's address locks, before its body is read. A country lock that kman can't check is refused:
  // with no database, which is logged, since the operator has something to fix, or with none that has the address.
  #origin(x: Exchange): Refusal | undefined {
    const { compiled, id } = x.route!.key;
    if (!compiled.addressLocked) return undefined;
    if (compiled.countryLocked) {
      if (this.#options.geoip?.()?.hasCountries) this.#place(x);
      else this.#options.log.error("a key is locked to countries and kman has no GeoIP database, so it refuses the key's requests: configure GeoIP in Dashboard Settings -> GeoIP (or set geoip in kman.yaml)", { key: id });
    }
    return evaluateOrigin({ address: x.address, country: x.geo.country }, compiled) === "allow" ? undefined : { code: "address_not_allowed" };
  }

  // Looks up where a request came from, once. One that names no key is not placed: its event belongs to none, and a flood
  // of made-up keys must stay cheap.
  #place(x: Exchange): void {
    if (x.geo === unknownPlace && (x.keyId !== "" || x.unproven)) x.geo = this.#options.geoip?.()?.lookup(x.address) ?? unknownPlace;
  }

  async #buffer(x: Exchange): Promise<Refusal | undefined> {
    if (!hasBody(x)) {
      x.body = nothing;
      return undefined;
    }
    const stated = statedLength(x.req.headers["content-length"]);
    if (stated > this.#bounds.maxBody) return { code: "request_too_large" };
    if (/^100-continue$/i.test(first(x.headers["expect"]))) x.res.writeContinue();
    const read = await readBody(x.req, stated, this.#bounds, (bytes) => {
      x.held += bytes;
      return (this.#buffered += bytes) <= this.#bounds.maxBuffered;
    });
    if (Buffer.isBuffer(read)) x.body = read;
    else if (typeof read === "object") return read;
    else {
      if (read === "too slow") this.#options.log.warn("a request body stopped arriving, or took too long, so the connection was closed", { key: x.keyId });
      this.#cut(x);
    }
    return undefined;
  }

  #policy({ req, route, target, body }: Exchange): Refusal | undefined {
    const { key } = route!;
    const refusal = policyRefusal({ method: req.method!, path: target.path, body: body! }, route!);
    if (refusal && key.compiled.error) this.#options.log.error("a key's policy cannot be read, so it allows nothing", { key: key.id, err: key.compiled.error });
    return refusal;
  }

  #limit({ route }: Exchange): Refusal | undefined {
    const { id, compiled } = route!.key;
    const answer = this.#options.limiter.allow(id, compiled.rpm);
    return answer.allowed ? undefined : { code: "rate_limited", retryAfterMs: answer.retryAfter };
  }

  // Takes a reservation against the key's spend before anything is forwarded, or refuses the request.
  #reserve(x: Exchange): Refusal | undefined {
    const { model, reservation, refusal } = reserve(this.#options.meter, this.#options.now(), x.body!, x.route!, decodedPath(x.target.path));
    x.model = model;
    x.reservation = reservation;
    return refusal;
  }

  // Sends the request to the upstream with the credential in place of the key, and starts to pass the answer back.
  async #forward(x: Exchange): Promise<Refusal | undefined> {
    const { req, target } = x;
    const { credential, upstream } = x.route!;
    // TRACE would echo the credential to the app, and CONNECT and OPTIONS * have no path to forward.
    if (!/^[A-Z]+$/.test(req.method!) || req.method === "TRACE" || req.method === "CONNECT" || !target.path.startsWith("/")) return { code: "path_not_allowed" };
    const { log } = this.#options;
    const named = { key: x.keyId, upstream: upstream.name };
    const secret = this.#options.credentials.get(credential.id);
    if (!secret) {
      log.error("the vault does not hold a credential", { credential: credential.id, key: x.keyId });
      return { code: "upstream_unavailable" };
    }
    const profile = profileOf(upstream.profile);
    const headers: http.OutgoingHttpHeaders = outboundHeaders(x.headers);
    const body = profile.prepare(headers, decodedPath(target.path), x.body!, upstream.injectUsage);
    if (body.length > 0 || ["POST", "PUT", "PATCH"].includes(req.method!)) headers["content-length"] = body.length;
    headers["host"] = hostHeader(upstream);
    profile.authorize(headers, upstream.auth, Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength));

    let response: http.IncomingMessage;
    try {
      response = await this.#ask(x, { method: req.method!, path: escapePath(target.path) + target.query, headers }, body);
    } catch (err) {
      if (!x.over) log.warn("the upstream is unavailable", { ...named, err: reason(err) });
      return { code: "upstream_unavailable" };
    }
    if (x.over) return undefined;
    let rawHeaders: readonly string[] = response.rawHeaders;
    if (response.statusCode! >= 300 && response.statusCode! <= 399) {
      const locations: string[] = [];
      for (let i = 0; i < rawHeaders.length; i += 2) {
        if (rawHeaders[i].toLowerCase() === "location") locations.push(rawHeaders[i + 1]);
      }
      if (locations.length > 0) {
        const targets = new Set<string>();
        for (const value of locations) {
          if (value.trim() === "") continue;
          const here = keepOnKman(value, upstream);
          if (here === undefined) {
            response.destroy();
            log.warn("blocked a redirect off the upstream", { ...named, status: response.statusCode });
            return { code: "upstream_unavailable", message: "The upstream answered with a redirect to somewhere else, which kman does not follow." };
          }
          targets.add(here);
        }
        if (targets.size > 1) {
          response.destroy();
          log.warn("blocked a redirect off the upstream", { ...named, status: response.statusCode });
          return { code: "upstream_unavailable", message: "The upstream answered with a redirect to somewhere else, which kman does not follow." };
        }
        if (targets.size === 1) {
          const [here] = targets;
          const kept: string[] = [];
          let wrote = false;
          for (let i = 0; i < rawHeaders.length; i += 2) {
            if (rawHeaders[i].toLowerCase() === "location") {
              if (!wrote) {
                kept.push(rawHeaders[i], here);
                wrote = true;
              }
            } else {
              kept.push(rawHeaders[i], rawHeaders[i + 1]);
            }
          }
          rawHeaders = kept;
        }
      }
    }
    x.status = response.statusCode!;
    x.usage = profile.usageReader(response.headers);
    this.#respond(x, response, rawHeaders);
    return undefined;
  }

  // Resolves with the head of the upstream's answer. An upstream may close a connection just as kman uses it again. Then
  // a request that does no harm twice is sent on another.
  #ask(x: Exchange, options: Parameters<Upstreams["request"]>[1], body: Buffer): Promise<http.IncomingMessage> {
    const again = ["GET", "HEAD", "OPTIONS"].includes(options.method) || "idempotency-key" in options.headers || "x-idempotency-key" in options.headers;
    return new Promise((resolve, reject) => {
      const send = () => {
        const out = (x.out = this.#upstreams.request(x.route!.upstream, options));
        out.on("response", resolve);
        out.on("error", (err: NodeJS.ErrnoException) => {
          if (!again || !out.reusedSocket || err.code !== "ECONNRESET" || x.over) return reject(err);
          try {
            send();
          } catch (failure) {
            reject(new Error(errorText(failure), { cause: failure }));
          }
        });
        out.end(body);
      };
      send();
    });
  }

  // Passes the upstream's response to the app as it arrives, so that a stream stays a stream, reading usage on the way.
  #respond(x: Exchange, response: http.IncomingMessage, rawHeaders: readonly string[]): void {
    const { req, res } = x;
    // The app has the whole response once its last byte is out, or its head when no body follows, and may send its next
    // request that instant. What this one holds is given back before that, or the app could be refused for a cap or a
    // budget it has not reached.
    let left = response.headers["content-length"] === undefined ? -1 : Number(response.headers["content-length"]);
    if (req.method === "HEAD" || x.status === 204 || x.status === 304 || left === 0) {
      this.#release(x);
      left = -1;
    }
    named(res, x.status);
    res.writeHead(x.status, returnedHeaders(rawHeaders, response.headers.connection));
    const http1 = !http2Response(res);
    if (http1) res.write(nothing); // sends the head now, and its bytes as they came, which flushHeaders does not
    const framed = http1 && res.chunkedEncoding;
    const resume = () => response.resume();
    response.on(
      "data",
      this.#contained(x, (chunk: Buffer) => {
        if (chunk.length === 0) return;
        x.responseBytes += chunk.length;
        x.usage?.feed(chunk);
        if (left >= 0 && (left -= chunk.length) === 0) this.#release(x);
        // There is no socket while an earlier answer on the connection is unfinished. Once there is, every chunk goes to
        // it: what is written to res waits for the end of the tick, and would come after what is not.
        const socket = framed ? res.socket : null;
        if (socket ? writeChunk(socket, chunk) : res.write(chunk)) return;
        response.pause(); // until the app has read some
        (socket ?? res).once("drain", resume);
      }),
    );
    response.on(
      "end",
      this.#contained(x, () => {
        if (!response.complete) return;
        if (response.rawTrailers.length > 0) {
          const trailers = returnedHeaders(response.rawTrailers, response.headers.connection);
          if (trailers.length > 0) res.addTrailers(readHeaders(trailers));
        }
        this.#finish(x);
        res.end();
      }),
    );
    let failure: Error | undefined;
    response.on("error", (err) => (failure = err));
    response.on("close", () => {
      if (x.over) return;
      this.#options.log.warn("the upstream broke off a response", { key: x.keyId, upstream: x.route!.upstream.name, err: reason(failure) });
      this.#cut(x);
    });
  }

  #refuse(x: Exchange, { code, message, retryAfterMs }: Refusal): void {
    const { req, res } = x;
    x.refused = code;
    this.#finish(x);
    const body = errorBody(code, message);
    const headers: http.OutgoingHttpHeaders = { "Content-Type": "application/json", "X-Kman-Error": code, "Content-Length": body.length };
    if (retryAfterMs !== undefined) headers["Retry-After"] = Math.ceil(retryAfterMs / 1000);
    const shown = req.method === "HEAD" ? nothing : body;
    named(res, statusOf(code));
    const unread = x.body === undefined && hasBody(x);
    if (!unread || http2Response(res)) {
      res.writeHead(statusOf(code), headers).end(shown); // in HTTP/2 this ends the stream, whatever the app still sends
      return;
    }
    // What is left of the body is not read: a client with no key could hold the connection by promising one. It closes a
    // moment after the answer, because closing with bytes unread makes the client's system drop what it has not read yet.
    res.writeHead(statusOf(code), { ...headers, Connection: "close" });
    res.write(shown);
    const close = setTimeout(() => res.end(), lingerMs);
    res.once("close", () => clearTimeout(close));
  }

  // The app has gone: no one is left to answer, and the upstream need not go on.
  #gone(x: Exchange): void {
    if (x.over) return;
    x.broken = true;
    this.#finish(x);
    x.out?.destroy();
  }

  #cut(x: Exchange): void {
    x.broken = true;
    this.#finish(x);
    x.out?.destroy();
    cutOff(x.res);
  }

  // Gives back what the request holds: its share of the body budget, and its reservation, for which it is charged.
  #release(x: Exchange): void {
    this.#buffered -= x.held;
    x.held = 0;
    x.reported ??= x.usage?.usage();
    if (!x.reservation || x.charge) return;
    const free = profileOf(x.route!.upstream.profile).free(decodedPath(x.target.path));
    x.charge = this.#options.meter.settle(this.#options.now(), x.reservation, { status: x.status, usage: x.reported, broken: x.broken, free });
  }

  // Runs once for each request, however it ends.
  #finish(x: Exchange): void {
    if (x.over) return;
    x.over = true;
    this.#live.delete(x);
    this.#release(x);
    if (!this.#options.emit) return;
    this.#place(x); // now, and not while the app waits, unless a lock had to know
    this.#options.emit(x);
  }

  // A fault of kman's own ends the request it happened in, and no other.
  #fail(x: Exchange, err: unknown): void {
    this.#options.log.error("a request failed", { key: x.keyId, err: err as Error });
    this.#cut(x);
  }

  #contained<Args extends unknown[]>(x: Exchange, step: (...args: Args) => void): (...args: Args) => void {
    return (...args) => {
      try {
        if (!x.over) step(...args);
      } catch (err) {
        this.#fail(x, err);
      }
    };
  }
}

// Node and Go have different words for one status that kman gives. HTTP/2 has no words.
function named(res: http.ServerResponse, status: number): void {
  if (status === 413 && !http2Response(res)) res.statusMessage = "Request Entity Too Large";
}

function hasBody({ req }: Exchange): boolean {
  if (req.httpVersionMajor === 2) return !(req as unknown as http2.Http2ServerRequest).stream.endAfterHeaders;
  return req.headers["transfer-encoding"] !== undefined || statedLength(req.headers["content-length"]) > 0;
}

// Writes a chunk of a chunked response. As one piece it is a fraction of the work it is for Node, which writes its size,
// bytes and end separately, and most of a stream is small chunks.
function writeChunk(socket: net.Socket, chunk: Buffer): boolean {
  const size = chunk.length.toString(16);
  if (chunk.length > copiedBytes) {
    socket.cork();
    socket.write(`${size}\r\n`, "latin1");
    socket.write(chunk);
    const more = socket.write("\r\n", "latin1");
    socket.uncork();
    return more;
  }
  const framed = Buffer.allocUnsafe(size.length + chunk.length + 4);
  let at = framed.write(size, "latin1");
  framed[at++] = 13;
  framed[at++] = 10;
  at += chunk.copy(framed, at);
  framed[at++] = 13;
  framed[at] = 10;
  return socket.write(framed);
}

// Why an upstream could not be reached. A name with several addresses fails with one error for each.
function reason(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length > 0) return reason(err.errors[0]);
  return errorText(err).replace(/; if the root CA is installed locally.*$/s, ""); // Node's advice is about Node
}
