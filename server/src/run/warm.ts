// Runs the whole request path against itself before kman opens its port. V8 compiles a path while it is in use, and throws
// much of that away the first time streams end: with 256 of them open, every one waits 100 ms or more. This moves that to
// before anyone is waiting.
//
// It has a gateway, a registry, a meter and a key of its own, which are gone when it ends. So no real key works on its
// port, its key works nowhere else, and what it does reaches no log, event or spend.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { eventOf } from "../gateway/event.ts";
import { Gateway } from "../gateway/gateway.ts";
import { Limiter } from "../limiter/limiter.ts";
import { Meter } from "../meter/meter.ts";
import { builtin } from "../pricing/builtin.ts";
import { Prices } from "../pricing/table.ts";
import { Registry } from "../registry/registry.ts";
import { noLog } from "../token/log.ts";
import { mint, newKeyId } from "../token/token.ts";
import { Credentials } from "../vault/credentials.ts";
import { Listener } from "./listeners.ts";

export const warmUpMs = 600; // longer gained nothing (#299)

export type WarmUpOptions = {
  now: () => number; // milliseconds, from a clock that nobody sets
  ms: number;
  stop: AbortSignal;
  listening?: (port: number) => void;
};

const apps = 48;
const chunks = 24; // of a stream, a millisecond apart
const usage = '"usage":{"prompt_tokens":10,"completion_tokens":5}';
const answer = `{"model":"gpt-4o-mini",${usage}}`;
const event = `data: {"id":"c","model":"m","choices":[{"index":0,"delta":{"content":"${"x".repeat(60)}"}}]}\n\n`;
const ending = `data: {"choices":[],${usage}}\n\ndata: [DONE]\n\n`;

// Returns how many requests were answered.
export async function warmUp({ now, ms, stop, listening }: WarmUpOptions): Promise<number> {
  // The upstream has TLS by a key made here, so there is no certificate to make or to ship.
  const psk = randomBytes(32);
  const cipher = { ciphers: "PSK-AES128-GCM-SHA256", maxVersion: "TLSv1.2" } as const;
  const upstream = https.createServer({ ...cipher, pskCallback: () => psk }, respond);
  const registry = new Registry();
  const gateway = new Gateway({
    lookup: (id) => registry.lookup(id),
    credentials: credentials(),
    now,
    limiter: new Limiter({ now }),
    meter: new Meter({ prices: new Prices(builtin()), monotonic: now }),
    log: noLog,
    emit: (x) => void eventOf(x, now()), // which goes nowhere
    trust: { ...cipher, pskCallback: () => ({ psk, identity: "kman" }), checkServerIdentity: () => undefined },
  });
  const agent = new http.Agent({ keepAlive: true });
  let front: Listener | undefined;
  let answered = 0;
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening", { signal: stop });
    const secret = publish(registry, (upstream.address() as net.AddressInfo).port);
    const { port } = (front = await Listener.open({ name: "warm-up", address: "127.0.0.1:0", tls: { cert_file: "", key_file: "" }, handler: gateway.handler, asksForBodies: true, log: noLog, failed: () => {} }));
    listening?.(port);
    const body = JSON.stringify({ model: "gpt-4o-mini", stream: true, max_tokens: 9, messages: [{ role: "user", content: "k".repeat(2000) }] });
    const headers = { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", "Content-Length": body.length, "User-Agent": "warm-up/1.0" };
    const ask = (path: string) =>
      new Promise<void>((resolve) => {
        const req = http.request({ host: "127.0.0.1", port, method: "POST", path, agent, headers, signal: stop }, (res) => {
          if (res.statusCode === 200) answered++;
          res.on("error", () => {}).on("close", resolve).resume();
        });
        req.on("error", () => resolve()).end(body);
      });
    const end = now() + ms;
    // In waves, and not in a steady flow: streams must end while others are busy, and more than once.
    const app = async (i: number) => {
      while (now() < end && !stop.aborted) await ask(i % 8 === 7 ? "/v1/embeddings" : "/v1/chat/completions");
    };
    await Promise.all(Array.from({ length: apps }, (_, i) => app(i)));
    return answered;
  } finally {
    agent.destroy();
    await front?.close(0);
    gateway.close();
    upstream.close().closeAllConnections();
  }
}

function respond(req: http.IncomingMessage, res: http.ServerResponse): void {
  req.resume();
  if (req.url === "/v1/embeddings") return void res.writeHead(200, { "Content-Type": "application/json", "Content-Length": answer.length }).end(answer);
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  let sent = 0;
  const next = () => {
    if (sent++ === chunks) return void res.end(ending);
    res.write(event);
    setTimeout(next, 1);
  };
  next();
}

function credentials(): Credentials {
  const held = new Credentials();
  held.put("warm", new Uint8Array(randomBytes(32).toString("hex").split("").map((c) => c.charCodeAt(0))));
  return held;
}

// Makes the one key and its upstream, and returns the key's secret.
function publish(registry: Registry, port: number): string {
  const minted = mint("virtual key", newKeyId());
  registry.apply({
    generation: 1,
    reset: true,
    upstreams: [
      {
        id: "warm",
        name: "warm",
        preset: "openai",
        presetVersion: 1,
        profile: "openai",
        host: "127.0.0.1",
        port,
        tls: true,
        serverName: "",
        paths: ["POST /v1/chat/completions", "POST /v1/embeddings"],
        injectUsage: true,
        auth: { style: "header", header: "Authorization: Bearer {key}", basicUsername: "" },
        sdkEnv: "",
        sdkBasePath: "",
        priceMultiplierPPM: 1_000_000,
        generation: 1,
      },
    ],
    credentials: [{ id: "warm", upstreamId: "warm", name: "warm", generation: 1 }],
    keys: [{ id: minted.id, name: "warm", credentialId: "warm", status: "active", secrets: [{ hash: minted.hash, validUntil: 0 }], retired: [], expiresAt: 0, policy: '{"rpm_limit":1000000,"daily_cap_micro":1000000000000}', policyVersion: 1, generation: 1 }],
    deletedUpstreams: [],
    deletedCredentials: [],
    deletedKeys: [],
  });
  return minted.reveal();
}
