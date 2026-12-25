// The gateway thread: the proxy listener, the snapshot, reservations and live credentials. No database work.
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import crypto from "node:crypto";
import type { Worker } from "node:worker_threads";
import { ask, isFree, meters, usageReader, type UsageReader } from "./usage.ts";
import { Meter, type Increment, type Reservation } from "./meter.ts";
import { warm, type WarmUpstream } from "./warm.ts";
import { Prices, type PriceData } from "./pricing.ts";
import { looksLikeKey, make, parse, withoutBearer } from "./token.ts";
import type { Event, Key, ToControl, ToGateway, Upstream } from "./types.ts";

const MEANING: Record<string, [number, string, string]> = {
  invalid_key: [401, "authentication_error", "This is not a valid kman virtual key."],
  key_expired: [401, "authentication_error", "This virtual key has expired."],
  key_revoked: [401, "authentication_error", "This virtual key has been revoked."],
  key_disabled: [403, "permission_error", "This virtual key is disabled."],
  path_not_allowed: [403, "permission_error", "This virtual key may not use this method and path."],
  model_not_allowed: [403, "permission_error", "This virtual key may not use this model."],
  unmetered_request: [403, "permission_error", "This virtual key may send only requests kman can meter."],
  unknown_model_price: [403, "permission_error", "kman has no price for this model."],
  spend_cap_reached: [403, "permission_error", "This request would take the virtual key over its spend cap."],
  request_too_large: [413, "invalid_request_error", "The request body is over kman's limit."],
  upstream_unavailable: [502, "api_error", "kman could not get an answer from the upstream."],
  store_unavailable: [503, "api_error", "kman cannot record spend for this key right now."],
};
const DROPPED = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer",
  "transfer-encoding", "upgrade", "expect", "authorization", "api-key", "x-api-key", "x-goog-api-key", "forwarded", "via", "x-forwarded-for",
  "x-forwarded-host", "x-forwarded-port", "x-forwarded-proto", "x-forwarded-server", "x-real-ip", "host", "content-length", "accept-encoding"]);
const DROPPED_BACK = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);
const MAX_BODY = 32 << 20, MAX_QUEUED = 50_000;

interface Route { key: Key; upstream: Upstream | undefined; credential: Buffer | undefined; daily: bigint; monthly: bigint; models: Set<string> | null; paths: RegExp[]; strict: boolean }
interface Exchange {
  req: http.IncomingMessage; res: http.ServerResponse; route: Route | null; keyId: string; body: Buffer; start: number; at: number;
  model: string; reservation: Reservation | null; usage: UsageReader | null; status: number; refused: string; respBytes: number; ended: boolean;
}

