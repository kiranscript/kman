// Runs the whole request path against itself before kman opens its port. V8 compiles a path while it
// is used, and throws much of that away the first time a stream ends: with 256 streams open, that is
// 100 ms or more in which every one of them waits. This moves it to before anyone is waiting.
// The upstream here is TLS with a random pre-shared key, so there is no certificate or private key to ship.
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";

const CIPHERS = "PSK-AES128-GCM-SHA256";
export interface WarmUpstream { port: number; agent: https.Agent }

export async function warm(handler: http.RequestListener, use: (u: WarmUpstream) => string, ms: number): Promise<number> {
  const psk = crypto.randomBytes(16), event = `data: {"id":"c","model":"m","choices":[{"index":0,"delta":{"content":"${"x".repeat(60)}"}}]}\n\n`;
  const json = '{"model":"gpt-4o-mini","usage":{"prompt_tokens":10,"completion_tokens":5}}';
  const upstream = https.createServer({ pskCallback: () => psk, ciphers: CIPHERS, maxVersion: "TLSv1.2" }, (req, res) => {
    req.resume();
    if (req.url === "/v1/embeddings") { res.writeHead(200, { "Content-Type": "application/json", "Content-Length": json.length }); res.end(json); return; }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    let n = 0;
    const next = () => { if (n++ < 24) { res.write(event); setTimeout(next, 1); } else res.end('data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n'); };
    next();
  });
  const front = http.createServer({ noDelay: true, keepAliveTimeout: 90_000 }, handler);
  const listen = (s: http.Server | https.Server) => new Promise<number>((ok) => s.listen(0, "127.0.0.1", () => ok((s.address() as AddressInfo).port)));
  const up = await listen(upstream), port = await listen(front);
  const agent = new https.Agent({ keepAlive: true, noDelay: true, ciphers: CIPHERS, maxVersion: "TLSv1.2", pskCallback: () => ({ psk, identity: "warm" }), checkServerIdentity: () => undefined } as https.AgentOptions);
  const token = use({ port: up, agent }), client = new http.Agent({ keepAlive: true });
  const body = JSON.stringify({ model: "gpt-4o-mini", stream: true, max_tokens: 9, messages: [{ role: "user", content: "k".repeat(2000) }] });
  let done = 0;
  const one = (i: number) => new Promise<void>((ok) => {
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: i % 8 === 7 ? "/v1/embeddings" : "/v1/chat/completions", agent: client, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Content-Length": body.length, "User-Agent": "warm/1" } }, (r) => { if (r.statusCode === 200) done++; r.resume(); r.on("close", ok); });
    req.on("error", () => ok());
    req.end(body);
  });
  const until = performance.now() + ms;
  // Waves, and not a steady flow: the ends must come while other streams are still busy, more than once.
  await Promise.all(Array.from({ length: 48 }, async (_, i) => { while (performance.now() < until) await one(i); }));
  client.destroy(); agent.destroy();
  for (const s of [upstream, front]) { s.close(); s.closeAllConnections(); }
  return done;
}