/** One rule, "[METHOD] /a/*\/b/**", as a pattern without backtracking: segments only. */
function pathPattern(rule: string): RegExp {
  const at = rule.indexOf("/");
  const method = rule.slice(0, at).trim();
  const segs = rule.slice(at + 1).split("/").map((s) => (s === "**" ? "[^ ]+" : s === "*" ? "[^/ ]*" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  return new RegExp(`^${method === "" || method === "*" ? "[A-Z]+" : method} /${segs.join("/")}$`);
}

export function startGateway(o: { port: Worker; prices: PriceData; host: string; listen: number; warmMs: number; onListening: (port: number) => void }) {
  const send = (m: ToControl) => o.port.postMessage(m);
  const prices = new Prices(o.prices), meter = new Meter(prices);
  let routes = new Map<string, Route>();
  const upstreams = new Map<string, Upstream>(), credentials = new Map<string, Buffer>();
  const patterns = new Map<string, RegExp[]>();
  // One context for every connection: building one means loading every system certificate, which took half the thread's time.
  const secureContext = tls.createSecureContext({ ca: tls.getCACertificates("system"), minVersion: "TLSv1.2" });
  const agent = { keepAlive: true, maxFreeSockets: 1024, timeout: 0, noDelay: true };
  const plain = new http.Agent(agent), secure = new https.Agent({ ...agent, secureContext, rejectUnauthorized: true }); // said here, or NODE_TLS_REJECT_UNAUTHORIZED=0 in the environment would turn the check off
  let connections = 0;
  const connect = secure.createConnection.bind(secure);
  secure.createConnection = ((...a: Parameters<typeof connect>) => { connections++; return connect(...a); }) as typeof connect;
  let queued: Event[] = [], dropped = 0, requests = 0, inFlight = 0, chunks = 0;

  const routeOf = (key: Key): Route => {
    const upstream = upstreams.get(key.upstreamId), p = key.policy;
    let paths = upstream && patterns.get(upstream.id);
    if (upstream && !paths) patterns.set(upstream.id, (paths = upstream.paths.map(pathPattern)));
    const daily = BigInt(p.daily_cap_micro ?? 0), monthly = BigInt(p.monthly_cap_micro ?? 0);
    const models = p.allowed_models?.length ? new Set<string>(p.allowed_models) : null;
    return { key, upstream, credential: credentials.get(key.credentialId), daily, monthly, models, paths: paths ?? [], strict: daily > 0n || monthly > 0n || models !== null };
  };

  // ---- From the control thread.
  const saves = new Map<number, Increment[]>();
  let saveId = 0;
  const flush = () => {
    if (saves.size) { meter.failingSince ||= Date.now(); return; } // the last one is still unconfirmed
    const incs = meter.take();
    if (!incs.length) return;
    saves.set(++saveId, incs);
    send({ type: "spend", id: saveId, incs });
  };
  const flushEvents = () => { if (queued.length) { send({ type: "events", list: queued }); queued = []; } };
  setInterval(flush, 5000).unref();
  setInterval(flushEvents, 100).unref();
  // Stop taking requests, let the ones in flight end, save everything, and only then let the control thread go.
  let stopping = false;
  const finish = () => { flushEvents(); flush(); if (!saves.size) send({ type: "stop" }); };
  const stop = (graceMs: number) => {
    if (stopping) return;
    let drained = false;
    const done = () => { if (drained) return; drained = true; stopping = true; finish(); };
    server.close(done);
    server.closeIdleConnections();
    setTimeout(() => { server.closeAllConnections(); setImmediate(done); }, graceMs).unref();
  };

  o.port.on("message", (m: ToGateway) => {
    switch (m.type) {
      case "snapshot": {
        for (const u of m.upstreams) upstreams.set(u.id, u);
        for (const [id, secret] of m.credentials) credentials.set(id, Buffer.from(secret.buffer, secret.byteOffset, secret.byteLength));
        const next = new Map<string, Route>();
        for (const k of m.keys) next.set(k.id, routeOf(k));
        for (const s of m.spend) meter.load(s.keyId, s.day, s.cost, s.requests);
        routes = next;
        send({ type: "applied", gen: m.gen });
        if (!opened) { opened = true; void open(); }
        break;
      }
      case "key": routes.set(m.key.id, routeOf(m.key)); send({ type: "applied", gen: m.gen }); break;
      case "saved": {
        const incs = saves.get(m.id); saves.delete(m.id);
        if (m.ok) meter.failingSince = 0; else { meter.failingSince ||= Date.now(); if (incs) meter.giveBack(incs); }
        if (stopping) { if (m.ok) finish(); else send({ type: "stop" }); }
        break;
      }
      case "stats": send({ type: "stats", id: m.id, stats: { connections, requests, inFlight, dropped, rss: process.memoryUsage().rss, heap: process.memoryUsage().heapUsed, cpu: process.cpuUsage(), thread: process.threadCpuUsage(), chunks } }); break;
    }
  });

  // ---- Opening: warm first, with a key and an upstream that exist only for that.
  let opened = false, warming: { keyId: string; agent: https.Agent } | null = null;
  const open = async () => {
    if (o.warmMs > 0) {
      const { token, id, hash } = make();
      const n = await warm(handler, (w: WarmUpstream) => {
        warming = { keyId: id, agent: w.agent };
        const upstream: Upstream = { id: "", name: "", preset: "", profile: "openai", host: "127.0.0.1", port: w.port, tls: true, serverName: "", paths: [], injectUsage: true, header: "Authorization: Bearer {key}", ppm: 1_000_000 };
        const key: Key = { id, status: "active", expiresAt: 0, secrets: [{ hash, until: 0 }], credentialId: "", upstreamId: "", policy: {}, gen: 0 };
        routes.set(id, { key, upstream, credential: Buffer.from("none"), daily: 1n << 50n, monthly: 1n << 50n, models: null, paths: [pathPattern("* /**")], strict: true });
        return token;
      }, o.warmMs).catch((e) => { console.error("not warmed up:", e.message); return 0; });
      routes.delete(id); meter.forget(id); warming = null;
      console.log(`warmed up with ${n} requests`);
    }
    requests = 0;
    server.listen(o.listen, o.host, 4096, () => { const p = (server.address() as any).port; send({ type: "listening", port: p }); o.onListening(p); });
  };

  // ---- The request path.
  const emit = (e: Event) => { if (warming) return; if (queued.length >= MAX_QUEUED) dropped++; else queued.push(e); };

  function end(x: Exchange, broken: boolean) {
    if (x.ended) return;
    x.ended = true; inFlight--;
    const u = x.usage?.usage() ?? null, now = Date.now(), up = x.route?.upstream;
    const path = pathOf(x.req.url!);
    const c = meter.settle(now, x.reservation, { status: x.status, usage: u, broken, free: up ? isFree(up.profile, path) : false });
    const blocked = x.refused !== "" && x.refused !== "upstream_unavailable";
    emit({ ts: x.at, keyId: x.keyId, kind: blocked ? "blocked" : "request", ip: x.req.socket.remoteAddress ?? "", upstreamId: up?.id ?? "", model: x.model, op: x.req.method + " " + path.slice(0, 256),
      status: x.status || (x.refused ? MEANING[x.refused][0] : 0), code: x.refused, latency: Math.round(performance.now() - x.start), reqBytes: x.body.length, respBytes: x.respBytes,
      tokensIn: u?.input ?? 0, tokensOut: u?.output ?? 0, cached: u?.cached ?? 0, cost: x.reservation && !blocked && !c.unknown ? c.micro : null, estimated: c.estimated, client: clientOf(x.req.headers["user-agent"]) });
  }

  function refuse(x: Exchange, code: string, close = false) {
    x.refused = code;
    end(x, false);
    const [status, type, message] = MEANING[code];
    if (x.res.headersSent || x.res.destroyed) { x.res.destroy(); return; }
    const body = Buffer.from(JSON.stringify({ error: { message, type, param: null, code } }) + "\n");
    x.res.writeHead(status, { "Content-Type": "application/json", "X-Kman-Error": code, "Content-Length": body.length, ...(close ? { Connection: "close" } : {}) });
    x.res.end(body);
  }

  function authenticate(x: Exchange): string {
    const tok = parse(presentedKey(x.req));
    const route = tok && routes.get(tok.id);
    if (!tok || !route) return "invalid_key";
    const now = Date.now();
    let works = false;
    for (const s of route.key.secrets) if (crypto.timingSafeEqual(s.hash, tok.hash) && (s.until === 0 || now < s.until)) works = true;
    x.keyId = route.key.id;
    if (!works) return "invalid_key";
    if (route.key.status === "revoked") return "key_revoked";
    if (route.key.status === "disabled") return "key_disabled";
    if (route.key.status !== "active") return "invalid_key";
    if (route.key.expiresAt && now >= route.key.expiresAt) return "key_expired";
    if (!route.credential || !route.upstream) return "invalid_key";
    x.route = route;
    return "";
  }

  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    requests++; inFlight++;
    const x: Exchange = { req, res, route: null, keyId: "", body: Buffer.alloc(0), start: performance.now(), at: Date.now(), model: "", reservation: null, usage: null, status: 0, refused: "", respBytes: 0, ended: false };
    // One request's failure is its own: nothing here may reach another.
    const guard = <A extends unknown[]>(f: (...a: A) => void) => (...a: A) => { try { f(...a); } catch (err) { console.error("request failed:", (err as Error).message); refuse(x, "upstream_unavailable"); } };
    guard(() => {
      const code = authenticate(x);
      if (code) return refuse(x, code, true);
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", guard((d: Buffer) => {
        if (x.ended) return;
        size += d.length;
        if (size > MAX_BODY) { refuse(x, "request_too_large", true); return; }
        chunks.push(d);
      }));
      req.on("error", () => { end(x, false); });
      req.on("end", guard(() => { if (x.ended) return; x.body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks); forward(x, guard); }));
      res.on("close", () => { if (!x.ended && !req.complete) end(x, false); });
    })();
  };
  const server = http.createServer({ noDelay: true, keepAliveTimeout: 90_000, requestTimeout: 0, insecureHTTPParser: false }, handler);
  server.on("clientError", (_e, s) => s.destroy());
  server.maxRequestsPerSocket = 0;

  function forward(x: Exchange, guard: <A extends unknown[]>(f: (...a: A) => void) => (...a: A) => void) {
    const { req, res } = x, route = x.route!, up = route.upstream!;
    const url = req.url!;
    if (!url.startsWith("/") || req.method === "TRACE" || req.method === "CONNECT") return refuse(x, "path_not_allowed");
    const asked = meters(up.profile) ? ask(x.body) : { model: "", metered: false, maxTokens: 0, tier: "" };
    x.model = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(asked.model) ? asked.model : "";
    const op = req.method + " " + pathOf(url);
    if (!route.paths.some((p) => p.test(op))) return refuse(x, "path_not_allowed");
    if (route.models && !route.models.has(asked.model)) return refuse(x, asked.metered ? "model_not_allowed" : "unmetered_request");
    const r = meter.reserve(Date.now(), { keyId: route.key.id, upstreamId: up.id, preset: up.preset, ppm: up.ppm, meters: meters(up.profile), bytes: x.body.length, dailyCap: route.daily, monthlyCap: route.monthly, strict: route.strict, ...asked });
    if (typeof r === "string") return refuse(x, r);
    x.reservation = r;

    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined && !DROPPED.has(name) && !(typeof value === "string" ? looksLikeKey(value) : value.some(looksLikeKey))) headers[name] = value;
    for (const n of (req.headers.connection ?? "").split(",")) delete headers[n.trim().toLowerCase()];
    const body = up.profile === "openai" && up.injectUsage && /\/completions\/?$/.test(pathOf(url)) ? askForUsage(x.body) : x.body;
    if (meters(up.profile)) headers["accept-encoding"] = "identity";
    if (body.length || req.method === "POST") headers["content-length"] = String(body.length);
    const at = up.header.indexOf(":");
    headers[up.header.slice(0, at).trim().toLowerCase()] = up.header.slice(at + 1).trim().replace("{key}", route.credential!.toString("latin1"));

    const out = (up.tls ? https : http).request({ host: up.host, port: up.port, method: req.method, path: url, headers, agent: warming?.agent ?? (up.tls ? secure : plain), servername: up.serverName || undefined, setDefaultHeaders: true });
    let answered = false;
    res.on("close", () => { if (!x.ended) { end(x, true); out.destroy(); } });
    out.on("error", (err) => { if (x.ended) return; if (!answered) { console.error("upstream:", err.message); refuse(x, "upstream_unavailable"); } else { end(x, true); res.destroy(); } });
    out.on("response", guard((resp: http.IncomingMessage) => {
      if (x.ended) { resp.destroy(); return; }
      answered = true;
      const status = resp.statusCode!;
      if (status >= 300 && status < 400 && resp.headers.location && !sameHost(resp.headers.location, up)) { resp.destroy(); return refuse(x, "upstream_unavailable"); }
      x.status = status;
      x.usage = usageReader(up.profile, resp.headers);
      const back: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(resp.headers)) if (value !== undefined && !DROPPED_BACK.has(name)) back[name] = value;
      let left = resp.headers["content-length"] === undefined ? -1 : Number(resp.headers["content-length"]);
      if (req.method === "HEAD" || status === 204 || status === 304 || left === 0) { end(x, false); left = -1; }
      res.writeHead(status, back);
      res.flushHeaders();
      // Node sends a chunk's size, bytes and end as three pieces, a tick later. Framing it here as one write
      // is a quarter of the work for a small chunk, and most of a stream is small chunks.
      const socket = res.socket!, framed = res.chunkedEncoding && socket !== null;
      resp.on("data", guard((d: Buffer) => {
        chunks++; x.respBytes += d.length;
        x.usage?.feed(d);
        // Settle before the last byte leaves, so that the app's next request finds the spend it made.
        if (left >= 0 && (left -= d.length) === 0) end(x, false);
        if (framed && d.length <= 16_384 ? !socket.write(frame(d)) : !res.write(d)) { resp.pause(); (framed ? socket : res).once("drain", () => resp.resume()); }
      }));
      resp.on("end", guard(() => { if (!resp.complete) { end(x, true); res.destroy(); return; } end(x, false); res.end(); }));
      resp.on("error", () => { end(x, true); res.destroy(); });
      resp.on("aborted", () => { end(x, true); res.destroy(); });
    }));
    out.end(body);
  }
  return stop;
}

function frame(d: Buffer): Buffer {
  const size = d.length.toString(16), out = Buffer.allocUnsafe(size.length + d.length + 4);
  let at = out.write(size, 0, "latin1");
  out[at++] = 13; out[at++] = 10;
  d.copy(out, at); at += d.length;
  out[at++] = 13; out[at] = 10;
  return out;
}

const pathOf = (url: string) => { const q = url.indexOf("?"); return q < 0 ? url : url.slice(0, q); };

function sameHost(location: string, up: Upstream): boolean {
  try { const u = new URL(location, `${up.tls ? "https" : "http"}://${up.host}:${up.port}`); return u.hostname === up.host && Number(u.port || (up.tls ? 443 : 80)) === up.port; } catch { return false; }
}

function presentedKey(req: http.IncomingMessage): string {
  const auth = withoutBearer(req.headers.authorization ?? "");
  if (looksLikeKey(auth)) return auth;
  for (const name of ["x-api-key", "api-key", "x-goog-api-key"]) { const v = req.headers[name]; if (typeof v === "string" && looksLikeKey(v)) return withoutBearer(v); }
  return auth;
}

function clientOf(ua: string | undefined): string {
  if (!ua) return "none";
  const m = /^([A-Za-z][A-Za-z0-9_-]{0,23})\/([0-9]{1,4})/.exec(ua.slice(0, 64));
  return m ? `${m[1].toLowerCase()}/${m[2]}` : "unknown";
}

/** Adds stream_options.include_usage to a stream's request, leaving the app's own bytes alone. */
function askForUsage(body: Buffer): Buffer {
  if (!body.includes('"stream"')) return body;
  let o: any;
  try { o = JSON.parse(body.toString()); } catch { return body; }
  if (o === null || typeof o !== "object" || Array.isArray(o) || !o.stream) return body;
  if (o.stream_options?.include_usage === true) return body;
  if (!("stream_options" in o)) return Buffer.concat([body.subarray(0, body.lastIndexOf(125)), Buffer.from(',"stream_options":{"include_usage":true}}')]);
  return Buffer.from(JSON.stringify({ ...o, stream_options: { ...o.stream_options, include_usage: true } }));
}
